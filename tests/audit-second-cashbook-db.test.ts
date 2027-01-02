// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
// Befunde B1 bis B9 (Kassenbuch, Finanzen, Exporte) der zweiten Prüfung vom 29.12.2026.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { and, eq } from "drizzle-orm";
import { PDFDocument } from "pdf-lib";
import { db, pool } from "../lib/db";
import * as s from "../lib/db/schema";
import { absPath } from "../lib/attachments";
import { defaultCashbookConfig } from "../lib/cashbook-types";
import { entryWithDocuments, syncCashbookDocuments } from "../lib/cashbook/documents";
import { postCashbookIncome } from "../lib/cashbook/income";
import { correctCashbookEntry, saveCashbookConfig, saveCashbookDraft, transitionCashbook } from "../lib/cashbook/service";
import { tablesToPdf, tablesToXlsx } from "../lib/export";
import { loadFinanceData } from "../lib/finance-data";
import { addYearAccount, archiveFiscalYear, closeCashbook, closeFinanceBoard, createFiscalYear } from "../lib/fiscal-years";
import { extractPdfText } from "../lib/pdf-text";
import { ReportPdf } from "../lib/reports/pdf";
import { unzipOffice } from "../lib/zip";
import { freeFiscalYear } from "./helpers/fiscal-year";

after(() => pool.end());
const payment = { cardId: null, business: true, number: "", receiptIds: [], amount: 1000, budgetTitle: "1200", holder: "Synthetisch", iban: "DE89370400440532013000", bank: "Bank", purpose: "", place: "", date: "" };
const text = async (bytes: Uint8Array) => (await extractPdfText(Buffer.from(bytes))).pages.map((page) => page.text).join("\n").replace(/\s+/g, " ");

async function fixture() {
  assert.match(new URL(process.env.DATABASE_URL!).pathname, /^\/orlina_workflows_test_/);
  const name = randomUUID();
  const [admin, first, second] = await db.insert(s.users).values([{ username: `a-${name}`, role: "admin" as const }, { username: `f-${name}` }, { username: `s-${name}` }]).returning();
  const [account] = await db.insert(s.accounts).values({ name: `Konto ${name}` }).returning();
  const year = await freeFiscalYear(), yearId = await createFiscalYear(admin, year);
  await addYearAccount(admin, yearId, account.id);
  const [book] = await db.select().from(s.cashbooks).where(and(eq(s.cashbooks.accountId, account.id), eq(s.cashbooks.year, year)));
  const [finance] = await db.select().from(s.financeBoards).where(and(eq(s.financeBoards.accountId, account.id), eq(s.financeBoards.year, year)));
  await db.insert(s.financePlanItems).values([{ financeBoardId: finance.id, kind: "expense", haushaltstitel: "1200", title: "Material", plannedAmount: 100000, position: 0 }, { financeBoardId: finance.id, kind: "income", haushaltstitel: "100", title: "Beiträge", plannedAmount: 100000, position: 1 }]);
  await db.insert(s.cashbookAccess).values([first, second].map((user) => ({ cashbookId: book.id, userId: user.id, accessLevel: "write" as const })));
  const row = async (id: number) => (await db.select().from(s.cashbookEntries).where(eq(s.cashbookEntries.id, id)))[0];
  return { admin, first, second, account, year, yearId, book, finance, row };
}

test("B1/B4: der Beleg einer Einnahme zeigt keine Auszahlung, und eine Einnahme lässt sich auf 0 € korrigieren", async () => {
  const f = await fixture();
  const income = { amount: 5000, budgetTitle: "100", holder: "Hochschule", purpose: "Beiträge" };
  await assert.rejects(postCashbookIncome(f.first, f.book.id, { ...income, amount: 0 }, `${f.year}-03-05`, "BESTÄTIGEN"), /0,01/);
  const id = await postCashbookIncome(f.first, f.book.id, income, `${f.year}-03-05`, "BESTÄTIGEN");
  await syncCashbookDocuments(id);
  const voucher = (await entryWithDocuments(await f.row(id))).files.find((file) => file.kind === "voucher" && !file.obsolete)!;
  const bytes = await readFile(absPath(voucher.path)), content = await text(bytes);
  assert.match(content, /Erhalten von/i); assert.match(content, /Hochschule/); assert.match(content, /Einnahmetitel/i);
  if (process.env.PDF_RENDERER !== "legacy") for (const label of [/Auszahlungsbetrag/i, /IBAN/, /Zweite Unterschrift/i, /Zahlungsempfänger/i, /Sitzung/]) assert.doesNotMatch(content, label);
  assert.equal((await PDFDocument.load(bytes)).getPageCount(), 1);
  const corrected = await f.row(await correctCashbookEntry(f.first, id, (await f.row(id)).revision, { ...income, amount: 0 }, "Doppelt gebucht", "BESTÄTIGEN"));
  assert.deepEqual([corrected.data.amount, corrected.correctsId], [0, id]);
});

