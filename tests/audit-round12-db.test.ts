// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
// DB-Regressionstests für Befunde aus Security-, Technik- und UI-Audit (Runde 12, 2026-12-30).
// Nur gegen eine isolierte, migrierte Testdatenbank ausführen.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { eq, sql } from "drizzle-orm";
import { db, pool } from "../lib/db";
import * as s from "../lib/db/schema";
import { convertLegacyBoard } from "../lib/board-conversion";
import { assignBoardToYear, closeApplicationBoard, createFiscalYear } from "../lib/fiscal-years";
import { moveToTrash } from "../lib/trash";
import { freeFiscalYear } from "./helpers/fiscal-year";

after(() => pool.end());

function assertIsolatedTestDb() {
  assert.match(new URL(process.env.DATABASE_URL!).pathname, /^\/orlina_workflows_test_/);
}

test("R12-BUG-01: Backfill in Migration 0150 scheitert weder an Boards im Papierkorb (trash_parent) noch an gesperrten Boards (closed_parent)", async () => {
  assertIsolatedTestDb();
  const suffix = randomUUID();
  const year = await freeFiscalYear();
  const [admin] = await db.insert(s.users).values({ username: `r12-0150-${suffix}`, role: "admin" }).returning();

  const makeLegacyWithLockedArchivedCard = async (label: string) => {
    const [board] = await db
      .insert(s.boards)
      .values({ name: `${label} ${suffix}`, ownerId: admin.id, legacyFinanceFields: true })
      .returning();
    const [open, paid, rejected, withdrawn, expired] = await db
      .insert(s.boardStatuses)
      .values(["Eingegangen", "Bezahlt", "Abgelehnt", "Zurückgezogen", "Verfallen"].map((name, position) => ({
        boardId: board.id,
        name,
        position,
      })))
      .returning();
    const [card] = await db
      .insert(s.cards)
      .values({
        boardId: board.id,
        statusId: paid.id,
        title: `Karte ${label} ${suffix}`,
        applicant: "Antragsteller",
        token: randomBytes(16).toString("hex"),
        archivedAt: new Date("2025-05-01T10:00:00Z"),
        doneSince: new Date("2025-04-30T10:00:00Z"),
      })
      .returning();
    await convertLegacyBoard(admin, board.id, "UMWANDELN");
    await db.update(s.boardStatuses).set({ isLockColumn: true }).where(eq(s.boardStatuses.id, rejected.id));
    await db.update(s.boardStatuses).set({ isReceiptTrigger: true }).where(eq(s.boardStatuses.id, open.id));
    await db
      .update(s.boards)
      .set({
        completedStatusId: paid.id,
        rejectedStatusId: rejected.id,
        withdrawnStatusId: withdrawn.id,
        expiredStatusId: expired.id,
        receiptToStatusId: paid.id,
      })
      .where(eq(s.boards.id, board.id));
    // Altbestand vor Migration 0150 nachbilden (gesperrt + archiviert)
    await db.execute(sql`update cards set locked_at = now(), locked_by = ${admin.id} where id = ${card.id}`);
    return { board, card };
  };

  // 1) Board im Papierkorb
  const trashed = await makeLegacyWithLockedArchivedCard("Papierkorb");
  await moveToTrash(admin, "board", trashed.board.id, "LÖSCHEN", { boardName: trashed.board.name });

  // 2) Gesperrtes Haushaltsjahr-Board
  const closed = await makeLegacyWithLockedArchivedCard("Gesperrt");
  const fy = await createFiscalYear(admin, year);
  await assignBoardToYear(admin, closed.board.id, fy);
  await closeApplicationBoard(admin, closed.board.id, "SPERREN");

  // 3) Offenes Board
  const openBoard = await makeLegacyWithLockedArchivedCard("Offen");

  // Exakte Statements aus drizzle/0150_unarchive_locked_cards.sql ausführen
  const migrationSql = await readFile("drizzle/0150_unarchive_locked_cards.sql", "utf8");
  const statements = migrationSql.split("--> statement-breakpoint").map((part) => part.trim()).filter(Boolean);
  for (const stmt of statements) {
    await pool.query(stmt);
  }

  const [afterOpen] = await db.select().from(s.cards).where(eq(s.cards.id, openBoard.card.id));
  const [afterTrashed] = await db.select().from(s.cards).where(eq(s.cards.id, trashed.card.id));
  const [afterClosed] = await db.select().from(s.cards).where(eq(s.cards.id, closed.card.id));

  assert.equal(afterOpen.archivedAt, null, "Offenes Board wird entarchiviert");
  assert.ok(afterTrashed.archivedAt != null, "Board im Papierkorb bleibt unberührt (kein trash_parent-Fehler)");
  assert.ok(afterClosed.archivedAt != null, "Gesperrtes Board bleibt unberührt (kein closed_parent-Fehler)");
});
