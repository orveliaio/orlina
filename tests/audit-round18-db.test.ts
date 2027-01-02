// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
// DB-Regressionstests zur Prüfung vom 02.01.2027 (docs/AUDIT_2027-01-02.md).
// Nur gegen eine isolierte, migrierte Testdatenbank ausführen.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { db, pool } from "../lib/db";
import * as s from "../lib/db/schema";
import { createBoardFromTemplate, createLoanBoardForInventory } from "../lib/boards";
import { defaultCashbookConfig } from "../lib/cashbook-types";
import { saveCashbookConfig, transitionCashbook } from "../lib/cashbook/service";
import * as years from "../lib/fiscal-years";
import { listDetachedLoanAttachments } from "../lib/inventory-attachments";
import { deleteLoan } from "../lib/inventory-loans";
import { pruneMcpCredentials, validRedirect } from "../lib/mcp-oauth";
import * as meetings from "../lib/meetings/service";
import { berlinInputDate } from "../lib/meetings/validation";
import { assignCardNumber } from "../lib/numbering";
import { listPublicLocations, submitPublicApplication } from "../lib/public-application-submission";
import { generateToken } from "../lib/token";
import { moveToTrash, purgeTrashEntry, restoreTrashEntry } from "../lib/trash";
import { withFormModule } from "./helpers/form-module";
import { actAs, loadServerActions } from "./helpers/server-actions";
import { freeFiscalYear } from "./helpers/fiscal-year";

after(() => pool.end());

const isolated = () => assert.match(new URL(process.env.DATABASE_URL!).pathname, /^\/orlina_workflows_test_/);
const settled = async <T>(promise: Promise<T>) => { try { return { value: await promise }; } catch (error) { return { error: error as Error & { code?: string; cause?: { code?: string } } }; } };
const person = async (role: "admin" | "user" = "admin") => (await db.insert(s.users).values({ username: `r18-${randomUUID()}`, role }).returning())[0];
const pdf = (name = "antrag.pdf") => new File([Buffer.from("%PDF-1.4 synthetic")], name, { type: "application/pdf" });
const addCard = async (boardId: number, statusId: number, extra: Partial<typeof s.cards.$inferInsert> = {}) =>
  (await db.insert(s.cards).values({ boardId, statusId, title: "Karte", applicant: "", token: generateToken(), ...extra }).returning())[0];
const cardOf = async (id: number) => (await db.select().from(s.cards).where(eq(s.cards.id, id)))[0];

/** Antragsboard mit vollständigen Pflichtspalten. */
async function applicationBoard(ownerId: number, yearId?: number, attachmentFields = ["finance_request", "student_card", "receipts"]) {
  const id = await createBoardFromTemplate(ownerId, `R18 ${randomUUID()}`, null, null, { attachmentFields, ...(yearId == null ? {} : { fiscalYearId: yearId }) });
  const [open, lock, paid, expired, rejected, withdrawn, receipts] = await db.insert(s.boardStatuses).values([
    { boardId: id, name: "Offen", position: 0 }, { boardId: id, name: "Angenommen", position: 1, isLockColumn: true, isReceiptTrigger: true }, { boardId: id, name: "Bezahlt", position: 2 },
    { boardId: id, name: "Verfallen", position: 3 }, { boardId: id, name: "Abgelehnt", position: 4, isLockColumn: true }, { boardId: id, name: "Zurückgezogen", position: 5 }, { boardId: id, name: "Quittungen", position: 6 },
  ]).returning();
  const [board] = await db.update(s.boards).set({ completedStatusId: paid.id, expiredStatusId: expired.id, rejectedStatusId: rejected.id, withdrawnStatusId: withdrawn.id, receiptToStatusId: receipts.id }).where(eq(s.boards.id, id)).returning();
  return { board, open, lock, paid, expired, rejected, withdrawn, receipts };
}

async function twoYears() {
  const admin = await person();
  const [account] = await db.insert(s.accounts).values({ name: `Konto ${randomUUID()}` }).returning();
  const first = await freeFiscalYear(), second = first + 1;
  const yearIds = [await years.createFiscalYear(admin, first), await years.createFiscalYear(admin, second)];
  for (const id of yearIds) await years.addYearAccount(admin, id, account.id);
  return { admin, account, first, second, yearIds };
}