test("B2: Konto und Jahr eines Jahres-Kassenbuchs bleiben fest, und ein unvollständiges Jahr lässt sich nicht abschließen", async () => {
  const f = await fixture();
  const [other] = await db.insert(s.accounts).values({ name: `Anderes ${randomUUID()}` }).returning();
  const save = (year: number, accountId: number | null) => saveCashbookConfig(f.admin, f.book.id, f.book.revision, f.book.config, undefined, year, accountId);
  await assert.rejects(save(f.year + 1, f.account.id), /Haushaltsjahr/);
  await assert.rejects(save(f.year, other.id), /Haushaltsjahr/);
  await assert.rejects(save(f.year, null), /Haushaltsjahr/);
  await save(f.year, f.account.id);
  // Wie es vor dieser Regel entstehen konnte.
  await db.update(s.cashbooks).set({ accountId: other.id }).where(eq(s.cashbooks.id, f.book.id));
  await assert.rejects(closeFinanceBoard(f.admin, f.finance.id, "SPERREN"), /kein Kassenbuch/);
  await assert.rejects(archiveFiscalYear(f.admin, f.yearId, "ARCHIVIEREN"), /unvollständig.*Kassenbuch fehlt/);
  const [detached] = await db.select().from(s.cashbooks).where(eq(s.cashbooks.id, f.book.id));
  await saveCashbookConfig(f.admin, f.book.id, detached.revision, detached.config, undefined, f.year, f.account.id);
  await assert.rejects(archiveFiscalYear(f.admin, f.yearId, "ARCHIVIEREN"), /alles gesperrt/, "die Zuordnung lässt sich wiederherstellen");
});

test("B3: vorgelegte Vorgänge und Entwürfe bleiben nach dem Ausscheiden einer Person bearbeitbar", async () => {
  const f = await fixture();
  const id = await saveCashbookDraft(f.first, f.book.id, null, 0, payment, "speaker");
  await db.update(s.cashbookEntries).set({ state: "submitted", secondSignerId: f.second.id, firstSignedAt: new Date() }).where(eq(s.cashbookEntries.id, id));
  const act = async (user: s.User, action: "return" | "takeOver", comment = "Neu vorlegen") => transitionCashbook(user, id, (await f.row(id)).revision, action, { comment });
  await assert.rejects(act(f.first, "return"), /zweite Person/, "solange die zweite Person unterschreiben darf");
  await assert.rejects(act(f.admin, "return"), /zweite Person/);
  await db.update(s.users).set({ isActive: false }).where(eq(s.users.id, f.second.id));
  await assert.rejects(act(f.first, "return", " "), /Begründung/);
  await act(f.first, "return");
  assert.deepEqual([(await f.row(id)).state, (await f.row(id)).firstSignedAt], ["draft", null]);
  await assert.rejects(act(f.admin, "takeOver"), /nicht mehr buchen/, "die anlegende Person ist noch da");
  await db.delete(s.cashbookAccess).where(and(eq(s.cashbookAccess.cashbookId, f.book.id), eq(s.cashbookAccess.userId, f.first.id)));
  await act(f.admin, "takeOver");
  assert.equal((await f.row(id)).creatorId, f.admin.id);
  await saveCashbookDraft(f.admin, f.book.id, id, (await f.row(id)).revision, { ...payment, amount: 2000 }, "speaker");
  const [event] = await db.select().from(s.cashbookActivity).where(and(eq(s.cashbookActivity.entryId, id), eq(s.cashbookActivity.type, "takeOver")));
  assert.equal((event.detail.before as { creatorId: number }).creatorId, f.first.id);
});

