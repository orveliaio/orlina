// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { eq } from "drizzle-orm";
import { db, pool } from "../lib/db";
import * as s from "../lib/db/schema";
import { boardAttachmentTrash, restoreBoardAttachment, stageAttachmentTrash } from "../lib/attachment-trash";
import { createBoardFromTemplate } from "../lib/boards";
import { defaultCashbookConfig } from "../lib/cashbook-types";
import { createCashbook } from "../lib/cashbook/service";
import { loadFinanceData } from "../lib/finance-data";
import { addYearAccount, closeApplicationBoard, closeCashbook, closeFinanceBoard, createFiscalYear, transferCards } from "../lib/fiscal-years";
import { moveToTrash } from "../lib/trash";
import { freeFiscalYear } from "./helpers/fiscal-year";

after(() => pool.end());

const isolated = () => assert.match(new URL(process.env.DATABASE_URL!).pathname, /^\/orlina_workflows_test_/, "isolated test database required");
const context = globalThis as unknown as { __financeTestUser?: s.User };
/** Bundles a server-action module with stubbed session and Next.js helpers. */
async function loadActions<T>(entryPoint: string, output: string): Promise<T> {
  const entry = join(output, `${randomUUID()}.cjs`);
  await build({
    entryPoints: [entryPoint], outfile: entry, platform: "node", format: "cjs", bundle: true, packages: "external",
    plugins: [{ name: "request-wrappers", setup(builder) {
      builder.onResolve({ filter: /^@\/lib\/auth$/ }, () => ({ path: "auth", namespace: "test" }));
      builder.onResolve({ filter: /^next\/(navigation|cache)$/ }, ({ path }) => ({ path, namespace: "test" }));
      builder.onLoad({ filter: /.*/, namespace: "test" }, ({ path }) => ({
        contents: path === "auth"
          ? 'export async function requireUser(){return globalThis.__financeTestUser;} export const requireAdmin = requireUser; export const requireTemplateManager = requireUser;'
          : 'export function notFound(){throw Error("not-found")} export function redirect(){throw Error("redirect")} export function revalidatePath(){}',
        loader: "js",
      }));
    } }],
  });
  const require = createRequire(import.meta.url), Module = require("node:module"), loaded = new Module(entry, module);
  loaded.filename = entry; loaded.paths = module.paths;
  loaded._compile(await readFile(entry, "utf8"), entry);
  return loaded.exports as T;
}
const form = (values: Record<string, string | number>) => { const data = new FormData(); for (const [key, value] of Object.entries(values)) data.set(key, String(value)); return data; };
const addUser = async (role: "admin" | "user" = "user") => (await db.insert(s.users).values({ username: `finance-regression-${randomUUID()}`, role }).returning())[0];
async function applicationBoard(ownerId: number, fiscalYearId: number, name: string) {
  const id = await createBoardFromTemplate(ownerId, name, null, null, { attachmentFields: ["finance_request"], fiscalYearId });
  const [open, paid, expired, rejected, withdrawn] = await db.insert(s.boardStatuses).values(["Offen", "Bezahlt", "Verfallen", "Abgelehnt", "Zurückgezogen"].map((label, position) => ({ boardId: id, name: label, position, isLockColumn: label === "Abgelehnt" }))).returning();
  await db.update(s.boards).set({ completedStatusId: paid.id, expiredStatusId: expired.id, rejectedStatusId: rejected.id, withdrawnStatusId: withdrawn.id }).where(eq(s.boards.id, id));
  return { id, open, paid, expired, rejected, withdrawn };
}