test("Papierkorb: TOP und Sitzung lassen sich gleichzeitig endgültig löschen, ohne dass die Datenbank einen Vorgang abbricht", { timeout: 120_000 }, async () => {
  isolated();
  const admin = await person();
  const areaId = await meetings.saveArea(admin, null, `R18 ${randomUUID()}`, "");
  const values = { title: "Sitzung", areaId, startsAt: berlinInputDate(new Date(Date.now() + 31 * 86_400_000)), submissionDeadline: berlinInputDate(new Date(Date.now() + 30 * 86_400_000)), location: "Raum", chair: "Leitung", state: "planning" };
  const topic = { title: "TOP", description: "", motion: "", presenter: "", kind: "information", durationMinutes: 5, confidential: false, state: "scheduled", outcome: "" };
  for (let round = 0; round < 6; round++) {
    const meetingId = await meetings.saveMeeting(admin, null, values);
    const topicId = await meetings.createTopic(admin, meetingId, topic);
    const topicEntry = await moveToTrash(admin, "topic", topicId, "LÖSCHEN");
    const meetingEntry = await moveToTrash(admin, "meeting", meetingId, "LÖSCHEN");
    const results = await Promise.all([settled(purgeTrashEntry(admin, topicEntry, "ENDGÜLTIG")), settled(purgeTrashEntry(admin, meetingEntry, "ENDGÜLTIG"))]);
    for (const result of results) {
      const code = result.error?.code ?? result.error?.cause?.code;
      assert.notEqual(code, "40P01", "kein Deadlock");
      if (result.error) assert.equal(result.error.name, "TrashError", result.error.message);
    }
    // Der TOP kann mit der Sitzung bereits entfernt worden sein; dann ist sein Eintrag abgeschlossen.
    const open = await db.select({ id: s.trashEntries.id, state: s.trashEntries.state }).from(s.trashEntries).where(and(inArray(s.trashEntries.id, [topicEntry, meetingEntry]), inArray(s.trashEntries.state, ["trashed", "purging"])));
    assert.deepEqual(open, []);
    assert.equal((await db.select().from(s.meetings).where(eq(s.meetings.id, meetingId))).length, 0);
  }
});

test("Papierkorb: Ein wiederhergestelltes Leihboard enthält keine Karte eines inzwischen gelöschten Vorgangs", async () => {
  isolated();
  const admin = await person();
  const [inventory] = await db.insert(s.inventoryBoards).values({ name: `Leihe ${randomUUID()}`, ownerId: admin.id }).returning();
  await createLoanBoardForInventory(inventory, inventory.name);
  const [{ loanBoardId }] = await db.select().from(s.inventoryBoards).where(eq(s.inventoryBoards.id, inventory.id));
  const columns = await db.select().from(s.boardStatuses).where(eq(s.boardStatuses.boardId, loanBoardId!));
  const loan = async (borrower: string) => {
    const [item] = await db.insert(s.inventoryItems).values({ boardId: inventory.id, name: borrower }).returning();
    const [card] = await db.insert(s.cards).values({ boardId: loanBoardId!, statusId: columns.find((row) => row.name === "Eingegangen")!.id, title: borrower, applicant: borrower, token: generateToken() }).returning();
    const [row] = await db.insert(s.inventoryLoans).values({ itemId: item.id, cardId: card.id, status: "requested", borrower, token: randomUUID() }).returning();
    await db.insert(s.inventoryLoanItems).values({ loanId: row.id, itemId: item.id, quantity: 1 });
    return { id: row.id, cardId: card.id };
  };
  const kept = await loan("Bleibt"), gone = await loan("Gelöscht");
  await moveToTrash(admin, "board", loanBoardId!, "LÖSCHEN", { trackingInventoryId: inventory.id });
  await deleteLoan(gone.id, admin.id);
  const [entry] = await db.select().from(s.trashEntries).where(and(eq(s.trashEntries.kind, "board"), eq(s.trashEntries.entityId, loanBoardId!)));
  await restoreTrashEntry(admin, entry.id, "WIEDERHERSTELLEN");
  const cards = (await db.select({ id: s.cards.id }).from(s.cards).where(eq(s.cards.boardId, loanBoardId!))).map((row) => row.id);
  assert.deepEqual(cards, [kept.cardId], "die Karte des gelöschten Vorgangs ist entfernt, nicht verwaist");
  assert.equal((await db.select().from(s.inventoryLoans).where(eq(s.inventoryLoans.id, kept.id)))[0].cardId, kept.cardId);
});

