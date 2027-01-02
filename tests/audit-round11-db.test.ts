// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
// DB-Regressionstests für Befunde aus Security-, Technik- und UI-Audit (Runde 11, 2026-12-30).
// Nur gegen eine isolierte, migrierte Testdatenbank mit temporärem Upload-Verzeichnis ausführen.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { db, pool } from "../lib/db";
import * as s from "../lib/db/schema";
import { convertLegacyBoard } from "../lib/board-conversion";
import { createBoardFromTemplate, createLoanBoardForInventory } from "../lib/boards";
import { lockApplicationCard } from "../lib/card-lock";
import { assignBoardToYear, createFiscalYear, transferCards } from "../lib/fiscal-years";
import { changeOwnership } from "../lib/board-ownership";
import { moveToTrash, restoreTrashEntry } from "../lib/trash";
import { createTopic, saveArea, saveMeeting, transferTopic } from "../lib/meetings/service";
import { freeFiscalYear } from "./helpers/fiscal-year";

after(() => pool.end());

function assertIsolatedTestDb() {
  assert.match(new URL(process.env.DATABASE_URL!).pathname, /^\/orlina_workflows_test_/);
}

test("R11-BUG-06: Gesperrte Alt-Archivkarte auf umgewandeltem Antragsboard wird entarchiviert und lässt sich ins Folgejahr übertragen", async () => {
  assertIsolatedTestDb();
  const suffix = randomUUID();
  const year = await freeFiscalYear();
  const [admin] = await db.insert(s.users).values({ username: `r11-bug06-${suffix}`, role: "admin" }).returning();

  // Alt-Board (attachmentFields IS NULL) mit bereits archivierter Karte anlegen und umwandeln
  const [legacy] = await db
    .insert(s.boards)
    .values({ name: `Alt-Archiv ${suffix}`, ownerId: admin.id, legacyFinanceFields: true })
    .returning();
  const [open, lockCol, paid, rejected, withdrawn, expired] = await db
    .insert(s.boardStatuses)
    .values(["Eingegangen", "Angenommen", "Bezahlt", "Abgelehnt", "Zurückgezogen", "Verfallen"].map((name, position) => ({
      boardId: legacy.id,
      name,
      position,
    })))
    .returning();
  const [cardA, cardB] = await db
    .insert(s.cards)
    .values([
      {
        boardId: legacy.id,
        statusId: lockCol.id,
        title: `Alt-Archiv A ${suffix}`,
        applicant: "Antragsteller A",
        token: randomBytes(16).toString("hex"),
        archivedAt: new Date("2025-06-01T12:00:00Z"),
        doneSince: new Date("2025-05-31T12:00:00Z"),
      },
      {
        boardId: legacy.id,
        statusId: lockCol.id,
        title: `Alt-Archiv B ${suffix}`,
        applicant: "Antragsteller B",
        token: randomBytes(16).toString("hex"),
        archivedAt: new Date("2025-06-01T12:00:00Z"),
        doneSince: new Date("2025-05-31T12:00:00Z"),
      },
    ])
    .returning();

  await convertLegacyBoard(admin, legacy.id, "UMWANDELN");
  await db.update(s.boardStatuses).set({ isLockColumn: true }).where(eq(s.boardStatuses.id, lockCol.id));
  await db
    .update(s.boards)
    .set({ completedStatusId: paid.id, rejectedStatusId: rejected.id, withdrawnStatusId: withdrawn.id, expiredStatusId: expired.id })
    .where(eq(s.boards.id, legacy.id));

  // 1) lockApplicationCard räumt Alt-Archivierung direkt beim Sperren ab
  await lockApplicationCard(admin, cardA.id, lockCol.id);
  const [afterLock] = await db.select().from(s.cards).where(eq(s.cards.id, cardA.id));
  assert.ok(afterLock.lockedAt, "Karte A muss gesperrt sein");
  assert.equal(afterLock.archivedAt, null, "Alt-Archivierung muss beim Sperren aufgehoben werden");
  assert.equal(afterLock.doneSince, null);

  // 2) Erneutes Archivieren einer gesperrten Karte bleibt durch enforce_card_freeze() blockiert
  await assert.rejects(
    db.update(s.cards).set({ archivedAt: new Date() }).where(eq(s.cards.id, cardA.id)),
    (err: unknown) => {
      const e = err as { code?: string; cause?: { code?: string } };
      return e.code === "23514" || e.cause?.code === "23514";
    },
  );

  // 3) Auch eine bereits vor Migration 0150 gesperrte + archivierte Karte (raw SQL vor Sperre) lässt sich übertragen
  await db.execute(sql`update cards set locked_at = now(), locked_by = ${admin.id} where id = ${cardB.id}`);
  const y1 = await createFiscalYear(admin, year);
  const y2 = await createFiscalYear(admin, year + 1);
  await assignBoardToYear(admin, legacy.id, y1);
  const targetBoardId = await createBoardFromTemplate(admin.id, `Ziel ${suffix}`, null, null, {
    attachmentFields: ["receipts"],
    fiscalYearId: y2,
  });
  const [targetInbox] = await db
    .insert(s.boardStatuses)
    .values({ boardId: targetBoardId, name: "Eingegangen", position: 0 })
    .returning();

  await transferCards(admin, [cardB.id], targetBoardId, targetInbox.id);
  const [moved] = await db.select().from(s.cards).where(eq(s.cards.id, cardB.id));
  assert.equal(moved.boardId, targetBoardId);
  assert.equal(moved.archivedAt, null, "Jahresübertrag muss Alt-Archivierung auch bei gesperrter Karte aufheben");
  assert.ok(moved.lockedAt, "Sperre bleibt beim Übertrag erhalten");
  assert.ok(open.id > 0);
});

