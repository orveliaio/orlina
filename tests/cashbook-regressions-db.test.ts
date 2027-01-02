// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { and, eq } from "drizzle-orm";
import { PDFDocument } from "pdf-lib";
import { db, pool } from "../lib/db";
import * as s from "../lib/db/schema";
import { createBoardFromTemplate } from "../lib/boards";
import { getCashbookBudgetTitles } from "../lib/budget-title-catalog";
import { cashbookDocumentStates, entriesWithDocuments, entryWithDocuments, syncCashbookDocuments } from "../lib/cashbook/documents";
import { buildCashbookReport } from "../lib/cashbook/report";
import { correctCashbookEntry, saveCashbookDraft } from "../lib/cashbook/service";
import { addYearAccount, createFiscalYear, moveCashbookEntries } from "../lib/fiscal-years";
import { extractPdfText } from "../lib/pdf-text";
import { buildFinanceApplications } from "../lib/reports/applications";
import { freeFiscalYear } from "./helpers/fiscal-year";

process.env.PDF_RENDERER = "legacy";
after(() => pool.end());

const payment = { cardId: null as number | null, business: true, number: "G-1", receiptIds: [] as number[], amount: 1000, budgetTitle: "1200", holder: "Synthetische Person", iban: "DE89370400440532013000", bank: "Testbank", purpose: "", place: "", date: "" };
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
async function pdf(text: string) { const doc = await PDFDocument.create(); doc.addPage().drawText(text); return Buffer.from(await doc.save()); }
/** Verschlüsselt markiertes PDF: gültige Datei, die sich in keinen Report einfügen lässt. */
async function encryptedPdf() {
  const doc = await PDFDocument.create(); doc.addPage();
  doc.context.trailerInfo.Encrypt = doc.context.register(doc.context.obj({ Filter: "Standard", V: 1, R: 2, P: -44, O: "x".repeat(32), U: "y".repeat(32) }));
  return Buffer.from(await doc.save({ useObjectStreams: false }));
}
async function put(path: string, bytes: Buffer) { const target = join(process.env.UPLOAD_DIR!, path); await mkdir(dirname(target), { recursive: true }); await writeFile(target, bytes); return path; }
async function fixture() {
  assert.match(new URL(process.env.DATABASE_URL!).pathname, /^\/orlina_workflows_test_/, "isolated test database required");
  assert.match(process.env.UPLOAD_DIR!, /^\/(private\/)?tmp\/orlina-cashbook-test-/);
  const [admin] = await db.insert(s.users).values({ username: `cashbook-regression-${randomUUID()}`, role: "admin" }).returning();
  const [account] = await db.insert(s.accounts).values({ name: `Konto ${randomUUID()}` }).returning();
  const year = await freeFiscalYear();
  const first = await createFiscalYear(admin, year), second = await createFiscalYear(admin, year + 1);
  await addYearAccount(admin, first, account.id); await addYearAccount(admin, second, account.id);
  const book = async (value: number) => (await db.select().from(s.cashbooks).where(and(eq(s.cashbooks.accountId, account.id), eq(s.cashbooks.year, value))))[0];
  const finance = async (value: number) => (await db.select().from(s.financeBoards).where(and(eq(s.financeBoards.accountId, account.id), eq(s.financeBoards.year, value))))[0];
  const result = { admin, account, year, first, second, book: await book(year), nextBook: await book(year + 1), finance: await finance(year), nextFinance: await finance(year + 1) };
  await db.insert(s.financePlanItems).values([result.finance, result.nextFinance].map(board => ({ financeBoardId: board.id, kind: "expense" as const, haushaltstitel: "1200", title: "Material", plannedAmount: 1000000 })));
  return result;
}
const posted = async (cashbookId: number, creatorId: number, bookingDate: string | null, extra: Partial<typeof s.cashbookEntries.$inferInsert> = {}) =>
  (await db.insert(s.cashbookEntries).values({ cashbookId, creatorId, state: "posted", role: "speaker", authorizedAt: new Date(), bookingDate, data: payment, ...extra }).returning())[0];

