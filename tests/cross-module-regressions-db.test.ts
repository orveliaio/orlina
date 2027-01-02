// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
// Befunde der modulübergreifenden Prüfung vom 29.12.2026 (docs/AUDIT_2026-12-29.md, Durchgang 2).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { db, pool } from "../lib/db";
import * as s from "../lib/db/schema";
import { createBoardFromTemplate } from "../lib/boards";
import { moveCard } from "../lib/card-move";
import { lockApplicationCard } from "../lib/card-lock";
import { moveToTrash } from "../lib/trash";
import { defaultCashbookConfig } from "../lib/cashbook-types";
import { saveCashbookArchive } from "../lib/cashbook/archive";
import { getFeedbackByToken } from "../lib/public-feedback-submission";
import { getFinanceBoardById } from "../lib/finance";
import { getApplicationModuleState, setApplicationModule } from "../lib/application-form-modules";
import * as years from "../lib/fiscal-years";
import * as meetings from "../lib/meetings/service";
import { cardMeetingInfo, linkCardMeeting } from "../lib/meetings/card-links";
import { financeCandidates, planFinanceCard, saveFinanceConfiguration } from "../lib/meetings/finance";
import { emptyDraft } from "../lib/application-portal/model";
import { createDraft, loadDraft, saveDraft } from "../lib/application-portal/drafts";
import { draftState, submitDraft } from "../lib/application-portal/submission";
import { getApplicationSettings } from "../lib/application-portal/settings";
import { withdrawApplication } from "../lib/application-portal/withdrawal";
import { fillApprovedAmounts, generateDecision } from "../lib/application-portal/review";
import { withFormModule } from "./helpers/form-module";
import { actAs, loadServerActions } from "./helpers/server-actions";
import { freeFiscalYear } from "./helpers/fiscal-year";

after(() => pool.end());
const key = () => randomUUID().slice(0, 8);
const cardToken = () => randomUUID().replaceAll("-", "").slice(0, 30);
const form = (values: Record<string, string>) => { const data = new FormData(); for (const [name, value] of Object.entries(values)) data.set(name, value); return data; };
const meetingInput = (areaId: number, title: string) => ({ areaId, title, startsAt: "2027-01-11T18:00", submissionDeadline: "", location: "", chair: "", state: "planning" as const });
async function person(role: "admin" | "user" = "user") {
  assert.match(new URL(process.env.DATABASE_URL!).pathname, /^\/orlina_workflows_test_/);
  return (await db.insert(s.users).values({ username: `cross-${randomUUID()}`, role }).returning())[0];
}

test("ein gespeichertes Nextcloud-Passwort wird nie für einen anderen Server übernommen", async () => {
  const owner = await person(), manager = await person();
  const [board] = await db.insert(s.boards).values({ name: "NC", ownerId: owner.id }).returning();
  await db.insert(s.boardAccess).values({ boardId: board.id, userId: manager.id, accessLevel: "write" });
  await db.insert(s.boardManagers).values({ boardId: board.id, userId: manager.id });
  const { api, close } = await loadServerActions({ settings: "app/intern/board/[id]/einstellungen/actions.ts" });
  const save = (values: Record<string, string>) => api.settings.setArchiveConfigAction(board.id, {}, form({ enabled: "on", ncUsername: "archiv", ncPassword: "", targetFolder: "/A", ...values }));
  const stored = async () => (await db.select().from(s.boardArchive).where(eq(s.boardArchive.boardId, board.id)))[0];
  try {
    actAs(owner);
    assert.ok((await save({ ncUrl: "https://cloud.example.org/dav/a/", ncPassword: "synthetisch" })).success);
    const before = await stored();
    actAs(manager);
    assert.match((await save({ ncUrl: "https://collector.example.net/dav/a/" })).error, /App-Passwort erneut/);
    assert.deepEqual(await stored(), before);
    // Auch der Umweg über eine geleerte Adresse gibt das Passwort nicht frei.
    assert.ok((await save({ enabled: "off", ncUrl: "" })).success);
    assert.match((await save({ ncUrl: "https://collector.example.net/dav/a/" })).error, /App-Passwort erneut/);
    assert.ok((await save({ ncUrl: "https://collector.example.net/dav/a/", ncPassword: "eigenes" })).success);
    // Pfad und Ordner desselben Servers bleiben ohne neue Eingabe änderbar.
    assert.ok((await save({ ncUrl: "https://collector.example.net/dav/b/", targetFolder: "/B" })).success);
  } finally { actAs(undefined); await close(); }

  const [book] = await db.insert(s.cashbooks).values({ name: "B", ownerId: owner.id, config: defaultCashbookConfig }).returning();
  const config = { enabled: true, ncUrl: "https://cloud.example.org/dav/", ncUsername: "archiv", ncPassword: "synthetisch", targetFolder: "/B" };
  await saveCashbookArchive(owner, book.id, 0, config);
  await assert.rejects(saveCashbookArchive(owner, book.id, 1, { ...config, ncUrl: "https://collector.example.net/dav/", ncPassword: "" }), /App-Passwort erneut/);
  await saveCashbookArchive(owner, book.id, 1, { ...config, targetFolder: "/C", ncPassword: "" });
});