test("Sitzungen: Statuswechsel und Sortieren verlangen eine Revision; persönliche Themen tragen keinen Sitzungsstatus", async () => {
  isolated();
  const admin = await person();
  const areaId = await meetings.saveArea(admin, null, `R18 ${randomUUID()}`, "");
  const meetingId = await meetings.saveMeeting(admin, null, { title: "Sitzung", areaId, startsAt: berlinInputDate(new Date(Date.now() + 31 * 86_400_000)), submissionDeadline: berlinInputDate(new Date(Date.now() + 30 * 86_400_000)), location: "Raum", chair: "Leitung", state: "planning" });
  const raw = { title: "TOP", description: "", motion: "", presenter: "", kind: "information", durationMinutes: 5, confidential: false, state: "scheduled", outcome: "" };
  const topicId = await meetings.createTopic(admin, meetingId, raw);
  const isMeetingError = (error: unknown) => error instanceof Error && error.name !== "TypeError" && /neu laden/i.test(error.message);
  // Ohne Revision fiele die Prüfung auf veraltete Stände stillschweigend weg.
  await assert.rejects(meetings.setTopicStatus(admin, topicId, "deferred", undefined as never), isMeetingError);
  await assert.rejects(meetings.setTopicStatus(admin, topicId, "deferred", "1" as never), isMeetingError);
  await assert.rejects(meetings.reorderTopics(admin, meetingId, [topicId], undefined as never), isMeetingError);
  const [{ revision }] = await db.select({ revision: s.meetings.revision }).from(s.meetings).where(eq(s.meetings.id, meetingId));
  await assert.rejects(meetings.reorderTopics(admin, meetingId, "kein Feld" as never, revision), (error: unknown) => error instanceof Error && error.name !== "TypeError");
  assert.equal((await db.select().from(s.meetingTopics).where(eq(s.meetingTopics.id, topicId)))[0].state, "scheduled");

  // Ein Thema im persönlichen Speicher ist weder behandelt noch nicht öffentlich: Das gilt erst in einer Sitzung.
  const personalId = await meetings.createTopic(admin, null, { ...raw, state: "treated", outcome: "erfunden", section: "non_public" });
  const [personal] = await db.select().from(s.meetingTopics).where(eq(s.meetingTopics.id, personalId));
  assert.deepEqual([personal.meetingId, personal.state, personal.outcome, personal.section], [null, "proposed", "", "public"]);
  await meetings.saveTopic(admin, personalId, { ...raw, title: "Geändert", state: "withdrawn", outcome: "erfunden", section: "non_public" }, 0, false);
  const [saved] = await db.select().from(s.meetingTopics).where(eq(s.meetingTopics.id, personalId));
  assert.deepEqual([saved.title, saved.state, saved.outcome, saved.section], ["Geändert", "proposed", "", "public"]);
});

