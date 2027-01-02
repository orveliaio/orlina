// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
// Listen laden ihre Angaben gesammelt: gleiche Ergebnisse und Rechte wie je Eintrag,
// aber mit mehr Einträgen nicht mehr Abfragen.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { db, pool } from "../lib/db";
import * as s from "../lib/db/schema";
import { boardAttachmentTrash } from "../lib/attachment-trash";
import { resourceOwners, resourceOwnersOf } from "../lib/board-ownership";
import { getAccountBudgetCatalogs, getFinanceBudgetTitles } from "../lib/budget-title-catalog";
import { cashbookCandidates } from "../lib/cashbook/projection";
import { defaultCashbookConfig } from "../lib/cashbook-types";
import { projectFinanceTopics } from "../lib/meetings/finance-projection";
import { freeFiscalYear } from "./helpers/fiscal-year";

after(() => pool.end());

async function queries(run: () => Promise<unknown>): Promise<number> {
  const original = pool.query;
  let count = 0;
  pool.query = function (this: typeof pool, ...args: unknown[]) { count++; return (original as (...args: unknown[]) => unknown).apply(this, args); } as typeof pool.query;
  try { await run(); } finally { pool.query = original; }
  return count;
}

test("Buchungskandidaten, Finanz-TOPs, Eigentümer, Titelkataloge und Datei-Papierkorb laden gesammelt", async () => {
  assert.match(new URL(process.env.DATABASE_URL!).pathname, /^\/orlina_workflows_test_/);
  const key = randomUUID(), year = await freeFiscalYear();
  const [owner, second, stranger] = await db.insert(s.users).values(["owner", "second", "stranger"].map((name) => ({ username: `${name}-${key}` }))).returning();
  const accounts = await db.insert(s.accounts).values([0, 1].map((i) => ({ name: `Konto ${i}-${key}` }))).returning();
  const [open, hidden] = await db.insert(s.boards).values(["offen", "verdeckt"].map((name) => ({ name: `${name}-${key}`, ownerId: owner.id, isApplicationBoard: true, attachmentFields: name === "offen" ? ["finance_request", "receipts"] : ["finance_request"] }))).returning();
  await db.insert(s.boardOwners).values({ boardId: open.id, userId: second.id });
  await db.insert(s.boardCardFields).values([open, hidden].flatMap((board) => ["number", "applicant", "requested_amount", "finance_request"].map((fieldKey) => ({ boardId: board.id, fieldKey, visible: board === open || fieldKey !== "applicant" }))));
  const statuses = await db.insert(s.boardStatuses).values([open, hidden].map((board) => ({ boardId: board.id, name: "Eingang" }))).returning();
  const [book] = await db.insert(s.cashbooks).values({ name: key, ownerId: owner.id, year, config: { ...defaultCashbookConfig, sourceBoardIds: [hidden.id, open.id] } }).returning();

  const cards: s.Card[] = [];
  const addCard = async (board: s.Board, name: string) => {
    const [card] = await db.insert(s.cards).values({ boardId: board.id, statusId: statuses.find((row) => row.boardId === board.id)!.id, title: name, number: `N-${name}`, applicant: `Person ${name}`, requestedAmount: 12345, token: randomUUID() }).returning();
    await db.insert(s.cardBudgetPlans).values({ cardId: card.id, allocations: [{ amount: 5000, budgetTitle: `T-${name}`, accountId: accounts[0].id }, { amount: 7345, budgetTitle: "T-x", accountId: accounts[1].id }] });
    await db.insert(s.attachments).values((board === open ? ["receipt" as const, "general" as const] : ["general" as const]).map((uploadPurpose) => ({ uploadPurpose })).map((extra) => ({ cardId: card.id, kind: "other" as const, filename: `${name}-${extra.uploadPurpose}.pdf`, path: `cards/test/${randomUUID()}.pdf`, mime: "application/pdf", size: 1, ...extra })));
    const deletedAt = new Date();
    await db.insert(s.trashEntries).values({ kind: "attachment", entityId: card.id, label: `${name}.pdf`, deletedBy: owner.id, deletedAt, expiresAt: new Date(deletedAt.getTime() + 31 * 24 * 3600_000), cleanupPaths: [],
      context: { boardId: board.id, cardId: card.id, cardTitle: "alter Titel", cardNumber: null, attachment: { id: card.id, cardId: card.id, kind: "finance_request", folderId: null, filename: `${name}.pdf`, path: "cards/test/x.pdf", mime: "application/pdf", size: 1, uploadPurpose: null, uploadedAt: deletedAt.toISOString(), uploadedBy: null } } });
    await db.update(s.cards).set({ lockedAt: new Date(), lockedBy: owner.id }).where(eq(s.cards.id, card.id));
    cards.push(card);
    return card;
  };
  const topics = () => cards.map((card) => ({ title: "Finanzantrag", isFinanceItem: true, financeCardId: card.id as number | null, motion: "{{title}}: {{planned_budget}}" }));
  const cost = async () => [
    await queries(() => cashbookCandidates(owner, book)), await queries(() => projectFinanceTopics(owner, topics())),
    await queries(() => boardAttachmentTrash(owner, open.id)), await queries(() => resourceOwnersOf("board", [open.id, hidden.id])),
  ];
  const [a, h] = [await addCard(open, "a"), await addCard(hidden, "h")];
  const before = await cost();
  const b = await addCard(open, "b");
  await addCard(open, "c");
  assert.deepEqual(await cost(), before, "mehr Einträge bedeuten nicht mehr Abfragen");

  const candidates = await cashbookCandidates(owner, book);
  assert.deepEqual(candidates.map((row) => row.number), ["N-h", "N-a", "N-b", "N-c"], "eingestellte Board-Reihenfolge, darin nach Karte");
  assert.deepEqual(candidates.map((row) => row.receipts.map((file) => file.filename)), [[], ["a-receipt.pdf"], ["b-receipt.pdf"], ["c-receipt.pdf"]], "nur Quittungen, je Antrag die eigenen");
  assert.deepEqual(await cashbookCandidates(stranger, book), []);

  const shown = await projectFinanceTopics(owner, topics());
  assert.equal(shown[0].title, "N-a a");
  assert.deepEqual(shown[0].financeDetails, { cardId: a.id, applicant: "Person a", account: accounts.map((row) => row.name).join(", "), budgetTitle: "T-a, T-x", amount: shown[0].financeDetails!.amount });
  assert.equal(shown[1].financeDetails!.applicant, "Nicht freigegeben");
  assert.equal(shown[2].motion, "b: 50,00 € aus Titel T-b und 73,45 € aus Titel T-x");
  // Zusätzliche Eigentümerin nur am ersten Board: Der Antrag des anderen bleibt verborgen.
  const partial = await projectFinanceTopics(second, topics());
  assert.equal(partial[0].financeCardId, a.id);
  assert.equal(partial[1].financeCardId, null);
  assert.ok(!JSON.stringify(partial[1]).includes(h.title + ":") && !JSON.stringify(partial[1]).includes("N-h"));

  const trash = await boardAttachmentTrash(owner, open.id);
  assert.deepEqual(trash.map((row) => [row.filename, row.cardId, row.cardTitle, row.locked]).reverse(), [["a.pdf", a.id, "a", true], ["b.pdf", b.id, "b", true], ["c.pdf", cards[3].id, "c", true]]);

  const owners = await resourceOwnersOf("board", [open.id, hidden.id, 2_147_483_647]);
  assert.deepEqual(owners.get(open.id)!.map((row) => row.id), [owner.id, second.id]);
  assert.deepEqual(owners.get(hidden.id)!.map((row) => row.id), [owner.id]);
  assert.deepEqual(owners.get(2_147_483_647), []);
  assert.deepEqual(await resourceOwners("board", open.id), owners.get(open.id));

  const finance = await db.insert(s.financeBoards).values(accounts.map((account) => ({ name: `${account.name}-${key}`, ownerId: owner.id, legacySources: false, accountId: account.id, year }))).returning();
  await db.insert(s.financePlanItems).values(finance.map((row, i) => ({ financeBoardId: row.id, kind: "expense" as const, haushaltstitel: `H${i}`, title: `Titel ${i}`, position: 0 })));
  const catalogs = await getAccountBudgetCatalogs(year);
  for (const [i, account] of accounts.entries()) {
    assert.deepEqual(catalogs[String(account.id)], [{ value: `H${i}`, label: `H${i} — Titel ${i}` }]);
    assert.deepEqual(catalogs[String(account.id)], await getFinanceBudgetTitles(finance[i].id));
  }
});