test("former overviews: final columns end the forecast, an unreadable cashbook is reported and blocks closing", async () => {
  isolated();
  const admin = await addUser("admin"), year = await freeFiscalYear();
  const [account] = await db.insert(s.accounts).values({ name: `Konto ${randomUUID()}` }).returning();
  const [finance] = await db.insert(s.financeBoards).values({ name: "Bisherige Übersicht", ownerId: admin.id }).returning();
  await db.insert(s.financePlanItems).values({ financeBoardId: finance.id, kind: "expense", haushaltstitel: "1200", title: "Material", plannedAmount: 100000 });
  const bookId = await createCashbook(admin, "Bisheriges Kassenbuch", year), yearId = await createFiscalYear(admin, year);
  await addYearAccount(admin, yearId, account.id, { cashbookId: bookId, financeBoardId: finance.id });
  const board = await applicationBoard(admin.id, yearId, "Anträge");
  await db.insert(s.financeBoardSources).values({ financeBoardId: finance.id, boardId: board.id, accountId: account.id });
  await db.insert(s.financeBoardAccounts).values({ financeBoardId: finance.id, accountId: account.id });
  const addCard = async (statusId: number, amount: number) => {
    const [card] = await db.insert(s.cards).values({ boardId: board.id, statusId: board.open.id, title: `Antrag ${amount}`, applicant: "Synthetisch", token: randomUUID(), number: `A-${amount}` }).returning();
    await db.insert(s.cardBudgetPlans).values({ cardId: card.id, allocations: [{ amount, budgetTitle: "1200", accountId: account.id }] });
    await db.update(s.cards).set({ statusId }).where(eq(s.cards.id, card.id));
  };
  const load = async () => loadFinanceData((await db.select().from(s.financeBoards).where(eq(s.financeBoards.id, finance.id)))[0]);
  await addCard(board.open.id, 11); await addCard(board.rejected.id, 5000); await addCard(board.withdrawn.id, 700); await addCard(board.expired.id, 30);

  // Verknüpfen bleibt möglich, obwohl die Übersicht jetzt dem System gehört (auch erneut).
  const output = await mkdtemp(join(tmpdir(), "orlina-finance-regressions-"));
  try {
    context.__financeTestUser = admin;
    const { linkFinanceCashbookAction } = await loadActions<typeof import("../app/finanzen/cashbook-actions")>("app/finanzen/cashbook-actions.ts", output);
    const link = async (cashbookId: number) => assert.deepEqual(await linkFinanceCashbookAction(finance.id, {}, form({ cashbookId })), { success: "Gespeichert." });
    await link(bookId);
    let data = await load();
    assert.equal(data.live.spentTotal, 11, "only the open application is forecast");
    assert.equal(data.cashbookUnreadable, false);

    await db.update(s.cards).set({ statusId: board.paid.id }).where(eq(s.cards.number, "A-11"));
    await closeApplicationBoard(admin, board.id, "SPERREN");
    await closeCashbook(admin, bookId, "SPERREN");
    const otherId = await createCashbook(admin, "Anderes Kassenbuch", year);
    await link(otherId);
    await moveToTrash(admin, "cashbook", otherId, "LÖSCHEN", { cashbookName: "Anderes Kassenbuch" });
    data = await load();
    assert.equal(data.cashbookUnreadable, true);
    await assert.rejects(closeFinanceBoard(admin, finance.id, "SPERREN"), /Kassenbuch liegt im Papierkorb/);
    await link(bookId);
    await closeFinanceBoard(admin, finance.id, "SPERREN");
  } finally { context.__financeTestUser = undefined; await rm(output, { recursive: true, force: true }); }
});