test("a voucher interrupted after its file was written is generated on the next attempt", async () => {
  const f = await fixture();
  const entry = await posted(f.book.id, f.admin.id, `${f.year}-03-01`);
  await syncCashbookDocuments(entry.id);
  const voucher = (await entryWithDocuments(entry)).files.find(file => file.kind === "voucher")!;
  assert.ok(voucher);
  // Wie nach einem Abbruch zwischen Datei und Datenbank: Die Datei liegt schon da, der Vorgang kennt sie nicht.
  await db.update(s.cashbookSupplements).set({ files: [] }).where(eq(s.cashbookSupplements.entryId, entry.id));
  await pool.query("select queue_cashbook_documents($1)", [entry.id]);
  await new Promise(resolve => setTimeout(resolve, 1100));
  await syncCashbookDocuments(entry.id);
  const [retried] = await entriesWithDocuments([entry]);
  const vouchers = retried.files.filter(file => file.kind === "voucher");
  assert.equal(vouchers.length, 1);
  assert.equal(sha(await readFile(join(process.env.UPLOAD_DIR!, vouchers[0].path))), vouchers[0].sha256);
  const [job] = await db.select().from(s.cashbookDocumentJobs).where(eq(s.cashbookDocumentJobs.entryId, entry.id));
  assert.equal(job.completedRevision, job.revision);
  assert.equal(job.lastError, null);

  // Gemeinsame Abfrage für die Buchungsübersicht: gleicher Stand wie einzeln, auch ohne Unterlagen.
  const plain = await posted(f.book.id, f.admin.id, null);
  const states = await cashbookDocumentStates([entry.id, plain.id]);
  assert.deepEqual(states.get(entry.id)!.files, vouchers);
  assert.deepEqual(states.get(plain.id)!.files, []);
  assert.equal((await cashbookDocumentStates([])).size, 0);
});

test("a moved booking number is skipped by the counter of the next cashbook", async () => {
  const f = await fixture();
  await posted(f.book.id, f.admin.id, `${f.year}-01-02`);
  const undated = await posted(f.book.id, f.admin.id, null);
  const own = await posted(f.nextBook.id, f.admin.id, null);
  await moveCashbookEntries(f.admin, [undated.id], f.nextBook.id);
  const [moved] = await db.select().from(s.cashbookEntries).where(eq(s.cashbookEntries.id, undated.id));
  assert.equal(moved.bookingNumber, undated.bookingNumber, "moved entries keep their number");
  const next = await posted(f.nextBook.id, f.admin.id, null);
  const correction = await correctCashbookEntry(f.admin, moved.id, moved.revision, { ...payment, amount: 500 }, "Betrag berichtigt", "BESTÄTIGEN");
  const [corrected] = await db.select().from(s.cashbookEntries).where(eq(s.cashbookEntries.id, correction));
  const numbers = [own, moved, next, corrected].map(entry => entry.bookingNumber);
  assert.equal(new Set(numbers).size, 4, `unique numbers: ${numbers.join(", ")}`);
});

test("a moved draft stays editable and brings its sources into the new cashbook", async () => {
  const f = await fixture();
  const boardId = await createBoardFromTemplate(f.admin.id, `Anträge ${randomUUID()}`, null, null, { attachmentFields: ["finance_request", "receipts"], fiscalYearId: f.second });
  await db.insert(s.boardCardFields).values(["finance_request", "receipts", "number"].map(fieldKey => ({ boardId, fieldKey, visible: true }))).onConflictDoNothing();
  const [status] = await db.insert(s.boardStatuses).values({ boardId, name: "Angenommen", isLockColumn: true }).returning();
  const [card] = await db.insert(s.cards).values({ boardId, statusId: status.id, title: "Antrag", applicant: "Synthetisch", token: randomUUID(), number: "A-1" }).returning();
  await db.insert(s.cardBudgetPlans).values({ cardId: card.id, allocations: [{ amount: 5000, budgetTitle: "1200", accountId: f.account.id }] });
  const bytes = await pdf("Antrag");
  const attachments = [];
  for (const [kind, uploadPurpose] of [["finance_request", null], ["other", "receipt"]] as const) attachments.push((await db.insert(s.attachments).values({ cardId: card.id, kind, uploadPurpose, filename: `${kind}.pdf`, path: await put(`cards/${randomUUID()}.pdf`, bytes), mime: "application/pdf", size: bytes.length }).returning())[0]);
  await db.update(s.cards).set({ lockedAt: new Date(), lockedBy: f.admin.id }).where(eq(s.cards.id, card.id));
  const data = { ...payment, business: false, cardId: card.id, number: "A-1", receiptIds: [attachments[1].id] };
  // Der Vorgang stammt aus dem alten Kassenbuch: Seine Kopien liegen in dessen Ablage.
  const oldPath = `cashbooks/${f.book.id}/applications/${card.id}/${attachments[0].id}/${sha(bytes)}.pdf`;
  await put(oldPath, bytes);
  const [draft] = await db.insert(s.cashbookEntries).values({ cashbookId: f.book.id, creatorId: f.admin.id, state: "draft", role: "speaker", data, files: [{ id: `source-${attachments[0].id}-${sha(bytes)}`, sourceCardId: card.id, filename: "finance_request.pdf", path: oldPath, mime: "application/pdf", sha256: sha(bytes), kind: "application", sourceAttachmentId: attachments[0].id }] }).returning();
  await moveCashbookEntries(f.admin, [draft.id], f.nextBook.id);
  const [moved] = await db.select().from(s.cashbookEntries).where(eq(s.cashbookEntries.id, draft.id));
  await saveCashbookDraft(f.admin, f.nextBook.id, draft.id, moved.revision, { ...data, holder: "Andere Person" }, "speaker");
  const [saved] = await db.select().from(s.cashbookEntries).where(eq(s.cashbookEntries.id, draft.id));
  const application = saved.files.find(file => file.kind === "application" && !file.obsolete)!;
  assert.ok(application.path.startsWith(`cashbooks/${f.nextBook.id}/`), application.path);
  assert.equal(sha(await readFile(join(process.env.UPLOAD_DIR!, application.path))), sha(bytes));
  // Danach ist der Vorgang von der alten Ablage unabhängig.
  await unlink(join(process.env.UPLOAD_DIR!, oldPath));
  await saveCashbookDraft(f.admin, f.nextBook.id, draft.id, saved.revision, data, "speaker");
});