test("Kassenbuch: Einstellungen bleiben speicherbar, wenn ein gespeichertes Antragsboard nicht mehr wählbar ist; nur die Rückgabe trägt einen Kommentar", async () => {
  isolated();
  const [admin, manager, writer] = [await person(), await person("user"), await person("user")];
  const shared = await applicationBoard(admin.id), foreign = await applicationBoard(admin.id);
  await db.insert(s.boardAccess).values({ boardId: shared.board.id, userId: manager.id, accessLevel: "read" });
  // Die dritte Nummer gehört zu keinem Board mehr (endgültig gelöscht).
  const [book] = await db.insert(s.cashbooks).values({ name: `R18 ${randomUUID()}`, ownerId: manager.id, config: { ...defaultCashbookConfig, sourceBoardIds: [shared.board.id, foreign.board.id, 2_000_000_000] } }).returning();
  await db.insert(s.cashbookAccess).values({ cashbookId: book.id, userId: writer.id, accessLevel: "write" });

  // `foreign` ist für die verwaltende Person nicht zugänglich, war aber bereits gespeichert: Es bleibt erhalten.
  await saveCashbookConfig(manager, book.id, book.revision, { ...book.config });
  const [saved] = await db.select().from(s.cashbooks).where(eq(s.cashbooks.id, book.id));
  assert.deepEqual(saved.config.sourceBoardIds, [shared.board.id, foreign.board.id], "endgültig gelöschte Boards entfallen, gespeicherte bleiben");
  // Neu hinzufügen lässt sich weiterhin nur ein zugängliches Antragsboard.
  const other = await applicationBoard(admin.id);
  await assert.rejects(saveCashbookConfig(manager, book.id, saved.revision, { ...saved.config, sourceBoardIds: [...saved.config.sourceBoardIds, other.board.id] }), /zugängliche Antragsboards/);
  // Abwählen geht immer.
  await saveCashbookConfig(manager, book.id, saved.revision, { ...saved.config, sourceBoardIds: [shared.board.id] });
  const [current] = await db.select().from(s.cashbooks).where(eq(s.cashbooks.id, book.id));
  assert.deepEqual(current.config.sourceBoardIds, [shared.board.id]);

  const data = { number: "G-1", amount: 1000, holder: "Max", iban: "DE02120300000000202051", bank: "Bank", purpose: "Test", budgetTitle: "1200", business: true, cardId: null, receiptIds: [], place: "Köthen", date: "2026-05-01" };
  const [entry] = await db.insert(s.cashbookEntries).values({ cashbookId: book.id, creatorId: writer.id, secondSignerId: manager.id, role: "speaker", state: "submitted", firstSignedAt: new Date(), data, files: [] }).returning();
  await assert.rejects(transitionCashbook(manager, entry.id, entry.revision, "return", { comment: "x".repeat(4001) }), /4\.000 Zeichen/);
  await assert.rejects(transitionCashbook(manager, entry.id, entry.revision, "return", { comment: " \u0000 " }), /Begründung|Kommentar/);
  await transitionCashbook(manager, entry.id, entry.revision, "return", { comment: "Bitte\u0000 prüfen" });
  const [returned] = await db.select().from(s.cashbookEntries).where(eq(s.cashbookEntries.id, entry.id));
  assert.equal(returned.state, "draft");
  // Jede andere Aktion ignoriert einen mitgeschickten Kommentar, statt ihn unveränderlich in den Verlauf zu schreiben.
  await db.delete(s.cashbookAccess).where(and(eq(s.cashbookAccess.cashbookId, book.id), eq(s.cashbookAccess.userId, writer.id)));
  await transitionCashbook(manager, entry.id, returned.revision, "takeOver", { comment: "x".repeat(100_000) });
  const history = await db.select().from(s.cashbookActivity).where(eq(s.cashbookActivity.entryId, entry.id));
  const comments = history.map((row) => (row.detail as { comment?: string | null } | null)?.comment ?? null).filter((value): value is string => !!value);
  assert.ok(comments.includes("Bitte prüfen"), JSON.stringify(comments));
  assert.ok(comments.every((comment) => comment.length < 5000), "kein ungeprüfter Kommentar im Verlauf");
});