test("ein zurückgezogener Antrag lässt sich weder sperren noch in eine Sitzung einplanen", () => withFormModule("finance", async () => {
  const admin = await person("admin"), x = key();
  const [template] = await db.insert(s.boardTemplates).values({ name: `P ${x}` }).returning();
  const columns: Omit<typeof s.boardTemplateStatuses.$inferInsert, "templateId" | "position">[] = [
    { name: "Eingegangen", allowsAmendment: true }, { name: "Geplant" }, { name: "Angenommen", isLockColumn: true, isReceiptTrigger: true }, { name: "Abgelehnt", isLockColumn: true, role: "rejected" },
    { name: "Quittungen", role: "receipt_target" }, { name: "Bezahlt", role: "completed" }, { name: "Verfallen", role: "expired" }, { name: "Zurückgezogen", role: "withdrawn" },
  ];
  await db.insert(s.boardTemplateStatuses).values(columns.map((column, position) => ({ ...column, templateId: template.id, position })));
  const boardId = await createBoardFromTemplate(admin.id, `PB ${x}`, null, template.id, { attachmentFields: ["finance_request", "annex_a", "annex_b", "student_card", "receipts"] });
  const statuses = await db.select().from(s.boardStatuses).where(eq(s.boardStatuses.boardId, boardId));
  const status = (name: string) => statuses.find((row) => row.name === name)!.id;
  const [location] = await db.insert(s.locations).values({ name: `L ${x}`, module: "finance", enabled: true, targetBoardId: boardId, targetStatusId: status("Eingegangen") }).returning();
  const { declarationVersion } = await getApplicationSettings();
  const submit = async () => {
    const token = await createDraft(new File([Buffer.from("%PDF-1.4 synthetic")], "ausweis.pdf", { type: "application/pdf" }));
    await saveDraft(token, (await loadDraft(token))!.revision, {
      ...emptyDraft(), applicant: { name: "Erika Muster", email: "erika@example.org" },
      event: { title: "Spieleabend", date: "", place: "Mensa", participants: null, description: "Ein Abend mit Brettspielen." },
      items: [{ id: "b", label: "Snacks", amountCents: 5000, invoice: false, productName: "", productUrl: "", offers: [], offerReason: "" }],
      invoiceChosen: true, receiptConfirmed: true, payee: { holder: "Erika Muster", iban: "DE89370400440532013000", bank: "Testbank", reason: "Einkauf im Handel" },
    }, location.id);
    const state = await draftState(token);
    return submitDraft(token, { revision: state!.draft.revision, dataHash: state!.hash, declarationVersion, accepted: true });
  };
  try {
    const decided = await submit();
    await fillApprovedAmounts(admin, decided.cardId, true);
    await generateDecision(admin, decided.cardId, "approved", false);
    await moveCard(admin, decided.cardId, status("Angenommen"));
    await withdrawApplication(decided.statusToken, { reason: "Termin entfällt", accepted: true });
    await assert.rejects(lockApplicationCard(admin, decided.cardId, status("Angenommen"), { acknowledgeUnsigned: true }), /zurückgezogen/);
    const [card] = await db.select().from(s.cards).where(eq(s.cards.id, decided.cardId));
    assert.equal(card.lockedAt, null);

    const waiting = await submit(), withdrawn = await submit();
    await withdrawApplication(withdrawn.statusToken, { reason: "", accepted: true });
    const [area] = await db.insert(s.meetingAreas).values({ name: `A ${x}`, ownerId: admin.id }).returning();
    await saveFinanceConfiguration(admin, area.id, boardId, [status("Eingegangen")], status("Geplant"));
    const meetingId = await meetings.saveMeeting(admin, null, meetingInput(area.id, "S"));
    const [root] = await db.insert(s.meetingTopics).values({ meetingId, title: "Finanzanträge", isFinanceTopic: true, state: "scheduled", createdBy: admin.id }).returning();
    assert.deepEqual((await financeCandidates(admin, root.id)).map((row) => row.id), [waiting.cardId]);
    const [meeting] = await db.select().from(s.meetings).where(eq(s.meetings.id, meetingId));
    await assert.rejects(planFinanceCard(admin, root.id, withdrawn.cardId, meeting.revision), /zurückgezogen/);
    await assert.rejects(linkCardMeeting(admin, withdrawn.cardId, meetingId, -1), /zurückgezogen|Sitzungsfeld/);
    const [after] = await db.select().from(s.cards).where(eq(s.cards.id, withdrawn.cardId));
    assert.equal(after.statusId, status("Eingegangen"));
  } finally { await db.update(s.locations).set({ enabled: false }).where(eq(s.locations.id, location.id)); }
}));

