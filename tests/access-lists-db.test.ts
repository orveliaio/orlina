// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
// Die Übersichtslisten prüfen Rechte gesammelt statt je Eintrag. Sie müssen genau dasselbe
// ergeben wie die Einzelprüfung und dürfen mit mehr Einträgen nicht mehr Abfragen brauchen.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { db, pool } from "../lib/db";
import * as s from "../lib/db/schema";
import { isAccountYearArchived } from "../lib/archive-access";
import { canAccessBoard, getAccessibleBoards } from "../lib/authz";
import { accessibleCashbooks, cashbookPermission } from "../lib/cashbook/access";
import { defaultCashbookConfig } from "../lib/cashbook-types";
import { canAccessFinanceBoard, getAccessibleFinanceBoards } from "../lib/finance";
import { canAccessInventoryBoard, getAccessibleInventoryBoards } from "../lib/inventory";
import { accessibleMeetings, areaAccessLevel, openMeetings } from "../lib/meetings/access";
import { systemUserId } from "../lib/system-user";
import { moveToTrash } from "../lib/trash";
import { freeFiscalYear } from "./helpers/fiscal-year";

after(() => pool.end());

/** Zählt die Abfragen, die `run` über den gemeinsamen Pool stellt. */
async function queries(run: () => Promise<unknown>): Promise<number> {
  const original = pool.query;
  let count = 0;
  pool.query = function (this: typeof pool, ...args: unknown[]) { count++; return (original as (...args: unknown[]) => unknown).apply(this, args); } as typeof pool.query;
  try { await run(); } finally { pool.query = original; }
  return count;
}

