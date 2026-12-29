// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
// Befunde A1 bis A7 (Zugriff, Datenabfluss) und C1 bis C8 (Ausleihe, Betrieb) der zweiten Prüfung vom 29.12.2026.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, readdir, stat, utimes, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { eq } from "drizzle-orm";
import { db, pool } from "../lib/db";
import * as s from "../lib/db/schema";
import { getAccountDetails, getAccounts } from "../lib/accounts";
import { absPath, diskFileName, validateUpload, writeStoredFile } from "../lib/attachments";
import { emptyDraft, withoutHiddenOffers, type DraftItem } from "../lib/application-portal/model";
import { createDraft, loadDraft } from "../lib/application-portal/drafts";
import { createLoanBoardForInventory } from "../lib/boards";
import { checkUploadsWritable } from "../lib/bootstrap";
import { env } from "../lib/env";
import { clientIpFrom } from "../lib/client-ip";
import { createInventoryBoard, getInventoryBoardById } from "../lib/inventory";
import { listInventoryAttachments, listLoanAttachments } from "../lib/inventory-attachments";
import { createInventoryItem, type ItemInput } from "../lib/inventory-items";
import { getPublicBoardData } from "../lib/inventory-public";
import { createLoan, createLoanRequest, getFreeQuantities, listInventoryBoardLoanCards, loanActivationError, submitLoanContract, withdrawLoan } from "../lib/inventory-loans";
import { getOverviewItems } from "../lib/inventory-overview";
import { removeOrphanedUploads } from "../lib/orphan-uploads";
import { submitPublicApplication } from "../lib/public-application-submission";
import { submitPublicFeedback } from "../lib/public-feedback-submission";
import { logUnexpected } from "../lib/reports/errors";
import { actAs, loadServerActions } from "./helpers/server-actions";
import { withFormModule } from "./helpers/form-module";

after(() => pool.end());
const token = () => randomUUID().replaceAll("-", "").slice(0, 30);
const base: ItemInput = { name: "Beamer", groupName: null, quantity: 1, number: null, serialNumber: null, condition: "active", conditionNote: null, lendable: true, locationId: null, price: null, purchaseDate: null, vendor: null, notes: null, categoryIds: [] };
const loanData = (borrower: string) => ({ borrower, borrowerEmail: "a@example.org", purpose: null, startDate: null, endDate: null, notes: null });

async function inventory() {
  assert.match(new URL(process.env.DATABASE_URL!).pathname, /^\/orlina_workflows_test_/);
  const [owner] = await db.insert(s.users).values({ username: `second-${randomUUID()}` }).returning();
  const id = await createInventoryBoard(owner.id, `Inventar ${randomUUID()}`, null);
  await createLoanBoardForInventory((await getInventoryBoardById(id))!, "Leihe");
  const board = (await getInventoryBoardById(id))!;
  const loan = async (loanId: number) => (await db.select().from(s.inventoryLoans).where(eq(s.inventoryLoans.id, loanId)))[0];
  return { owner, board, loan, item: (patch: Partial<ItemInput> = {}) => createInventoryItem(id, owner.id, { ...base, ...patch }) };
}

test("C1: eine zurückgezogene oder abgelehnte Anfrage lässt sich nicht mehr in „in Ausleihe“ ziehen", async () => {
  const f = await inventory(), itemId = await f.item();
  const file = { relPath: `inventory/${itemId}/x.pdf`, filename: "x.pdf", mime: "application/pdf", size: 1, sha256: "0".repeat(64) };
  const request = await createLoanRequest([{ itemId, quantity: 1 }], loanData("Alex"), file);
  const cardId = (await f.loan(request.id)).cardId!, active = f.board.loanActiveStatusId!;
  await withdrawLoan(request.id);
  await withdrawLoan(request.id);
  const activity = await db.select().from(s.cardActivity).where(eq(s.cardActivity.cardId, cardId));
  assert.equal(activity.filter((row) => row.type === "loan_withdrawn").length, 1, "der Rückzug steht genau einmal im Kartenverlauf");
  assert.match((await db.transaction((tx) => loanActivationError(tx, cardId, active)))!, /zurückgezogen/);
  await db.update(s.inventoryLoans).set({ status: "rejected" }).where(eq(s.inventoryLoans.id, request.id));
  assert.match((await db.transaction((tx) => loanActivationError(tx, cardId, active)))!, /abgelehnt/);
  const { api, close } = await loadServerActions({ board: "app/intern/board/actions.ts" });
  try {
    actAs(f.owner);
    assert.match((await api.board.moveCardAction(cardId, active, [cardId])).error, /abgelehnt/);
    // A1: Karten ohne Leihvorgang ließen sich auf diesem Board nie wieder löschen.
    assert.match((await api.board.createBlankCardAction(f.board.loanBoardId)).error, /über das Inventar/);
  } finally { actAs(undefined); await close(); }
  assert.equal((await db.select().from(s.cards).where(eq(s.cards.boardId, f.board.loanBoardId!))).length, 1);
});

