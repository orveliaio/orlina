// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { db, pool, withConnection } from "../lib/db";
import * as s from "../lib/db/schema";
import { lockApplicationCard } from "../lib/card-lock";
import { defaultCashbookConfig } from "../lib/cashbook-types";
import { transitionCashbook } from "../lib/cashbook/service";

after(() => pool.end());
const one = () => db.execute(sql`select 1`);

test("verschachtelte Abfragen warten nie auf Verbindungen, die ihre eigene Ebene hält", { timeout: 30_000 }, async () => {
  assert.match(new URL(process.env.DATABASE_URL!).pathname, /^\/orlina_workflows_test_/);
  // Mehr parallele Transaktionen als Verbindungen; alle halten ihre, bevor sie weiter fragen.
  const work = Array.from({ length: 40 }, (_, i) => db.transaction(async (tx) => {
    await tx.execute(sql`select pg_sleep(0.05)`);
    await one();
    await db.transaction(async () => { await one(); await Promise.all([one(), one()]); });
    if (i % 5 === 0) throw new Error("synthetisch");
    await withConnection(async (client) => { await client.query("select 1"); await one(); });
  }));
  const results = await Promise.allSettled(work);
  assert.equal(results.filter((result) => result.status === "rejected").length, 8);
  await one();
  assert.equal(pool.waitingCount, 0);
});

test("Kartensperren und Büro-Erledigungen laufen auch zu zwanzigst gleichzeitig durch", { timeout: 60_000 }, async () => {
  const key = randomUUID();
  const [admin] = await db.insert(s.users).values({ username: `pool-${key}`, role: "admin" }).returning();
  const [writer] = await db.insert(s.users).values({ username: `pool-w-${key}` }).returning();
  const [board] = await db.insert(s.boards).values({ name: key, ownerId: admin.id, isApplicationBoard: true }).returning();
  await db.insert(s.boardAccess).values({ boardId: board.id, userId: writer.id, accessLevel: "write" });
  const [status] = await db.insert(s.boardStatuses).values({ boardId: board.id, name: "Angenommen", isLockColumn: true }).returning();
  const cards = await db.insert(s.cards).values(Array.from({ length: 20 }, (_, i) => ({ boardId: board.id, statusId: status.id, title: `K${i}`, applicant: "", token: randomUUID() }))).returning();
  await Promise.all(cards.map((card) => lockApplicationCard(writer, card.id, status.id)));
  assert.ok((await db.select().from(s.cards).where(eq(s.cards.boardId, board.id))).every((card) => card.lockedAt));

  const [book] = await db.insert(s.cashbooks).values({ name: key, year: 2026, ownerId: admin.id, config: { ...defaultCashbookConfig, officeId: admin.id } }).returning();
  const data = { cardId: null, business: true, receiptIds: [], number: "G-1", budgetTitle: "1200", amount: 100, holder: "Synthetic", iban: "DE89370400440532013000", bank: "Bank", purpose: "", place: "", date: "" };
  const entries = await db.insert(s.cashbookEntries).values(Array.from({ length: 20 }, () => ({ cashbookId: book.id, creatorId: admin.id, state: "posted" as const, role: "speaker" as const, authorizedAt: new Date(), data }))).returning();
  await Promise.all(entries.map((entry) => transitionCashbook(admin, entry.id, entry.revision, "office", { done: true })));
  assert.ok((await db.select().from(s.cashbookEntries).where(eq(s.cashbookEntries.cashbookId, book.id))).every((entry) => entry.officeDone));
});