test("Übersichtslisten entsprechen der Einzelprüfung und brauchen unabhängig von der Menge gleich viele Abfragen", async () => {
  assert.match(new URL(process.env.DATABASE_URL!).pathname, /^\/orlina_workflows_test_/);
  const key = randomUUID(), year = await freeFiscalYear();
  const [admin, owner, grantee, member, office, inactive, stranger] = await db.insert(s.users).values(
    ["admin", "owner", "grantee", "member", "office", "inactive", "stranger"].map((name) => ({ username: `${name}-${key}`, role: name === "admin" ? "admin" as const : "user" as const, isActive: name !== "inactive" }))).returning();
  const [group, trashedGroup] = await db.insert(s.groups).values([{ name: `g-${key}` }, { name: `t-${key}` }]).returning();
  await db.insert(s.userGroups).values([group, trashedGroup].flatMap((g) => [{ userId: member.id, groupId: g.id }, { userId: inactive.id, groupId: g.id }]));
  const accounts = await db.insert(s.accounts).values([0, 1, 2, 3, 4, 5].map((i) => ({ name: `${i}-${key}` }))).returning();
  const [archivedYear] = await db.insert(s.fiscalYears).values({ year }).returning();
  await db.insert(s.fiscalYearAccounts).values({ fiscalYearId: archivedYear.id, accountId: accounts[0].id });
  const systemId = await systemUserId();

  const create = async (round: number) => {
    const y = year + round, name = (i: number) => `${round}-${i}-${key}`;
    const inventories = await db.insert(s.inventoryBoards).values([0, 1, 2, 3].map((i) => ({ name: name(i), ownerId: i === 0 ? owner.id : admin.id }))).returning();
    await db.insert(s.inventoryBoardAccess).values([{ boardId: inventories[1].id, userId: grantee.id, accessLevel: "read" }, { boardId: inventories[2].id, groupId: group.id, accessLevel: "write" }, { boardId: inventories[3].id, groupId: trashedGroup.id, accessLevel: "write" }]);
    await db.insert(s.inventoryBoardOwners).values({ boardId: inventories[3].id, userId: grantee.id });
    const boards = await db.insert(s.boards).values([0, 1, 2, 3, 4, 5].map((i) => ({ name: name(i), ownerId: i === 0 ? owner.id : admin.id, inventoryBoardId: i === 5 ? inventories[1].id : null }))).returning();
    await db.insert(s.boardAccess).values([
      { boardId: boards[1].id, userId: grantee.id, accessLevel: "read" }, { boardId: boards[2].id, groupId: group.id, accessLevel: "write" }, { boardId: boards[3].id, groupId: trashedGroup.id, accessLevel: "write" },
      // Alte normale Freigabe an einem Leih-System-Board zählt nicht.
      { boardId: boards[5].id, userId: stranger.id, accessLevel: "write" },
    ]);
    await db.insert(s.boardOwners).values({ boardId: boards[4].id, userId: grantee.id });
    const finance = await db.insert(s.financeBoards).values(accounts.map((account, i) => ({ name: name(i), ownerId: i === 1 ? owner.id : i === 2 ? systemId : admin.id, legacySources: false, accountId: account.id, year: y }))).returning();
    await db.insert(s.financeBoardAccess).values(finance.map((row, i) => i % 2 ? { financeBoardId: row.id, userId: grantee.id, accessLevel: "read" as const } : { financeBoardId: row.id, groupId: i === 4 ? trashedGroup.id : group.id, accessLevel: "write" as const }));
    const books = await db.insert(s.cashbooks).values(accounts.map((account, i) => ({ name: name(i), ownerId: i === 1 ? owner.id : i === 2 ? systemId : admin.id, accountId: account.id, year: y, config: { ...defaultCashbookConfig, officeId: i === 3 || i === 5 ? office.id : null } }))).returning();
    await db.insert(s.cashbookAccess).values(books.flatMap((row, i) => i % 2 ? [{ cashbookId: row.id, userId: grantee.id, accessLevel: "read" as const }, { cashbookId: row.id, groupId: group.id, accessLevel: "write" as const }] : [{ cashbookId: row.id, groupId: i === 4 ? trashedGroup.id : group.id, accessLevel: "write" as const }]));
    const areas = await db.insert(s.meetingAreas).values([0, 1, 2, 3].map((i) => ({ name: name(i), ownerId: i === 0 ? owner.id : admin.id }))).returning();
    await db.insert(s.meetingAreaAccess).values([{ areaId: areas[1].id, userId: grantee.id, accessLevel: "read" }, { areaId: areas[2].id, groupId: group.id, accessLevel: "write" }, { areaId: areas[2].id, userId: member.id, accessLevel: "read" }, { areaId: areas[3].id, groupId: trashedGroup.id, accessLevel: "write" }]);
    await db.insert(s.meetings).values(areas.map((area) => ({ areaId: area.id, ownerId: area.ownerId, title: name(0) })));
    // Gesperrt: lesbar für bisherige Freigaben, nicht mehr für die Bürokraft.
    await db.update(s.cashbooks).set({ closedAt: new Date() }).where(eq(s.cashbooks.id, books[5].id));
  };
  await create(0);
  const people = [admin, owner, grantee, member, office, inactive, stranger];
  const lists = [getAccessibleBoards, getAccessibleFinanceBoards, getAccessibleInventoryBoards, accessibleCashbooks, openMeetings] as ((user: s.User) => Promise<{ id: number }[]>)[];
  const cost = async () => { const counts: number[] = []; for (const person of people) for (const list of lists) counts.push(await queries(() => list(person))); return counts; };
  const before = await cost();
  await create(1);
  await create(2);
  assert.deepEqual(await cost(), before, "mehr Einträge bedeuten nicht mehr Abfragen");
  assert.ok(Math.max(...before) <= 6, `höchstens sechs Abfragen je Liste, waren ${Math.max(...before)}`);
  await moveToTrash(admin, "group", trashedGroup.id, "LÖSCHEN", { entityName: trashedGroup.name });
  await db.update(s.fiscalYears).set({ archivedAt: new Date() }).where(eq(s.fiscalYears.id, archivedYear.id));

  const ids = (rows: { id: number }[]) => rows.map((row) => row.id).sort((a, b) => a - b);
  const allowed = async <T extends { id: number }>(rows: T[], check: (row: T) => Promise<unknown>) => { const result: T[] = []; for (const row of rows) if (await check(row)) result.push(row); return ids(result); };
  const own = <T extends { name: string }>(rows: T[]) => rows.filter((row) => row.name.endsWith(key));
  const boards = own(await db.select().from(s.boards)), finance = own(await db.select().from(s.financeBoards)), inventories = own(await db.select().from(s.inventoryBoards)), books = own(await db.select().from(s.cashbooks)), areas = own(await db.select().from(s.meetingAreas));
  for (const person of people) {
    assert.deepEqual(ids(own(await getAccessibleBoards(person))), await allowed(boards, (row) => canAccessBoard(person, row)), `Boards ${person.username}`);
    assert.deepEqual(ids(own(await getAccessibleFinanceBoards(person))), await allowed(finance, async (row) => !(await isAccountYearArchived(row.accountId, row.year)) && await canAccessFinanceBoard(person, row)), `Finanzen ${person.username}`);
    assert.deepEqual(ids(own(await getAccessibleInventoryBoards(person))), await allowed(inventories, (row) => canAccessInventoryBoard(person, row)), `Inventare ${person.username}`);
    const cashbooks = own(await accessibleCashbooks(person));
    assert.deepEqual(ids(cashbooks), await allowed(books, async (row) => !(await isAccountYearArchived(row.accountId, row.year)) && await cashbookPermission(person, row)), `Kassenbücher ${person.username}`);
    for (const book of cashbooks) assert.equal(book.permission, await cashbookPermission(person, books.find((row) => row.id === book.id)!));
    for (const meeting of await openMeetings(person)) {
      const area = areas.find((row) => row.id === meeting.areaId);
      if (area) assert.equal(meeting.accessLevel, await areaAccessLevel(person, area));
    }
  }
  // Stichproben, damit nicht beide Wege gemeinsam falsch liegen.
  assert.equal(own(await accessibleCashbooks(office)).length, 3);
  assert.ok(own(await accessibleCashbooks(office)).every((book) => book.permission === "office"));
  assert.equal(own(await getAccessibleBoards(stranger)).length, 0);
  assert.equal(own(await getAccessibleBoards(grantee)).length, 9, "Freigabe, zusätzliche Eigentümerschaft und geerbtes Leihboard");
  assert.deepEqual(await accessibleMeetings(inactive), []);
  assert.equal(own(await getAccessibleFinanceBoards(admin)).some((row) => row.accountId === accounts[0].id && row.year === year), false, "archiviertes Jahr fehlt");

  // Jeder Aufrufer erhält eine eigene Liste.
  const first = await getAccessibleBoards(admin); first.length = 0;
  assert.ok((await getAccessibleBoards(admin)).length > 0);
  await db.update(s.users).set({ isActive: false }).where(inArray(s.users.id, people.map((row) => row.id)));
});
