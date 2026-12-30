// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
// DB-Regressionstests für Runde 16 (Deadlock-Freiheit im Pre-Lock-Peek von moveToTrash).
// Nur gegen eine isolierte, migrierte Testdatenbank ausführen.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { db, pool } from "../lib/db";
import * as s from "../lib/db/schema";
import { createBoardFromTemplate } from "../lib/boards";
import { createRegister, createResolution } from "../lib/resolutions/service";
import { moveToTrash } from "../lib/trash";

after(() => pool.end());

function assertIsolatedTestDb() {
  assert.match(new URL(process.env.DATABASE_URL!).pathname, /^\/orlina_workflows_test_/);
}

test("R16-BUG-01: Parallele moveToTrash-Aufrufe auf Beschlüssen desselben Registers und Karten desselben Boards laufen deadlock-frei", async () => {
  assertIsolatedTestDb();
  const suffix = randomUUID();
  const [admin] = await db.insert(s.users).values({ username: `r16-dl-adm-${suffix}`, role: "admin" }).returning();
  const [writer] = await db.insert(s.users).values({ username: `r16-dl-wr-${suffix}`, role: "user" }).returning();

  // 1) 8 Beschlüsse im selben Unterregister gleichzeitig in den Papierkorb verschieben
  const registerId = await createRegister(admin, {
    name: `R16 Register ${suffix}`,
    description: "",
    numbering: {
      prefix: "B",
      separator: "-",
      padding: "3",
      code: "",
      next: "1",
    },
  });
  await db.insert(s.resolutionRegisterAccess).values({ registerId, userId: writer.id, accessLevel: "write" });

  const resolutionIds: number[] = [];
  for (let i = 0; i < 8; i++) {
    const created = await createResolution(writer, registerId, {
      title: `Beschluss ${i}`,
      body: `Text ${i}`,
      decidedOn: "2026-12-30",
      meeting: "",
      meetingLabel: "",
      votesYes: "",
      votesNo: "",
      votesAbstain: "",
      effectiveFrom: "",
      isPublic: false,
      internalNote: "",
    });
    resolutionIds.push(created.id);
  }

  const resTrashIds = await Promise.all(
    resolutionIds.map((id) => moveToTrash(writer, "resolution", id, "LÖSCHEN")),
  );
  assert.equal(resTrashIds.length, 8);

  // 2) 8 Karten desselben Boards gleichzeitig in den Papierkorb verschieben
  const boardId = await createBoardFromTemplate(admin.id, `R16 Board ${suffix}`, null, null);
  await db.insert(s.boardAccess).values({ boardId, userId: writer.id, accessLevel: "write" });
  const [status] = await db.insert(s.boardStatuses).values({ boardId, name: "Neu", position: 0 }).returning();
  const cardIds: number[] = [];
  for (let i = 0; i < 8; i++) {
    const [card] = await db
      .insert(s.cards)
      .values({ boardId, statusId: status.id, title: `Karte ${i}`, applicant: "Person", token: `tok-r16-${suffix}-${i}`, position: i })
      .returning();
    cardIds.push(card.id);
  }

  const cardTrashIds = await Promise.all(
    cardIds.map((id) => moveToTrash(writer, "card", id, "LÖSCHEN")),
  );
  assert.equal(cardTrashIds.length, 8);
});
