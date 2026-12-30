// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
// DB-Regressionstests für Befunde aus Security-, Technik- und UI-Audit (Runde 15, 2026-12-30).
// Nur gegen eine isolierte, migrierte Testdatenbank mit temporärem Upload-Verzeichnis ausführen.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { db, pool } from "../lib/db";
import * as s from "../lib/db/schema";
import { saveArea, saveMeeting, createTopic, removeMeetingDocument } from "../lib/meetings/service";
import { moveToTrash, purgeTrashEntry } from "../lib/trash";
import { stageAttachmentTrash } from "../lib/attachment-trash";
import { createRoadmap } from "../lib/roadmaps/service";

after(() => pool.end());

function assertIsolatedTestDb() {
  assert.match(new URL(process.env.DATABASE_URL!).pathname, /^\/orlina_workflows_test_/);
}

async function captureMessage(p: Promise<unknown>): Promise<string> {
  try { await p; assert.fail("Fehler erwartet"); }
  catch (err) { return (err as Error).message; }
}

test("R15-BUG-02: removeMeetingDocument bewahrt Zustandsfehler (abgeschlossene Sitzung) für Berechtigte und vereinheitlicht Unberechtigte", async () => {
  assertIsolatedTestDb();
  const suffix = randomUUID();
  const [owner] = await db.insert(s.users).values({ username: `r15-m-own-${suffix}`, role: "user" }).returning();
  const [outsider] = await db.insert(s.users).values({ username: `r15-m-out-${suffix}`, role: "user" }).returning();
  const areaId = await saveArea(owner, null, `R15 Bereich ${suffix}`, "");
  const meetingId = await saveMeeting(owner, null, {
    areaId,
    title: `R15 Sitzung ${suffix}`,
    startsAt: "2027-04-01T18:00",
    submissionDeadline: "",
    location: "Raum 1",
    chair: "Leitung",
    state: "planning",
  });
  const topicId = await createTopic(owner, meetingId, {
    title: "TOP 1",
    description: "",
    motion: "",
    presenter: "",
    kind: "decision",
    durationMinutes: 10,
    confidential: false,
    section: "public",
    state: "scheduled",
    outcome: "",
  });
  const [doc] = await db.insert(s.meetingDocuments).values({ topicId, filename: "Anlage.pdf", url: "https://example.org/a", uploadedBy: owner.id }).returning();
  await db.update(s.meetings).set({ state: "closed" }).where(eq(s.meetings.id, meetingId));

  // Berechtigter sieht weiterhin die Zustandsmeldung „abgeschlossen“
  await assert.rejects(removeMeetingDocument(owner, doc.id), /abgeschlossen/);

  // Unberechtigter bekommt dieselbe Meldung wie bei nicht existierender ID
  const mMissing = await captureMessage(removeMeetingDocument(outsider, 999_999_999));
  const mForeign = await captureMessage(removeMeetingDocument(outsider, doc.id));
  assert.equal(mForeign, mMissing);
});

test("R15-SEC-07: moveToTrash vereinheitlicht fehlende vs. fremde delegierte Einträge und purgeTrashEntry maskiert versteckte Dateifelder", async () => {
  assertIsolatedTestDb();
  const suffix = randomUUID();
  const [admin] = await db.insert(s.users).values({ username: `r15-tr-adm-${suffix}`, role: "admin" }).returning();
  const [outsider] = await db.insert(s.users).values({ username: `r15-tr-out-${suffix}`, role: "user" }).returning();

  const roadmapId = await createRoadmap(admin, {
    name: `R15 Plan ${suffix}`,
    description: "",
    startsOn: "2027-01-01",
    endsOn: "2027-12-31",
  });
  const mRoadmapMissing = await captureMessage(moveToTrash(outsider, "roadmap", 999_999_999, "LÖSCHEN", { entityName: "x" }));
  const mRoadmapForeign = await captureMessage(moveToTrash(outsider, "roadmap", roadmapId, "LÖSCHEN", { entityName: "x" }));
  assert.equal(mRoadmapForeign, mRoadmapMissing, "moveToTrash darf fremde Roadmaps nicht von fehlenden IDs unterscheiden");

  // Board mit ausgeblendetem student_card-Feld (Alt-Board ohne festes attachmentFields): purgeTrashEntry darf kein Hidden-Field-Orakel liefern
  const [board] = await db.insert(s.boards).values({ name: `R15 Hidden Board ${suffix}`, ownerId: admin.id, isApplicationBoard: true }).returning();
  const boardId = board.id;
  await db.insert(s.boardCardFields).values({ boardId, fieldKey: "other_pdfs", visible: true, position: 0 });
  const [status] = await db.insert(s.boardStatuses).values({ boardId, name: "Neu", position: 0 }).returning();
  const [card] = await db
    .insert(s.cards)
    .values({ boardId, statusId: status.id, title: "Karte", applicant: "Person", token: `tok-r15-${suffix}`, position: 0 })
    .returning();
  const [hiddenAtt] = await db
    .insert(s.attachments)
    .values({ cardId: card.id, kind: "student_card", filename: "Ausweis.pdf", path: `nonexistent-r15-${suffix}.pdf`, mime: "application/pdf", size: 10 })
    .returning();
  const hiddenTrashId = await db.transaction((tx) => stageAttachmentTrash(tx, card.id, hiddenAtt.id, admin.id, { audit: false }));
  assert.ok(hiddenTrashId);

  const mPurgeMissing = await captureMessage(purgeTrashEntry(admin, 999_999_999, "ENDGÜLTIG", new Date(), boardId, "attachment"));
  const mPurgeHidden = await captureMessage(purgeTrashEntry(admin, hiddenTrashId, "ENDGÜLTIG", new Date(), boardId, "attachment"));
  assert.equal(mPurgeHidden, mPurgeMissing, "Ausgeblendeter Anhang darf beim Purge keine andere Meldung liefern als fehlende ID");
});