test("former overviews without a cashbook ignore rejected and withdrawn applications in the forecast", async () => {
  isolated();
  const admin = await addUser("admin"), year = await freeFiscalYear();
  const [account] = await db.insert(s.accounts).values({ name: `Konto ${randomUUID()}` }).returning();
  const board = await applicationBoard(admin.id, await createFiscalYear(admin, year), "Anträge");
  const [finance] = await db.insert(s.financeBoards).values({ name: "Ohne Kassenbuch", ownerId: admin.id }).returning();
  await db.insert(s.financePlanItems).values({ financeBoardId: finance.id, kind: "expense", haushaltstitel: "1200", title: "Material", plannedAmount: 100000 });
  await db.insert(s.financeBoardSources).values({ financeBoardId: finance.id, boardId: board.id });
  await db.insert(s.financeBoardAccounts).values({ financeBoardId: finance.id, accountId: account.id });
  for (const [index, statusId] of [board.open.id, board.rejected.id, board.withdrawn.id, board.expired.id].entries()) await db.insert(s.cards).values({ boardId: board.id, statusId, title: `Antrag ${index}`, applicant: "Synthetisch", token: randomUUID(), accountId: account.id, budgetTitle: "1200", approvedAmount: 10 ** index });
  const data = await loadFinanceData(finance);
  assert.equal(data.live.spentTotal, 1);

  // Eigentümer ohne Lesezugriff auf das verknüpfte Kassenbuch: Hinweis statt Fehlerseite.
  const owner = await addUser();
  const [book] = await db.insert(s.cashbooks).values({ name: "Fremdes Kassenbuch", year, ownerId: admin.id, config: defaultCashbookConfig }).returning();
  const [personal] = await db.insert(s.financeBoards).values({ name: "Persönlich", ownerId: owner.id, cashbookId: book.id }).returning();
  assert.equal((await loadFinanceData(personal)).cashbookUnreadable, true);
});

test("closing a board names public forms that still lead to it; transferred cards keep their recycle bin", async () => {
  isolated();
  const admin = await addUser("admin"), year = await freeFiscalYear();
  const first = await createFiscalYear(admin, year), second = await createFiscalYear(admin, year + 1);
  const from = await applicationBoard(admin.id, first, "Altes Board"), to = await applicationBoard(admin.id, second, "Neues Board");
  for (const boardId of [from.id, to.id]) await db.insert(s.boardCardFields).values({ boardId, fieldKey: "other_pdfs", visible: true }).onConflictDoUpdate({ target: [s.boardCardFields.boardId, s.boardCardFields.fieldKey], set: { visible: true } });
  const [card] = await db.insert(s.cards).values({ boardId: from.id, statusId: from.open.id, title: "Übertrag", applicant: "Synthetisch", token: randomUUID(), number: "A-1" }).returning();
  await mkdir(process.env.UPLOAD_DIR!, { recursive: true });
  const path = `${randomUUID()}.pdf`; await writeFile(join(process.env.UPLOAD_DIR!, path), "%PDF-1.4 synthetic");
  const [file] = await db.insert(s.attachments).values({ cardId: card.id, kind: "other", filename: "anlage.pdf", path, mime: "application/pdf", size: 18 }).returning();
  const entry = await db.transaction(tx => stageAttachmentTrash(tx, card.id, file.id, admin.id));
  await transferCards(admin, [card.id], to.id, to.open.id);
  assert.deepEqual((await boardAttachmentTrash(admin, from.id)).length, 0);
  assert.deepEqual((await boardAttachmentTrash(admin, to.id)).map(row => [row.filename, row.restorable]), [["anlage.pdf", true]]);
  await restoreBoardAttachment(admin, to.id, entry!, "WIEDERHERSTELLEN");
  assert.equal((await db.select().from(s.attachments).where(eq(s.attachments.id, file.id))).length, 1);

  const [location] = await db.insert(s.locations).values({ name: `Standort ${randomUUID()}`, module: "finance", enabled: true, targetBoardId: from.id, targetStatusId: from.open.id }).returning();
  const [area] = await db.insert(s.feedbackAreas).values({ name: `Bereich ${randomUUID()}`, enabled: true, targetBoardId: from.id, targetStatusId: from.open.id }).returning();
  await assert.rejects(closeApplicationBoard(admin, from.id, "SPERREN"), (error: Error) => error.message.includes(location.name) && error.message.includes(area.name));
  await db.update(s.locations).set({ enabled: false }).where(eq(s.locations.id, location.id));
  await db.update(s.feedbackAreas).set({ enabled: false }).where(eq(s.feedbackAreas.id, area.id));
  await closeApplicationBoard(admin, from.id, "SPERREN");
});

