// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
// Regressionen aus der zweiten Prüfung vom 29.12.2026 (Durchgang 4): Zahlen, Fristen und Zeiträume.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { db, pool } from "../lib/db";
import * as s from "../lib/db/schema";
import { cameFromPublicForm } from "../lib/card-origin";
import { berlinDay } from "../lib/dates";
import { createInventoryBoard } from "../lib/inventory";
import { getActiveLoanMap } from "../lib/inventory-loans";
import { agendaMinutes } from "../lib/meetings/agenda";
import { loadTaskOverviewData } from "../lib/task-overview-data";

after(() => pool.end());
const card = (boardId: number, statusId: number, title: string, more: Partial<typeof s.cards.$inferInsert> = {}) => ({ boardId, statusId, title, applicant: "", token: randomUUID(), ...more });

test("Karten in Done- und Abschlussspalten gelten nicht mehr als überfällig", async () => {
  const [user] = await db.insert(s.users).values({ username: `zahlen-${randomUUID()}`, role: "user" }).returning();
  const [applications, tasks] = await db.insert(s.boards).values([{ name: "Anträge", ownerId: user.id, isApplicationBoard: true }, { name: "Aufgaben", ownerId: user.id }]).returning();
  await db.insert(s.boardCardFields).values([{ boardId: applications.id, fieldKey: "assignee", visible: true, position: 0 }, { boardId: tasks.id, fieldKey: "assignee", visible: true, position: 0 }]);
  const [open, paid, expired] = await db.insert(s.boardStatuses).values([{ boardId: applications.id, name: "Offen" }, { boardId: applications.id, name: "Bezahlt" }, { boardId: applications.id, name: "Verfallen" }]).returning();
  const [todo, done] = await db.insert(s.boardStatuses).values([{ boardId: tasks.id, name: "Offen" }, { boardId: tasks.id, name: "Fertig" }]).returning();
  await db.update(s.boards).set({ completedStatusId: paid.id, expiredStatusId: expired.id }).where(eq(s.boards.id, applications.id));
  await db.update(s.boards).set({ doneStatusId: done.id }).where(eq(s.boards.id, tasks.id));
  const rows = await db.insert(s.cards).values([card(applications.id, open.id, "offen"), card(applications.id, paid.id, "bezahlt"), card(applications.id, expired.id, "verfallen"), card(tasks.id, todo.id, "zu tun"), card(tasks.id, done.id, "fertig")].map(row => ({ ...row, deadline: "2026-01-01" }))).returning();
  await db.insert(s.cardAssignees).values(rows.map(row => ({ cardId: row.id, userId: user.id })));
  const data = await loadTaskOverviewData(user);
  assert.deepEqual(Object.fromEntries(data.cards.map(row => [row.title, row.closed])), { offen: false, bezahlt: true, verfallen: true, "zu tun": false, fertig: true });
});

test("Feedback, Leihanfragen und Anträge zählen als Formular-Eingang, auch ohne Standort", async () => {
  const [user] = await db.insert(s.users).values({ username: `herkunft-${randomUUID()}`, role: "user" }).returning();
  const [board] = await db.insert(s.boards).values({ name: "Eingänge", ownerId: user.id }).returning();
  const [status] = await db.insert(s.boardStatuses).values({ boardId: board.id, name: "Neu" }).returning();
  const [manual, feedback, request, internal] = await db.insert(s.cards).values(["manuell", "feedback", "anfrage", "intern verliehen"].map(title => card(board.id, status.id, title))).returning();
  await db.insert(s.feedbackSubmissions).values({ cardId: feedback.id, areaName: "Bereich", submitterName: "Anonym", feedbackText: "Text" });
  const inventoryId = await createInventoryBoard(user.id, `Inventar ${randomUUID()}`, null);
  const [item] = await db.insert(s.inventoryItems).values({ boardId: inventoryId, name: "Beamer" }).returning();
  await db.insert(s.inventoryLoans).values([{ itemId: item.id, borrower: "Extern", token: randomUUID(), cardId: request.id }, { itemId: item.id, borrower: "Intern", cardId: internal.id }]);
  const rows = await db.select({ id: s.cards.id, fromForm: cameFromPublicForm }).from(s.cards).where(eq(s.cards.boardId, board.id));
  assert.deepEqual(Object.fromEntries(rows.map(row => [row.id, row.fromForm])), { [manual.id]: false, [feedback.id]: true, [request.id]: true, [internal.id]: false });
});

test("mehrere laufende Ausleihen desselben Gegenstands nennen alle Entleihenden", async () => {
  const [user] = await db.insert(s.users).values({ username: `ausleihe-${randomUUID()}`, role: "user" }).returning();
  const inventoryId = await createInventoryBoard(user.id, `Inventar ${randomUUID()}`, null);
  const [item] = await db.insert(s.inventoryItems).values({ boardId: inventoryId, name: "Bierbank", quantity: 4 }).returning();
  const lend = async (borrower: string, quantity: number, endDate: string, createdAt: Date) => {
    const [loan] = await db.insert(s.inventoryLoans).values({ itemId: item.id, borrower, status: "active", endDate, createdAt }).returning();
    await db.insert(s.inventoryLoanItems).values({ loanId: loan.id, itemId: item.id, quantity });
  };
  await lend("Alpha", 3, "2027-01-10", new Date("2026-12-01"));
  assert.equal((await getActiveLoanMap([item.id])).get(item.id)!.borrower, "Alpha", "eine Ausleihe steht ohne Menge da");
  await lend("Beta", 1, "2027-02-10", new Date("2026-12-02"));
  const loan = (await getActiveLoanMap([item.id])).get(item.id)!;
  assert.deepEqual([loan.borrower, loan.lentQuantity, loan.endDate], ["Beta (1), Alpha (3)", 4, "2027-01-10"]);
});

test("vertagte und zurückgezogene TOPs verlängern die Sitzung nicht; Fristen gelten nach Berliner Kalender", () => {
  assert.deepEqual(["scheduled", "treated", "deferred", "withdrawn"].map(state => agendaMinutes({ state, durationMinutes: 15 })), [15, 15, 0, 0]);
  assert.equal(berlinDay("2027-01-28T23:30:00.000Z"), "2027-01-29");
  assert.equal(berlinDay("2027-01-28T22:30:00.000Z"), "2027-01-28");
});
