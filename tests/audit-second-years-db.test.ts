// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
// Regressionen aus der zweiten Prüfung vom 29.12.2026 (Durchgang 5): abgeschlossene Haushaltsjahre und Papierkorb.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { db, pool } from "../lib/db";
import * as s from "../lib/db/schema";
import { writeBudgetPlan } from "../lib/card-budget-plan-db";
import { createCashbook } from "../lib/cashbook/service";
import { loadFinanceData } from "../lib/finance-data";
import { moveToTrash, purgeTrashEntry, restoreTrashEntry } from "../lib/trash";

after(() => pool.end());

test("eine gesperrte Finanzübersicht ändert sich durch Einplanungen und Zahlungen des Folgejahres nicht mehr", async () => {
  const suffix = randomUUID();
  const [admin] = await db.insert(s.users).values({ username: `jahre-${suffix}`, role: "admin" }).returning();
  const [account] = await db.insert(s.accounts).values({ name: `Konto ${suffix}` }).returning();
  const [closed, next] = await db.insert(s.financeBoards).values([2026, 2027].map(year => ({ name: `Übersicht ${year}`, ownerId: admin.id, legacySources: false, accountId: account.id, year }))).returning();
  await db.insert(s.financePlanItems).values([closed, next].flatMap(board => ["1200", "1300"].map((haushaltstitel, position) => ({ financeBoardId: board.id, kind: "expense" as const, haushaltstitel, title: `Titel ${haushaltstitel}`, plannedAmount: 100000, position }))));
  const [board] = await db.insert(s.boards).values({ name: "Ohne Haushaltsjahr", ownerId: admin.id, isApplicationBoard: true }).returning();
  const [open] = await db.insert(s.boardStatuses).values({ boardId: board.id, name: "Offen" }).returning();
  await db.update(s.boards).set({ defaultAccountId: account.id }).where(eq(s.boards.id, board.id));
  const card = (number: string, createdAt: string) => ({ boardId: board.id, statusId: open.id, title: number, applicant: "", token: randomUUID(), number, createdAt: new Date(createdAt) });
  // `carried` steht für einen nach 2027 übertragenen Antrag: 2026 teilbezahlt, danach weitere Zahlungen.
  const [carried, late] = await db.insert(s.cards).values([card("A-1", "2027-01-05T10:00Z"), card("A-2", "2026-11-10T10:00Z")]).returning();
  await writeBudgetPlan(admin, carried.id, 0, [{ amount: "100", budgetTitle: "1200", accountId: account.id }]);
  const books = [await createCashbook(admin, `Kasse 2026 ${suffix}`, 2026, account.id), await createCashbook(admin, `Kasse 2027 ${suffix}`, 2027, account.id)];
  const pay = (cashbookId: number, budgetTitle: string, amount: number) => db.insert(s.cashbookEntries).values({ cashbookId, creatorId: admin.id, role: "speaker", state: "posted", authorizedAt: new Date(), data: { business: false, receiptIds: [], holder: "Test", iban: "DE89370400440532013000", bank: "Bank", purpose: "", place: "", date: "", cardId: carried.id, number: "A-1", budgetTitle, amount } });
  await pay(books[0], "1200", 6000);
  const view = async (id: number) => {
    const data = await loadFinanceData((await db.select().from(s.financeBoards).where(eq(s.financeBoards.id, id)))[0]);
    return { cards: data.cardRows.map(row => [row.number, row.breakdown]), live: data.live.rows.map(row => row.spent), actual: data.actual.rows.map(row => row.spent) };
  };
  await db.update(s.financeBoards).set({ closedAt: new Date() }).where(eq(s.financeBoards.id, closed.id));
  const before = await view(closed.id);
  assert.deepEqual(before, { cards: [["A-1", [{ title: "1200", approved: 0, paid: 6000, outstanding: 0 }]]], live: [6000, 0], actual: [6000, 0] });

  await pay(books[1], "1200", 1500);
  await writeBudgetPlan(admin, carried.id, 1, [{ amount: "100", budgetTitle: "1200", accountId: account.id }, { amount: "20", budgetTitle: "1300", accountId: account.id }]);
  await assert.rejects(writeBudgetPlan(admin, late.id, 0, [{ amount: "123", budgetTitle: "1200", accountId: account.id }]), /Haushaltsjahr 2026 ist für dieses Konto abgeschlossen/);
  // Auch auf anderem Weg entstandene Einplanungen (z. B. durch eine gelöschte Sitzung) ändern keine Summe.
  await db.insert(s.cardBudgetPlans).values({ cardId: late.id, allocations: [{ amount: 12300, budgetTitle: "1200", accountId: account.id }] });
  const later = await view(closed.id);
  assert.deepEqual([later.live, later.actual, later.cards.find(row => row[0] === "A-1")], [before.live, before.actual, before.cards[0]]);
  assert.deepEqual((await view(next.id)).cards.find(row => row[0] === "A-1"), ["A-1", [{ title: "1200", approved: 10000, paid: 7500, outstanding: 2500 }, { title: "1300", approved: 2000, paid: 0, outstanding: 2000 }]], "im laufenden Jahr zählen weiterhin alle Zahlungen");
});

test("ein Board lässt sich endgültig löschen, obwohl sein Standort zuvor wiederhergestellt wurde", async () => {
  const suffix = randomUUID();
  const [admin] = await db.insert(s.users).values({ username: `routing-${suffix}`, role: "admin" }).returning();
  const [board] = await db.insert(s.boards).values({ name: `Ziel ${suffix}`, ownerId: admin.id }).returning();
  const [status] = await db.insert(s.boardStatuses).values({ boardId: board.id, name: "Neu" }).returning();
  const target = { position: 0, enabled: true, targetBoardId: board.id, targetStatusId: status.id };
  const [location] = await db.insert(s.locations).values({ name: `Ort ${suffix}`, ...target }).returning();
  const [area] = await db.insert(s.feedbackAreas).values({ name: `Umfrage ${suffix}`, ...target }).returning();
  const entry = async (kind: string, id: number) => Number((await db.execute(sql`select id from trash_entries where kind=${kind} and entity_id=${id} and state='trashed'`)).rows[0].id);
  await moveToTrash(admin, "location", location.id, "LÖSCHEN");
  await moveToTrash(admin, "feedback", area.id, "LÖSCHEN");
  await moveToTrash(admin, "board", board.id, "LÖSCHEN", { boardName: board.name });
  await restoreTrashEntry(admin, await entry("location", location.id), "WIEDERHERSTELLEN");
  await purgeTrashEntry(admin, await entry("board", board.id), "ENDGÜLTIG");
  assert.equal((await db.select().from(s.boards).where(eq(s.boards.id, board.id))).length, 0);
  const [active] = await db.select().from(s.locations).where(eq(s.locations.id, location.id));
  assert.deepEqual([active.enabled, active.targetBoardId, active.targetStatusId, active.deletedAt], [false, null, null, null]);
  await restoreTrashEntry(admin, await entry("feedback", area.id), "WIEDERHERSTELLEN");
  assert.equal((await db.select().from(s.feedbackAreas).where(eq(s.feedbackAreas.id, area.id)))[0].enabled, false);
});