test("plan rows store only the sent fields and title numbers without surrounding spaces; sources report errors", async () => {
  isolated();
  const owner = await addUser(), output = await mkdtemp(join(tmpdir(), "orlina-finance-regressions-"));
  context.__financeTestUser = owner;
  try {
    const actions = await loadActions<typeof import("../app/finanzen/actions")>("app/finanzen/actions.ts", output);
    const templates = await loadActions<typeof import("../app/vorlagen/finanzen/actions")>("app/vorlagen/finanzen/actions.ts", output);
    const [finance] = await db.insert(s.financeBoards).values({ name: "Plan", ownerId: owner.id }).returning();
    const [item] = await db.insert(s.financePlanItems).values({ financeBoardId: finance.id, kind: "expense", haushaltstitel: "1200", title: "Von anderer Person", plannedAmount: 100 }).returning();
    const [template] = await db.insert(s.financeTemplates).values({ name: `Vorlage ${randomUUID()}` }).returning();
    const [templateItem] = await db.insert(s.financeTemplateItems).values({ templateId: template.id, kind: "expense", haushaltstitel: "1200", title: "Von anderer Person", plannedAmount: 100 }).returning();
    const planned = async () => (({ haushaltstitel, title, plannedAmount }) => ({ haushaltstitel, title, plannedAmount }))((await db.select().from(s.financePlanItems).where(eq(s.financePlanItems.id, item.id)))[0]);
    const templated = async () => (({ haushaltstitel, title, plannedAmount }) => ({ haushaltstitel, title, plannedAmount }))((await db.select().from(s.financeTemplateItems).where(eq(s.financeTemplateItems.id, templateItem.id)))[0]);
    for (const [edit, read] of [[(data: FormData) => actions.editPlanItemAction(item.id, {}, data), planned], [(data: FormData) => templates.editFinanceTemplateItemAction(templateItem.id, {}, data), templated]] as const) {
      assert.equal((await edit(form({ plannedAmount: "2,50" }))).success, "Gespeichert.");
      assert.deepEqual(await read(), { haushaltstitel: "1200", title: "Von anderer Person", plannedAmount: 250 });
      assert.equal((await edit(form({ haushaltstitel: " 1300 " }))).success, "Gespeichert.");
      assert.deepEqual(await read(), { haushaltstitel: "1300", title: "Von anderer Person", plannedAmount: 250 });
      assert.equal((await edit(form({ plannedAmount: "" }))).success, "Gespeichert.");
      assert.equal((await read()).plannedAmount, null, "an emptied amount is still a change");
      assert.ok((await edit(form({ plannedAmount: "12.5,00" }))).error);
    }

    const [book] = await db.insert(s.cashbooks).values({ name: "Kassenbuch", year: 2026, ownerId: owner.id, config: defaultCashbookConfig }).returning();
    await db.update(s.financeBoards).set({ cashbookId: book.id }).where(eq(s.financeBoards.id, finance.id));
    const [board] = await db.insert(s.boards).values({ name: "Quelle", ownerId: owner.id, isApplicationBoard: true }).returning();
    assert.match((await actions.addFinanceSourceAction(finance.id, {}, form({ boardId: board.id }))).error ?? "", /Konto auswählen/);
    assert.match((await actions.addFinanceSourceAction(finance.id, {}, form({ boardId: "" }))).error ?? "", /Board auswählen/);
    const [account] = await db.insert(s.accounts).values({ name: `Konto ${randomUUID()}` }).returning();
    assert.ok((await actions.addFinanceSourceAction(finance.id, {}, form({ boardId: board.id, accountId: account.id }))).success);
  } finally { context.__financeTestUser = undefined; await rm(output, { recursive: true, force: true }); }
});