test("C7: eine wieder aufgenommene Karte belegt den Bestand schon vor dem Statusabgleich", async () => {
  const f = await inventory(), itemId = await f.item();
  const id = await createLoan([{ itemId, quantity: 1 }], f.owner.id, loanData("Alex"));
  await db.update(s.inventoryLoans).set({ status: "returned", returnedAt: new Date() }).where(eq(s.inventoryLoans.id, id));
  assert.equal((await getFreeQuantities([itemId])).get(itemId), 0, "die Karte liegt in „in Ausleihe“");
  await db.update(s.cards).set({ statusId: f.board.loanReturnedStatusId! }).where(eq(s.cards.id, (await f.loan(id)).cardId!));
  assert.equal((await getFreeQuantities([itemId])).get(itemId), 1);
});

test("A7: das öffentliche Inventar zeigt die Gruppe nur, wenn das Feld eingeschaltet ist", async () => {
  const f = await inventory();
  await f.item({ groupName: "Interne Gruppe" });
  const visible = (value: boolean) => db.insert(s.inventoryBoardFields).values({ boardId: f.board.id, fieldKey: "group", visible: value }).onConflictDoUpdate({ target: [s.inventoryBoardFields.boardId, s.inventoryBoardFields.fieldKey], set: { visible: value } });
  await visible(false);
  assert.equal((await getPublicBoardData(f.board.id)).items[0].groupName, null);
  await visible(true);
  assert.equal((await getPublicBoardData(f.board.id)).items[0].groupName, "Interne Gruppe");
});

test("A2: Kontolisten für den Browser enthalten keine IBAN", async () => {
  const [account] = await db.insert(s.accounts).values({ name: `Konto ${randomUUID()}`, iban: "DE89370400440532013000" }).returning();
  assert.deepEqual((await getAccounts()).find((row) => row.id === account.id), { id: account.id, name: account.name });
  assert.equal((await getAccountDetails()).find((row) => row.id === account.id)?.iban, account.iban);
});

test("A4: Vergleichsangebote unterhalb der Schwelle gehören nicht zum Antrag", () => {
  const item = (amountCents: number): DraftItem => ({ ...emptyDraft().items[0], id: randomUUID(), label: "Kabel", amountCents, invoice: true, productName: "", productUrl: "https://example.org/a", offers: [{ url: "javascript:alert(1)", priceCents: 1 }], offerReason: "alt" });
  const data = withoutHiddenOffers({ ...emptyDraft(), items: [item(1000), item(5000)] }, 3000);
  assert.deepEqual(data.items.map((row) => [row.offers.length, row.offerReason]), [[0, ""], [1, "alt"]]);
});

test("A5: eine wiederholte Einreichung bleibt abrufbar, wenn Bereich oder Standort inzwischen aus ist", () => withFormModule("locations", async () => {
  const name = randomUUID();
  const [owner] = await db.insert(s.users).values({ username: name }).returning();
  const [board] = await db.insert(s.boards).values({ name, ownerId: owner.id }).returning();
  const [status] = await db.insert(s.boardStatuses).values({ boardId: board.id, name: "Eingang" }).returning();
  const [area] = await db.insert(s.feedbackAreas).values({ name, enabled: false, targetBoardId: board.id, targetStatusId: status.id }).returning();
  const [location] = await db.insert(s.locations).values({ name, enabled: false, targetBoardId: board.id, targetStatusId: status.id }).returning();
  const pdf = () => new File(["%PDF-1.4"], "a.pdf", { type: "application/pdf" });
  const feedback = (known: boolean) => submitPublicFeedback<string>({ areaId: area.id, submitterName: "", feedback: "Hallo" }, { activityDetail: "Test", preflightTx: async (_tx, fields) => known && fields.feedback === "Hallo" ? "replay" : null });
  const files = { finance_request: pdf(), student_card: pdf() };
  const application = (known: boolean, upload: Record<string, unknown> = files) => submitPublicApplication<string>({ email: "a@example.org", locationId: location.id, title: "T", applicant: "A", files: upload }, { activityDetail: "Test", preflightTx: async (_tx, uploads) => known && uploads.length === 2 ? "replay" : null });
  const outcome = (result: { ok: boolean; reason?: string; value?: string }) => result.value ?? result.reason;
  assert.deepEqual([outcome(await feedback(true)), outcome(await feedback(false))], ["replay", "area"]);
  assert.deepEqual([outcome(await application(true)), outcome(await application(false)), outcome(await application(true, {}))], ["replay", "location", "location"]);
  assert.equal((await db.select().from(s.cards).where(eq(s.cards.boardId, board.id))).length, 0);
}));

