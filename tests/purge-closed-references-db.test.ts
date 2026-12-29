// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { access, mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { eq } from "drizzle-orm";
import { db, pool } from "../lib/db";
import * as s from "../lib/db/schema";
import { absPath } from "../lib/attachments";
import { defaultCashbookConfig } from "../lib/cashbook-types";
import { moveToTrash, purgeTrashEntry, restoreTrashEntry } from "../lib/trash";

after(() => pool.end());
const rejectsDb = (promise: Promise<unknown>, pattern: RegExp) => assert.rejects(promise, (error: Error & { cause?: Error }) => pattern.test(`${error.message} ${error.cause?.message ?? ""}`));

test("Verweise aus gesperrten Haushaltsjahren blockieren das endgültige Löschen nicht mehr, Konten bleiben geschützt", async () => {
  assert.match(new URL(process.env.DATABASE_URL!).pathname, /^\/orlina_workflows_test_/);
  const key = randomUUID();
  const [admin] = await db.insert(s.users).values({ username: `purge-${key}`, role: "admin" }).returning();
  const [board] = await db.insert(s.boards).values({ name: `Board ${key}`, ownerId: admin.id, isApplicationBoard: true }).returning();
  const [status] = await db.insert(s.boardStatuses).values({ boardId: board.id, name: "Abgeschlossen" }).returning();
  const [priority] = await db.insert(s.priorities).values({ label: "P", color: "red" }).returning();
  const [location] = await db.insert(s.locations).values({ name: `L ${key}` }).returning();
  const [account, legacyAccount] = await db.insert(s.accounts).values([{ name: `K ${key}` }, { name: `K2 ${key}` }]).returning();
  const [area] = await db.insert(s.meetingAreas).values({ name: `A ${key}`, ownerId: admin.id }).returning();
  const [meeting] = await db.insert(s.meetings).values({ areaId: area.id, ownerId: admin.id, title: "M", committee: "A", startsAt: new Date() }).returning();
  const [card] = await db.insert(s.cards).values({ boardId: board.id, statusId: status.id, title: "Karte", applicant: "", token: randomUUID(), priorityId: priority.id, locationId: location.id, accountId: account.id }).returning();
  await db.insert(s.cardMeetingLinks).values({ cardId: card.id, meetingId: meeting.id, updatedBy: admin.id });
  const [finance] = await db.insert(s.financeBoards).values({ name: `F ${key}`, ownerId: admin.id }).returning();
  await db.insert(s.financeBoardAccounts).values({ financeBoardId: finance.id, accountId: legacyAccount.id });
  await db.update(s.financeBoards).set({ closedAt: new Date() }).where(eq(s.financeBoards.id, finance.id));
  await db.update(s.boards).set({ closedAt: new Date() }).where(eq(s.boards.id, board.id));

  for (const [kind, id] of [["priority", priority.id], ["location", location.id], ["meeting", meeting.id]] as const) {
    const entry = await moveToTrash(admin, kind, id, "LÖSCHEN");
    await purgeTrashEntry(admin, entry, "ENDGÜLTIG");
  }
  const [after] = await db.select().from(s.cards).where(eq(s.cards.id, card.id));
  assert.deepEqual([after.priorityId, after.locationId, after.title, after.accountId], [null, null, "Karte", account.id]);
  // Außerhalb eines Papierkorb-Purge bleibt der gesperrte Inhalt unveränderlich.
  await rejectsDb(db.update(s.cards).set({ accountId: null }).where(eq(s.cards.id, card.id)), /gesperrt/);
  // Konten gehen in die Beträge gesperrter Übersichten ein und bleiben erhalten.
  for (const id of [account.id, legacyAccount.id]) await assert.rejects(moveToTrash(admin, "account", id, "LÖSCHEN"), /gesperrten oder archivierten Haushaltsjahr/);
});