test("MCP: Weiterleitungsadressen sind druckbares ASCII; tote und lange widerrufene Freigaben werden aufgeräumt", async () => {
  isolated();
  for (const url of ["https://client.example/cb?x=1", "http://127.0.0.1:8123/callback", "https://client.example/%F0%9F%98%80"]) assert.equal(validRedirect(url), true, url);
  // Ein halbes Surrogatpaar nähme `new URL` an, PostgreSQL wiese es in der jsonb-Spalte ab (Fehler 500).
  for (const url of ["https://client.example/\ud800", "https://client.example/ä", "https://client.example/a b", "https://client.example/\u007f"]) assert.equal(validRedirect(url), false, JSON.stringify(url));

  const user = await person("user");
  const ids = { client: randomUUID(), lonely: randomUUID(), revoked: randomUUID(), dead: randomUUID(), fresh: randomUUID(), live: randomUUID(), recent: randomUUID() };
  await db.insert(s.mcpClients).values([{ id: ids.client, name: "R18", redirectUris: ["https://client.example/cb"] }, { id: ids.lonely, name: "R18 einsam", redirectUris: ["https://client.example/cb"] }]);
  await db.insert(s.mcpGrants).values([
    { id: ids.revoked, clientId: ids.lonely, userId: user.id, scope: "read" },
    { id: ids.dead, clientId: ids.client, userId: user.id, scope: "read" },
    { id: ids.fresh, clientId: ids.client, userId: user.id, scope: "read" },
    { id: ids.live, clientId: ids.client, userId: user.id, scope: "read" },
    { id: ids.recent, clientId: ids.client, userId: user.id, scope: "read" },
  ]);
  await pool.query("update mcp_grants set revoked_at = now() - interval '40 days', created_at = now() - interval '50 days' where id = $1", [ids.revoked]);
  await pool.query("update mcp_grants set revoked_at = now() - interval '2 days' where id = $1", [ids.recent]);
  await pool.query("update mcp_grants set created_at = now() - interval '3 days' where id = any($1)", [[ids.dead, ids.live]]);
  await pool.query("update mcp_clients set created_at = now() - interval '2 days' where id = any($1)", [[ids.client, ids.lonely]]);
  await db.insert(s.mcpTokens).values({ hash: randomUUID(), grantId: ids.live, kind: "refresh", expiresAt: new Date(Date.now() + 86_400_000) });
  await pruneMcpCredentials();
  const grants = new Map((await db.select().from(s.mcpGrants).where(inArray(s.mcpGrants.id, Object.values(ids)))).map((row) => [row.id, row]));
  assert.equal(grants.has(ids.revoked), false, "seit über 30 Tagen widerrufen: gelöscht");
  assert.ok(grants.get(ids.dead)?.revokedAt, "ohne jedes Token: gilt als widerrufen");
  assert.equal(grants.get(ids.fresh)?.revokedAt, null, "eben erst erteilt: unberührt");
  assert.equal(grants.get(ids.live)?.revokedAt, null, "mit gültigem Token: unberührt");
  assert.ok(grants.has(ids.recent), "kürzlich widerrufen: bleibt für die Nachvollziehbarkeit");
  const clients = (await db.select({ id: s.mcpClients.id }).from(s.mcpClients).where(inArray(s.mcpClients.id, [ids.client, ids.lonely]))).map((row) => row.id);
  assert.deepEqual(clients, [ids.client], "die Registrierung ohne verbliebene Freigabe ist entfernt");
});

test("Öffentliche Einreichung: nicht eingerichtete Anlagen und Dateinamen mit Steuerzeichen ergeben keinen Serverfehler", { timeout: 120_000 }, () => withFormModule("locations", async () => {
  isolated();
  const admin = await person();
  const { board, open } = await applicationBoard(admin.id, undefined, ["finance_request", "student_card"]);
  const [location] = await db.insert(s.locations).values({ name: `R18 ${randomUUID()}`, enabled: true, targetBoardId: board.id, targetStatusId: open.id }).returning();
  const listed = (await listPublicLocations()).find((row) => row.id === location.id);
  assert.deepEqual([listed?.attachmentFields, listed?.requiredAttachmentFields], [["finance_request", "student_card"], ["finance_request", "student_card"]], "die Standortliste nennt die verfügbaren Slots");
  const submit = (files: Record<string, File>) => submitPublicApplication({ email: "max@example.org", locationId: location.id, title: "Grillabend", applicant: "Max", files }, { activityDetail: "Test" });
  const count = async () => (await db.select({ id: s.cards.id }).from(s.cards).where(eq(s.cards.boardId, board.id))).length;

  const rejected = await submit({ finance_request: pdf(), student_card: pdf(), annex_a: pdf("anlage.pdf") });
  assert.ok(!rejected.ok && rejected.reason === "file" && rejected.issues?.[0]?.field === "annex_a", JSON.stringify(rejected));
  assert.equal(await count(), 0, "keine Karte, keine halbe Einreichung");

  const accepted = await submit({ finance_request: pdf(`an\u0000trag\ud800${"x".repeat(400)}.pdf`), student_card: pdf() });
  assert.equal(accepted.ok, true, JSON.stringify(accepted));
  if (!accepted.ok) return;
  const log = await pool.query<{ details: { originalFilename?: string } }>("select details from file_audit_log where card_id = $1 and kind = 'finance_request'", [accepted.cardId]);
  const original = log.rows[0].details.originalFilename ?? "";
  assert.ok(original.endsWith(".pdf") && !/[\u0000\ud800-\udfff]/.test(original) && Buffer.byteLength(original) <= 255, JSON.stringify(original));

  // Ein Board ohne feste Anhangsbereiche bleibt beim bisherigen Vertrag: keine zusätzlichen Angaben, alle vier Slots.
  const [legacy] = await db.insert(s.boards).values({ name: `R18 alt ${randomUUID()}`, ownerId: admin.id }).returning();
  const [legacyStatus] = await db.insert(s.boardStatuses).values({ boardId: legacy.id, name: "Eingegangen" }).returning();
  const [legacyLocation] = await db.insert(s.locations).values({ name: `R18 alt ${randomUUID()}`, enabled: true, targetBoardId: legacy.id, targetStatusId: legacyStatus.id }).returning();
  const legacyListed = (await listPublicLocations()).find((row) => row.id === legacyLocation.id);
  assert.deepEqual(legacyListed && Object.keys(legacyListed).sort(), ["id", "name"]);
  await db.update(s.locations).set({ enabled: false }).where(inArray(s.locations.id, [location.id, legacyLocation.id]));
}));