test("C4/C5: lange Dateinamen werden angenommen und abgebrochene Schreibvorgänge hinterlassen nichts", async () => {
  const name = `${"Studierendenausweis-Ä".repeat(12)}.pdf`;
  assert.ok(Buffer.byteLength(name) > 255);
  const draft = (await loadDraft(await createDraft(new File(["%PDF-1.4"], name, { type: "application/pdf" }))))!;
  assert.ok((await stat(absPath(draft.studentCardPath!))).isFile());
  assert.ok(diskFileName(name).length <= 120);
  const path = `cards/0/${randomUUID()}.pdf`;
  await writeStoredFile(path, Buffer.from("eins"));
  await assert.rejects(writeStoredFile(path, Buffer.from("zwei")), /EEXIST/);
  assert.equal((await stat(absPath(path))).size, 4, "eine vorhandene Datei bleibt unberührt");
});

test("C6: Uploads ohne Datenbankeintrag verschwinden nach 30 Tagen, alles andere bleibt", async () => {
  const f = await inventory(), itemId = await f.item();
  const [card] = await db.insert(s.cards).values({ boardId: f.board.loanBoardId!, statusId: f.board.loanActiveStatusId!, title: "K", applicant: "", token: token() }).returning();
  const old = new Date(Date.now() - 31 * 86_400_000);
  const put = async (path: string, time = old) => { await mkdir(dirname(absPath(path)), { recursive: true }); await writeFile(absPath(path), "x"); await utimes(absPath(path), time, time); return path; };
  const [linked, orphan, fresh, trashed] = [await put(`cards/${card.id}/a.pdf`), await put(`cards/${card.id}/b.pdf`), await put(`cards/${card.id}/c.pdf`, new Date()), await put(`cards/${card.id}/d.pdf`)];
  const itemOrphan = await put(`inventory/${itemId}/ausweis.pdf`), foreign = await put("cards/2147483000/e.pdf"), other = await put("cashbooks/1/f.pdf");
  await db.insert(s.attachments).values({ cardId: card.id, kind: "other", filename: "a.pdf", path: linked, mime: "application/pdf", size: 1 });
  await db.insert(s.trashEntries).values({ kind: "attachment", entityId: 1, label: "d.pdf", deletedAt: new Date(), expiresAt: new Date(Date.now() + 40 * 86_400_000), context: {}, cleanupPaths: [trashed] });
  await removeOrphanedUploads();
  const exists = (path: string) => stat(absPath(path)).then(() => true, () => false);
  assert.deepEqual([await exists(orphan), await exists(itemOrphan)], [false, false]);
  assert.deepEqual([await exists(linked), await exists(fresh), await exists(trashed), await exists(foreign), await exists(other)], [true, true, true, true, true]);
});

test("C2: unerwartete Fehler stehen ohne Inhalte im Protokoll, ein gesperrter Uploadordner fällt beim Start auf", async () => {
  const lines: string[] = [], original = console.error;
  console.error = (...args: unknown[]) => { lines.push(args.join(" ")); };
  const folder = env.UPLOAD_DIR;
  try {
    logUnexpected("test", new Error("Failed query: insert … Max Mustermann", { cause: Object.assign(new Error("geheim"), { code: "23505" }) }));
    assert.equal(await checkUploadsWritable(), true);
    assert.equal((await readdir(folder)).some((name) => name.startsWith(".schreibtest")), false);
    await writeFile(join(folder, "datei"), "");
    assert.equal(await checkUploadsWritable(join(folder, "datei")), false);
  } finally { console.error = original; }
  assert.equal(lines.length, 2);
  assert.equal(lines[0], "[test] Unerwarteter Fehler: Error < Error 23505");
  assert.match(lines[1], /nicht beschreibbar/);
});