test("ein Kassenbuch bleibt erhalten, solange eine gesperrte Finanzübersicht damit rechnet", async () => {
  const key = randomUUID();
  const [admin] = await db.insert(s.users).values({ username: `purge4-${key}`, role: "admin" }).returning();
  const [book] = await db.insert(s.cashbooks).values({ name: `Buch ${key}`, ownerId: admin.id, year: 2026, config: defaultCashbookConfig }).returning();
  const [finance] = await db.insert(s.financeBoards).values({ name: `F ${key}`, ownerId: admin.id, cashbookId: book.id }).returning();
  // Vor dem Sperren gelöscht: Auch ein bereits im Papierkorb liegendes Buch darf den Verweis nicht mehr lösen.
  const entry = await moveToTrash(admin, "cashbook", book.id, "LÖSCHEN", { cashbookName: book.name });
  await db.update(s.financeBoards).set({ closedAt: new Date() }).where(eq(s.financeBoards.id, finance.id));
  await rejectsDb(purgeTrashEntry(admin, entry, "ENDGÜLTIG"), /gesperrt/);
  await restoreTrashEntry(admin, entry, "WIEDERHERSTELLEN");
  await assert.rejects(moveToTrash(admin, "cashbook", book.id, "LÖSCHEN", { cashbookName: book.name }), /gesperrte oder archivierte Finanzübersicht/);
  assert.equal((await db.select().from(s.financeBoards).where(eq(s.financeBoards.id, finance.id)))[0].cashbookId, book.id);
});

test("ein Konto lässt sich endgültig löschen, während seine Finanzübersicht noch im Papierkorb liegt", async () => {
  const key = randomUUID();
  const [admin] = await db.insert(s.users).values({ username: `purge2-${key}`, role: "admin" }).returning();
  const [account] = await db.insert(s.accounts).values({ name: `K ${key}` }).returning();
  const [finance] = await db.insert(s.financeBoards).values({ name: `F ${key}`, ownerId: admin.id }).returning();
  await db.insert(s.financeBoardAccounts).values({ financeBoardId: finance.id, accountId: account.id });
  await moveToTrash(admin, "finance", finance.id, "LÖSCHEN", { financeName: `F ${key}` });
  await purgeTrashEntry(admin, await moveToTrash(admin, "account", account.id, "LÖSCHEN"), "ENDGÜLTIG");
  assert.equal((await db.select().from(s.accounts).where(eq(s.accounts.id, account.id))).length, 0);
});

test("die Ausweiskopie eines offenen Änderungsentwurfs verschwindet mit der endgültig gelöschten Karte", async () => {
  const key = randomUUID();
  const [owner] = await db.insert(s.users).values({ username: `purge3-${key}` }).returning();
  const [board] = await db.insert(s.boards).values({ name: `Board ${key}`, ownerId: owner.id }).returning();
  const [status] = await db.insert(s.boardStatuses).values({ boardId: board.id, name: "Offen" }).returning();
  const [card] = await db.insert(s.cards).values({ boardId: board.id, statusId: status.id, title: "Karte", applicant: "", token: randomUUID() }).returning();
  const path = `drafts/${key}/ausweis.pdf`;
  await mkdir(dirname(absPath(path)), { recursive: true });
  await writeFile(absPath(path), "synthetisch");
  await db.insert(s.applicationDrafts).values({ tokenHash: key, mode: "amendment", sourceCardId: card.id, studentCardPath: path, clientHash: "test", expiresAt: new Date(Date.now() + 86_400_000) });
  const entry = await moveToTrash(owner, "card", card.id, "LÖSCHEN");
  await access(absPath(path));
  await purgeTrashEntry(owner, entry, "ENDGÜLTIG", new Date(), board.id, "card");
  await assert.rejects(access(absPath(path)));
  assert.equal((await db.select().from(s.applicationDrafts).where(eq(s.applicationDrafts.tokenHash, key))).length, 0);
});