test("R11-BUG-07: Inventar-Eigentümerwechsel klappt nach Deaktivieren des Leihboards und synchronisiert beim Wiederherstellen", async () => {
  assertIsolatedTestDb();
  const suffix = randomUUID();
  const [owner1, owner2] = await db
    .insert(s.users)
    .values([
      { username: `r11-inv1-${suffix}`, role: "admin" as const },
      { username: `r11-inv2-${suffix}`, role: "user" as const },
    ])
    .returning();

  const [inv] = await db
    .insert(s.inventoryBoards)
    .values({ name: `Inventar ${suffix}`, ownerId: owner1.id })
    .returning();
  const loanBoardId = await createLoanBoardForInventory(inv, `Leihboard ${suffix}`);
  await changeOwnership(owner1, "inventory", inv.id, owner2.id, "add", "ERNENNEN");

  // Leihboard in den Papierkorb verschieben (Deaktivieren des Aufgabentrackings)
  const trashId = await moveToTrash(owner1, "board", loanBoardId, "LÖSCHEN", { trackingInventoryId: inv.id });

  // Primäreigentümer des Inventars entfernen darf nicht an enforce_trash_root() des gelöschten Leihboards scheitern
  await changeOwnership(owner1, "inventory", inv.id, owner1.id, "remove", "ENTZIEHEN");
  const [invAfter] = await db.select().from(s.inventoryBoards).where(eq(s.inventoryBoards.id, inv.id));
  assert.equal(invAfter.ownerId, owner2.id);

  // Nach Wiederherstellung aus dem Papierkorb übernimmt das Leihboard den neuen Inventar-Eigentümer
  await restoreTrashEntry(owner1, trashId, "WIEDERHERSTELLEN");
  const [boardAfter] = await db.select().from(s.boards).where(eq(s.boards.id, loanBoardId));
  assert.equal(boardAfter.deletedAt, null);
  assert.equal(boardAfter.ownerId, owner2.id, "Wiederhergestelltes Leihboard muss owner_id vom Inventar synchronisieren");
});

test("R11-BUG-08: Papierkorb-Löschung des persönlichen Themenspeicher-Entwurfs blockiert nicht das Weitergeben eingereichter Sitzungs-TOPs", async () => {
  assertIsolatedTestDb();
  const suffix = randomUUID();
  const [admin] = await db.insert(s.users).values({ username: `r11-mtg-${suffix}`, role: "admin" }).returning();

  const areaId = await saveArea(admin, null, `Bereich ${suffix}`, "");
  const m1Id = await saveMeeting(admin, null, {
    areaId,
    title: `Sitzung 1 ${suffix}`,
    startsAt: "2027-02-01T18:00",
    submissionDeadline: "",
    location: "Raum 1",
    chair: "Leitung",
    state: "planning",
  });
  const m2Id = await saveMeeting(admin, null, {
    areaId,
    title: `Sitzung 2 ${suffix}`,
    startsAt: "2027-02-08T18:00",
    submissionDeadline: "",
    location: "Raum 1",
    chair: "Leitung",
    state: "planning",
  });

  // Persönlichen Entwurf anlegen, in Sitzung 1 einreichen, danach persönlichen Entwurf in den Papierkorb legen
  const personalId = await createTopic(admin, null, {
    title: `Thema ${suffix}`,
    description: "Details",
    motion: "",
    presenter: "",
    kind: "discussion",
    durationMinutes: 15,
    confidential: false,
    state: "proposed",
    outcome: "",
  });
  const submittedId = await transferTopic(admin, personalId, m1Id, true);
  await moveToTrash(admin, "topic", personalId, "LÖSCHEN");

  // Ein bereits in Sitzung 1 liegender TOP muss sich weiterhin an Sitzung 2 weitergeben lassen
  const transferredId = await transferTopic(admin, submittedId, m2Id, true);
  assert.ok(transferredId > 0);
  const [moved] = await db.select().from(s.meetingTopics).where(eq(s.meetingTopics.id, transferredId));
  assert.equal(moved.meetingId, m2Id);
  assert.equal(moved.originTopicId, personalId);
});