test("G7: wer einen Entwurf übernimmt, unterschreibt in der eigenen Rolle", async () => {
  const f = await fixture();
  await saveCashbookConfig(f.admin, f.book.id, (await db.select().from(s.cashbooks).where(eq(s.cashbooks.id, f.book.id)))[0].revision, { ...f.book.config, speakerId: f.first.id, financeId: f.admin.id });
  const id = await saveCashbookDraft(f.first, f.book.id, null, 0, payment, "speaker");
  assert.equal((await f.row(id)).role, "speaker");
  await db.delete(s.cashbookAccess).where(and(eq(s.cashbookAccess.cashbookId, f.book.id), eq(s.cashbookAccess.userId, f.first.id)));
  await transitionCashbook(f.admin, id, (await f.row(id)).revision, "takeOver", {});
  assert.equal((await f.row(id)).role, "finance");
});

test("B9: der Grund einer ausstehenden Archivierung wird genannt", async () => {
  const f = await fixture();
  const [entry] = await db.insert(s.cashbookEntries).values({ cashbookId: f.book.id, creatorId: f.first.id, state: "posted", role: "speaker", authorizedAt: new Date(), bookingDate: `${f.year}-01-02`, data: payment }).returning();
  await pool.query("update cashbook_document_jobs set completed_revision=revision where entry_id=$1", [entry.id]);
  await db.insert(s.cashbookArchiveJobs).values({ entryId: entry.id, cashbookId: f.book.id, requestedBy: f.first.id });
  await assert.rejects(closeCashbook(f.admin, f.book.id, "SPERREN"), /ausgeschaltet/);
});

test("B6: mit Kassenbuch nennt die Finanzübersicht keine wirkungslose Kontenauswahl", async () => {
  const [owner] = await db.insert(s.users).values({ username: randomUUID() }).returning();
  const [a, b] = await db.insert(s.accounts).values([{ name: `A ${randomUUID()}` }, { name: `B ${randomUUID()}` }]).returning();
  const [board] = await db.insert(s.financeBoards).values({ name: randomUUID(), ownerId: owner.id }).returning();
  await db.insert(s.financeBoardAccounts).values([a, b].map((row) => ({ financeBoardId: board.id, accountId: row.id })));
  await db.insert(s.financeBoardExpenseAccounts).values({ financeBoardId: board.id, accountId: a.id });
  assert.equal((await loadFinanceData(board)).expenseAccountsOverridden, true);
  const [book] = await db.insert(s.cashbooks).values({ name: randomUUID(), year: 2031, ownerId: owner.id, config: defaultCashbookConfig }).returning();
  const [linked] = await db.update(s.financeBoards).set({ cashbookId: book.id }).where(eq(s.financeBoards.id, board.id)).returning();
  assert.equal((await loadFinanceData(linked)).expenseAccountsOverridden, false);
});

test("B5/B7/B8: Hinweise in Excel, einheitliche Datumsangaben und Dateinamen mit Semikolon", async () => {
  const table = { title: "Ausgaben", subtitle: "Stand Testkonto", notes: ["Restbetrag unterschritten"], columns: [{ header: "Titel" }, { header: "Tag", date: "date" as const }], rows: [["1200", "2026-03-05"]] };
  const sheets = unzipOffice(Buffer.from(await tablesToXlsx([table], { protect: true })));
  const read = (path: string) => sheets.find((file) => file.name === path)?.data.toString("utf8") ?? "";
  assert.match(read("xl/workbook.xml"), /name="Ausgaben".*name="Hinweise"/);
  assert.match(read("xl/worksheets/sheet2.xml"), /Stand Testkonto[^]*Restbetrag unterschritten/);
  assert.match(read("xl/worksheets/sheet2.xml"), /sheetProtection/);
  const plain = unzipOffice(Buffer.from(await tablesToXlsx([{ ...table, subtitle: undefined, notes: undefined }])));
  assert.equal(plain.some((file) => file.name === "xl/worksheets/sheet2.xml"), false);
  assert.match(await text(await tablesToPdf("Ausgaben", [table])), /05\.03\.2026/);
  const report = await ReportPdf.create("Beleg");
  await report.facts("Buchungsbeleg B-1", "Kassenbuch", [["Betrag", "1,00 €"], ["Unterlagen", "Angebot; final.pdf\nRechnung.pdf"]], 0);
  assert.match(await text(await report.finish()), /Angebot; final\.pdf/);
});