test("eine Karte lässt sich lösen und neu verknüpfen, während ihre Sitzung im Papierkorb liegt", async () => {
  const owner = await person(), x = key();
  const [board] = await db.insert(s.boards).values({ name: "A", ownerId: owner.id, isApplicationBoard: true }).returning();
  const [status] = await db.insert(s.boardStatuses).values({ boardId: board.id, name: "E" }).returning();
  await db.insert(s.boardCardFields).values({ boardId: board.id, fieldKey: "meeting", visible: true }).onConflictDoNothing();
  for (const kind of ["meeting", "meeting_area"] as const) for (const relink of [true, false]) {
    const [oldArea, newArea] = await db.insert(s.meetingAreas).values(["alt", "neu"].map((name) => ({ name: `${name}-${x}-${kind}-${relink}`, ownerId: owner.id }))).returning();
    const oldId = await meetings.saveMeeting(owner, null, meetingInput(oldArea.id, "alt")), newId = await meetings.saveMeeting(owner, null, meetingInput(newArea.id, "neu"));
    const [card] = await db.insert(s.cards).values({ boardId: board.id, statusId: status.id, title: "K", applicant: "", token: cardToken() }).returning();
    await linkCardMeeting(owner, card.id, oldId, -1);
    const topic = async () => (await db.select().from(s.meetingTopics).where(eq(s.meetingTopics.financeCardId, card.id))).find((row) => row.meetingId === oldId);
    const frozen = await topic();
    await moveToTrash(owner, kind, kind === "meeting" ? oldId : oldArea.id, "LÖSCHEN", { areaName: oldArea.name });
    await linkCardMeeting(owner, card.id, relink ? newId : null, (await cardMeetingInfo(owner, card.id)).revision);
    assert.equal((await db.select().from(s.cardMeetingLinks).where(eq(s.cardMeetingLinks.cardId, card.id)))[0].meetingId, relink ? newId : null);
    assert.deepEqual(await topic(), frozen, "Inhalte im Papierkorb bleiben unverändert");
  }
});

test("ungültige IDs ergeben „nicht gefunden“ statt eines Datenbankfehlers", async () => {
  for (const id of [99_999_999_999, 0, -1, 1.5, NaN]) assert.equal(await getFinanceBoardById(id), undefined);
});

test("ein altes Antragsboard nennt übertragene Karten, die noch auf ihre Sperre warten", async () => {
  const admin = await person("admin"), x = key(), first = await freeFiscalYear();
  const oldYear = await years.createFiscalYear(admin, first), newYear = await years.createFiscalYear(admin, first + 1);
  const options = { attachmentFields: ["receipts" as const] };
  const oldBoard = await createBoardFromTemplate(admin.id, `Alt ${x}`, null, null, { ...options, fiscalYearId: oldYear });
  const newBoard = await createBoardFromTemplate(admin.id, `Neu ${x}`, null, null, { ...options, fiscalYearId: newYear });
  const [open] = await db.insert(s.boardStatuses).values({ boardId: oldBoard, name: "Eingang" }).returning();
  const [lock, normal] = await db.insert(s.boardStatuses).values([{ boardId: newBoard, name: "Angenommen", isLockColumn: true }, { boardId: newBoard, name: "Prüfung", position: 1 }]).returning();
  const [card] = await db.insert(s.cards).values({ boardId: oldBoard, statusId: open.id, title: "Grillabend", applicant: "", token: cardToken() }).returning();
  await years.transferCards(admin, [card.id], newBoard, lock.id);
  assert.match((await years.yearBoardRemovalBlockers(oldYear, oldBoard)).join(), /„Grillabend“ auf „Neu/);
  await assert.rejects(years.deleteFiscalYear(admin, oldYear, "LÖSCHEN"), /Bestätigung ihrer Sperre/);
  await moveCard(admin, card.id, normal.id);
  await years.deleteFiscalYear(admin, oldYear, "LÖSCHEN");
});