test("J1: die Dateiendung muss zum gemeldeten Dateityp passen", () => {
  const check = (name: string, type: string) => validateUpload(new File(["x"], name, { type }), ["application/pdf", "image/png", "image/jpeg"]);
  assert.equal(check("Vertrag 12.01.2027", "application/pdf"), null, "ein Datum am Ende ist keine Dateiendung");
  for (const [name, type] of [["Rechnung.exe", "application/pdf"], ["a.html", "application/pdf"], ["Bild.png", "application/pdf"], ["Ausweis.pdf.scr", "image/png"]]) assert.match(check(name, type)!, /Dateiendung/, name);
  for (const [name, type] of [["Rechnung.PDF", "application/pdf"], ["Ausweis.jfif", "image/jpeg"], ["Ausweis.jpeg", "image/jpeg"], ["Scan", "application/pdf"], ["Scan.pdf", ""]]) assert.equal(check(name, type), null, name);
});

test("J3: Inventardateien gehen ohne Speicherpfad und Person an die Oberfläche", async () => {
  const f = await inventory(), itemId = await f.item();
  const file = { relPath: `inventory/${itemId}/geheim.pdf`, filename: "Ausweis.pdf", mime: "application/pdf", size: 1, sha256: "0".repeat(64) };
  const request = await createLoanRequest([{ itemId, quantity: 1 }], loanData("Alex"), file);
  await db.insert(s.inventoryAttachments).values({ itemId, loanId: request.id, kind: "loan_contract", filename: "Vertrag.pdf", path: "x/vertrag.pdf", mime: "application/pdf", size: 1, uploadedBy: f.owner.id });
  const listed = await listLoanAttachments(request.id);
  assert.deepEqual(listed.map((row) => [row.filename, row.fromBorrower]).sort(), [["Ausweis.pdf", true], ["Vertrag.pdf", false]]);
  for (const row of [...listed, ...Object.values(await listInventoryAttachments(itemId)).flat()]) assert.deepEqual(Object.keys(row).sort(), ["filename", "fromBorrower", "id", "kind", "mime", "uploadedAt"]);
});

test("J4: für alle Limits zählt der vom Proxy angehängte Eintrag, nicht der vom Client gesetzte", () => {
  assert.equal(clientIpFrom(new Headers({ "x-forwarded-for": "1.1.1.1, 9.9.9.9" })), "9.9.9.9");
  assert.equal(clientIpFrom(new Headers({ "x-forwarded-for": "1.1.1.1", "x-real-ip": "9.9.9.9" })), "9.9.9.9");
});

test("K1: der Gesamtwert des Anlagenverzeichnisses berücksichtigt die Stückzahl", async () => {
  const f = await inventory(), before = (await getOverviewItems()).total;
  await db.update(s.inventoryBoards).set({ includeInOverview: true }).where(eq(s.inventoryBoards.id, f.board.id));
  const itemId = await f.item({ quantity: 10, price: 123_456 });
  const { items, total } = await getOverviewItems();
  assert.deepEqual((({ quantity, price, value }) => ({ quantity, price, value }))(items.find((row) => row.itemId === itemId)!), { quantity: 10, price: 123_456, value: 1_234_560 });
  assert.equal(total - before, 1_234_560);
});

test("K4: ein eingesendeter Leihvertrag ist erkennbar, auch wenn die Karte in ihrer Spalte bleibt", async () => {
  const f = await inventory(), itemId = await f.item();
  const file = { relPath: `inventory/${itemId}/k4.pdf`, filename: "x.pdf", mime: "application/pdf", size: 1, sha256: "0".repeat(64) };
  const request = await createLoanRequest([{ itemId, quantity: 1 }], loanData("Alex"), file);
  await db.update(s.inventoryLoans).set({ status: "contract_provided" }).where(eq(s.inventoryLoans.id, request.id));
  const cardId = (await f.loan(request.id)).cardId!, entry = async () => (await listInventoryBoardLoanCards(f.board.id)).find((row) => row.loanId === request.id)!;
  assert.equal((await entry()).contractArrived, false);
  assert.equal(await submitLoanContract(request.id), true);
  assert.equal((await entry()).contractArrived, true);
  assert.equal((await entry()).columnName, "Eingegangen");
  const activity = await db.select().from(s.cardActivity).where(eq(s.cardActivity.cardId, cardId));
  assert.equal(activity.filter((row) => row.type === "loan_contract").length, 1);
});