test("Boards: Nummernvergabe, entfallende Sperrspalte, gesperrte Karten und Erledigt-Zeitpunkt", { timeout: 180_000 }, async () => {
  isolated();
  const admin = await person();
  const { board, open, lock, paid, expired, rejected, withdrawn, receipts } = await applicationBoard(admin.id);

  // Zwei gleichzeitige Vergaben für dieselbe Karte verbrauchen genau eine Nummer.
  await db.insert(s.boardNumbering).values({ boardId: board.id, enabled: true, prefix: "A", next: 7 }).onConflictDoUpdate({ target: s.boardNumbering.boardId, set: { enabled: true, prefix: "A", next: 7 } });
  const numbered = await addCard(board.id, open.id);
  const assigned = await Promise.all([assignCardNumber(board.id, numbered.id), assignCardNumber(board.id, numbered.id), assignCardNumber(board.id, numbered.id)]);
  assert.equal(new Set(assigned).size, 1, JSON.stringify(assigned));
  assert.equal((await cardOf(numbered.id)).number, assigned[0]);
  assert.equal((await db.select().from(s.boardNumbering).where(eq(s.boardNumbering.boardId, board.id)))[0].next, 8);

  const actions = await loadServerActions({
    roles: "app/intern/board/[id]/einstellungen/lock-actions.ts",
    card: "app/intern/card/[id]/actions.ts",
    settings: "app/intern/board/[id]/einstellungen/actions.ts",
    templates: "app/vorlagen/boards/actions.ts",
  });
  try {
    actAs(admin);
    // Karte wartet in der Sperrspalte auf die Bestätigung: Öffentlich gilt noch „Offen“.
    const pending = await addCard(board.id, open.id);
    await db.update(s.cards).set({ statusId: lock.id }).where(eq(s.cards.id, pending.id));
    assert.equal((await cardOf(pending.id)).publicStatusId, open.id);
    const trashed = await addCard(board.id, open.id);
    const form = new FormData();
    // „Angenommen“ ist keine Sperrspalte mehr, „Abgelehnt“ bleibt eine.
    form.append("statusId", String(rejected.id));
    form.append("receiptStatusId", String(lock.id));
    for (const [key, value] of Object.entries({ completedStatusId: paid.id, expiredStatusId: expired.id, rejectedStatusId: rejected.id, withdrawnStatusId: withdrawn.id, receiptToStatusId: receipts.id })) form.append(key, String(value));
    const result = await actions.api.roles.saveLockColumnsAction(board.id, {}, form);
    assert.equal(result.error, undefined, result.error);
    assert.equal((await cardOf(pending.id)).publicStatusId, lock.id, "ohne Sperrspalte gilt der aktuelle Status auch öffentlich");
    assert.equal((await cardOf(trashed.id)).publicStatusId, open.id);

    // Gesperrte Karte: Schreibaktionen melden den Grund, statt mit einer Ausnahme zu enden.
    const frozen = await addCard(board.id, open.id);
    await db.update(s.cards).set({ lockedAt: new Date(), lockedBy: admin.id }).where(eq(s.cards.id, frozen.id));
    const saved = await actions.api.card.saveCardAction(frozen.id, { title: "Geändert" });
    assert.deepEqual([saved.ok, /gesperrt/.test(saved.error ?? "")], [false, true], JSON.stringify(saved));
    const comment = new FormData();
    comment.set("body", "Hallo");
    assert.match((await actions.api.card.addCommentAction(frozen.id, {}, comment)).error ?? "", /gesperrt/);
    assert.match((await actions.api.card.deleteCardAction(frozen.id, "LÖSCHEN"))?.error ?? "", /gesperrt/);
    assert.deepEqual(await actions.api.card.saveCardAction(numbered.id, null), { ok: false, error: "Ungültige Eingabe." });
    assert.equal((await cardOf(frozen.id)).title, "Karte");

    // Sortieraktionen: Alles andere als eine Liste ändert nichts und wirft nicht.
    await actions.api.settings.reorderStatusesAction(board.id, "kein Feld");
    await actions.api.settings.reorderStatusesAction(board.id, [receipts.id, receipts.id, open.id]);
    const order = (await db.select().from(s.boardStatuses).where(eq(s.boardStatuses.boardId, board.id)).orderBy(s.boardStatuses.position)).map((row) => row.position);
    assert.deepEqual(order, [0, 1, 2, 3, 4, 5, 6], "doppelte Einträge ergeben keine doppelten Positionen");

    // Normales Board: Weggeräumte Karten behalten ihren Erledigt-Zeitpunkt, wenn die Done-Spalte wechselt oder entfällt.
    const [normal] = await db.insert(s.boards).values({ name: `R18 normal ${randomUUID()}`, ownerId: admin.id }).returning();
    const [todo, done, other] = await db.insert(s.boardStatuses).values([{ boardId: normal.id, name: "Offen", position: 0 }, { boardId: normal.id, name: "Erledigt", position: 1 }, { boardId: normal.id, name: "Fertig", position: 2 }]).returning();
    await db.update(s.boards).set({ doneStatusId: done.id, doneSweepTime: "03:00" }).where(eq(s.boards.id, normal.id));
    const finished = new Date(Date.now() - 5 * 86_400_000);
    const archived = await addCard(normal.id, done.id, { doneSince: finished, archivedAt: new Date(Date.now() - 4 * 86_400_000) });
    const waiting = await addCard(normal.id, done.id, { doneSince: finished });
    await addCard(normal.id, todo.id);
    const change = new FormData();
    change.set("enabled", "on"); change.set("statusId", String(other.id)); change.set("time", "04:30");
    assert.equal((await actions.api.settings.setDoneColumnAction(normal.id, {}, change)).error, undefined);
    assert.equal((await cardOf(archived.id)).doneSince?.getTime(), finished.getTime(), "archivierte Karte bleibt erledigt");
    assert.equal((await cardOf(waiting.id)).doneSince, null, "nicht archivierte Karte außerhalb der neuen Done-Spalte ist nicht mehr erledigt");
    assert.equal((await actions.api.settings.setDoneColumnAction(normal.id, {}, new FormData())).error, undefined);
    assert.equal((await cardOf(archived.id)).doneSince?.getTime(), finished.getTime());
  } finally {
    actAs(undefined);
    await actions.close();
  }
});