test("Feedback zeigt eine noch unbestätigte Sperrspalte nicht öffentlich", async () => {
  const admin = await person("admin");
  const [board] = await db.insert(s.boards).values({ name: "F", ownerId: admin.id, isApplicationBoard: true }).returning();
  const [open, lock] = await db.insert(s.boardStatuses).values([{ boardId: board.id, name: "Eingang" }, { boardId: board.id, name: "Abgelehnt", position: 1, isLockColumn: true }]).returning();
  const [card] = await db.insert(s.cards).values({ boardId: board.id, statusId: open.id, title: "K", applicant: "A", token: cardToken() }).returning();
  await db.insert(s.feedbackSubmissions).values({ cardId: card.id, areaName: "X", submitterName: "Anonym", feedbackText: "t" });
  await moveCard(admin, card.id, lock.id);
  assert.equal((await getFeedbackByToken(card.token!))?.statusName, "Eingang");
  await lockApplicationCard(admin, card.id, lock.id);
  assert.equal((await getFeedbackByToken(card.token!))?.statusName, "Abgelehnt");
});

test("ein Finanzstandort braucht ein Board, das das Antragsportal auch annimmt", async () => {
  const admin = await person("admin"), x = key();
  const [state] = await db.select().from(s.applicationFormModules).where(eq(s.applicationFormModules.id, 1));
  await db.update(s.applicationFormModules).set({ activeModule: null }).where(eq(s.applicationFormModules.id, 1));
  await db.update(s.locations).set({ enabled: false }).where(eq(s.locations.module, "finance"));
  const { api, close } = await loadServerActions({ locations: "app/admin/standorte/actions.ts" });
  const [location] = await db.insert(s.locations).values({ name: `F ${x}`, module: "finance" }).returning();
  const route = async (boardId: number, statusId: number) => api.locations.setLocationTargetAction(location.id, {}, form({ boardId: String(boardId), statusId: String(statusId) }));
  const activate = async () => setApplicationModule(admin, "finance", true, (await getApplicationModuleState()).revision, "BESTÄTIGEN");
  try {
    actAs(admin);
    // Ohne Ausweisbereich: Die Bereiche stehen seit dem Erstellen fest, der Hinweis darf nicht auf die Einstellungen verweisen.
    const incomplete = await createBoardFromTemplate(admin.id, `Ohne Ausweis ${x}`, null, null, { attachmentFields: ["finance_request", "receipts"] });
    const [status] = await db.insert(s.boardStatuses).values({ boardId: incomplete, name: "Eingang" }).returning();
    assert.match((await route(incomplete, status.id)).error, /beim Erstellen eines Antragsboards festgelegt/);
    // Beide Bereiche, aber keine Pflichtspalten.
    const roleless = await createBoardFromTemplate(admin.id, `Ohne Rollen ${x}`, null, null, { attachmentFields: ["finance_request", "student_card", "receipts"] });
    const [open] = await db.insert(s.boardStatuses).values({ boardId: roleless, name: "Eingang" }).returning();
    assert.match((await route(roleless, open.id)).error, /Pflichtspalten/);
    // Ein bereits so eingerichteter Bestand lässt sich weder aktivieren noch das Modul damit einschalten.
    await db.update(s.locations).set({ targetBoardId: incomplete, targetStatusId: status.id }).where(eq(s.locations.id, location.id));
    assert.match((await api.locations.toggleLocationEnabledAction(location.id)).error, /beim Erstellen/);
    await db.update(s.locations).set({ enabled: true }).where(eq(s.locations.id, location.id));
    await assert.rejects(activate(), /Studierendenausweis/);
    await db.update(s.locations).set({ targetBoardId: roleless, targetStatusId: open.id }).where(eq(s.locations.id, location.id));
    await assert.rejects(activate(), /Pflichtspalten/);
  } finally {
    actAs(undefined);
    await db.update(s.locations).set({ enabled: false, targetBoardId: null, targetStatusId: null }).where(eq(s.locations.id, location.id));
    await db.update(s.applicationFormModules).set({ activeModule: state.activeModule }).where(eq(s.applicationFormModules.id, 1));
    await close();
  }
});