test("documents that cannot be inserted get a notice page instead of breaking the report", async () => {
  const f = await fixture();
  const broken = await encryptedPdf(), good = await pdf("Lesbare Quittung");
  const files = [];
  for (const [filename, bytes] of [["Verschlossene Rechnung.pdf", broken], ["Quittung.pdf", good]] as const) files.push({ id: randomUUID(), filename, path: await put(`cashbooks/${f.book.id}/${randomUUID()}.pdf`, bytes), mime: "application/pdf", sha256: sha(bytes), kind: "receipt" as const });
  await posted(f.book.id, f.admin.id, `${f.year}-03-01`, { files });
  const { text } = await extractPdfText(await buildCashbookReport(f.admin, f.book.id, { year: f.year, month: null, modules: ["documents"], financeBoardId: null }));
  assert.match(text, /Lesbare Quittung/);
  assert.match(text, /Nicht eingefügt/);

  const boardId = await createBoardFromTemplate(f.admin.id, `Anträge ${randomUUID()}`, null, null, { attachmentFields: ["finance_request"], fiscalYearId: f.first });
  await db.insert(s.boardCardFields).values(["finance_request", "number"].map(fieldKey => ({ boardId, fieldKey, visible: true }))).onConflictDoNothing();
  const [status] = await db.insert(s.boardStatuses).values({ boardId, name: "Offen" }).returning();
  const [card] = await db.insert(s.cards).values({ boardId, statusId: status.id, title: "Synthetischer Antrag", applicant: "Synthetisch", token: randomUUID(), number: "A-1" }).returning();
  await db.insert(s.cardBudgetPlans).values({ cardId: card.id, allocations: [{ amount: 5000, budgetTitle: "1200", accountId: f.account.id }] });
  await db.insert(s.attachments).values({ cardId: card.id, kind: "finance_request", filename: "antrag.pdf", path: await put(`cards/${randomUUID()}.pdf`, broken), mime: "application/pdf", size: broken.length });
  const applications = await extractPdfText(await buildFinanceApplications(f.admin, f.finance.id));
  assert.match(applications.text, /Synthetischer Antrag/);
  assert.match(applications.text, /Nicht eingefügt/);
});

test("title numbers stored with surrounding spaces are offered and booked without them", async () => {
  const f = await fixture();
  await db.insert(s.financePlanItems).values({ financeBoardId: f.finance.id, kind: "expense", haushaltstitel: " 1300 ", title: "Altbestand", plannedAmount: 5000, position: 3 });
  const options = await getCashbookBudgetTitles(f.book);
  assert.deepEqual(options.map(option => option.value).sort(), ["1200", "1300"]);
  const draft = await saveCashbookDraft(f.admin, f.book.id, null, 0, { ...payment, budgetTitle: "1300" }, "speaker");
  assert.ok(draft);
});