test("Haushaltsjahre: gesperrte Bestände nehmen keine neuen Boards und keine übertragenen Einplanungen an; Konten im Papierkorb verhindern das Sperren", { timeout: 180_000 }, async () => {
  isolated();
  const { admin, account, second, yearIds } = await twoYears();
  const source = await applicationBoard(admin.id, yearIds[0]), target = await applicationBoard(admin.id, yearIds[1]);
  const card = await addCard(source.board.id, source.open.id);
  await db.insert(s.cardBudgetPlans).values({ cardId: card.id, allocations: [{ amount: 1000, budgetTitle: "1200", accountId: account.id }] });

  // Die Finanzübersicht des Zieljahres ist bereits gesperrt: Der Übertrag würde sie nachträglich verändern.
  const [overview] = await db.select().from(s.financeBoards).where(and(eq(s.financeBoards.accountId, account.id), eq(s.financeBoards.year, second)));
  await pool.query("update finance_boards set closed_at = now(), closed_by = $2 where id = $1", [overview.id, admin.id]);
  await assert.rejects(years.transferCards(admin, [card.id], target.board.id, target.open.id), /gesperrte Finanzübersicht/);
  assert.equal((await cardOf(card.id)).boardId, source.board.id);

  // Ohne Einplanung auf einem gesperrten Konto bleibt der Übertrag möglich und hebt „Nachgereicht“ auf.
  const free = await addCard(source.board.id, source.open.id, { resubmittedAt: new Date() });
  await years.transferCards(admin, [free.id], target.board.id, target.open.id);
  const moved = await cardOf(free.id);
  assert.deepEqual([moved.boardId, moved.resubmittedAt], [target.board.id, null]);

  // Sobald ein Kassenbuch des Jahres gesperrt ist, waren alle Antragsboards gesperrt: keine neuen mehr.
  const [book] = await db.select().from(s.cashbooks).where(and(eq(s.cashbooks.accountId, account.id), eq(s.cashbooks.year, second)));
  await pool.query("update cashbooks set closed_at = now(), closed_by = $2 where id = $1", [book.id, admin.id]);
  await assert.rejects(createBoardFromTemplate(admin.id, `R18 ${randomUUID()}`, null, null, { attachmentFields: ["finance_request", "student_card"], fiscalYearId: yearIds[1] }), /Kassenbuch gesperrt/);
  const loose = await applicationBoard(admin.id);
  await assert.rejects(years.assignBoardToYear(admin, loose.board.id, yearIds[1]), /Kassenbuch gesperrt/);
  await years.assignBoardToYear(admin, loose.board.id, yearIds[0]);

  // Ein Konto im Papierkorb, auf das das Board verweist: Nach der Sperre ließe es sich nie mehr endgültig löschen.
  const [spare] = await db.insert(s.accounts).values({ name: `Ersatz ${randomUUID()}` }).returning();
  const closing = await applicationBoard(admin.id, yearIds[0]);
  await db.update(s.boards).set({ defaultAccountId: spare.id }).where(eq(s.boards.id, closing.board.id));
  const entry = await moveToTrash(admin, "account", spare.id, "LÖSCHEN");
  await assert.rejects(years.closeApplicationBoard(admin, closing.board.id, "SPERREN"), /Papierkorb/);
  await restoreTrashEntry(admin, entry, "WIEDERHERSTELLEN");
  await years.closeApplicationBoard(admin, closing.board.id, "SPERREN");
  assert.ok((await db.select().from(s.boards).where(eq(s.boards.id, closing.board.id)))[0].closedAt);
});

test("Inventar: Am Gegenstand lassen sich nur Kaufbelege hochladen; Unterlagen gelöschter Leihvorgänge bleiben auffindbar", async () => {
  isolated();
  const admin = await person();
  const [inventory] = await db.insert(s.inventoryBoards).values({ name: `R18 ${randomUUID()}`, ownerId: admin.id }).returning();
  const [item] = await db.insert(s.inventoryItems).values({ boardId: inventory.id, name: "Beamer" }).returning();
  const [loan] = await db.insert(s.inventoryLoans).values({ itemId: item.id, status: "requested", borrower: "Max", token: randomUUID() }).returning();
  await db.insert(s.inventoryLoanItems).values({ loanId: loan.id, itemId: item.id, quantity: 1 });
  const file = (kind: string, loanId: number | null, filename: string) => ({ itemId: item.id, loanId, kind, filename, path: `inventory/${item.id}/${randomUUID()}.pdf`, mime: "application/pdf", size: 10 });
  await db.insert(s.inventoryAttachments).values([file("receipt", null, "kaufbeleg.pdf"), file("loan_contract", loan.id, "vertrag.pdf"), file("loan_request", loan.id, "antrag.pdf")]);
  assert.deepEqual(await listDetachedLoanAttachments(item.id), [], "Unterlagen eines bestehenden Vorgangs stehen am Vorgang");
  await deleteLoan(loan.id, admin.id);
  assert.deepEqual((await listDetachedLoanAttachments(item.id)).map((row) => row.filename).sort(), ["antrag.pdf", "vertrag.pdf"]);
  assert.deepEqual(await listDetachedLoanAttachments(2_147_483_648), []);

  const actions = await loadServerActions({ files: "app/intern/inventar/item/[itemId]/attachment-actions.ts" });
  try {
    actAs(admin);
    for (const kind of ["loan_contract", "loan_request", "student_card", "other", "unbekannt"]) {
      const form = new FormData();
      form.set("itemId", String(item.id)); form.set("kind", kind); form.set("file", pdf());
      assert.deepEqual(await actions.api.files.uploadInventoryAttachmentAction({}, form), { error: "Ungültige Dateiart." }, kind);
    }
    assert.equal((await db.select().from(s.inventoryAttachments).where(eq(s.inventoryAttachments.itemId, item.id))).length, 3);
  } finally {
    actAs(undefined);
    await actions.close();
  }
});
