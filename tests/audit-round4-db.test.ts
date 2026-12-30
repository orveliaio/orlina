// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
// DB-Regressionstests für Befunde aus Security-, Technik- und UI-Audit (Runde 4, 2026-12-29).
// Nur gegen eine isolierte, migrierte Testdatenbank ausführen.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { db, pool } from "../lib/db";
import * as s from "../lib/db/schema";
import { recordDecisionHash, setApprovedAmount } from "../lib/application-portal/review";
import { verifyDocument } from "../lib/application-portal/verify";
import { isPublicCardStreamToken } from "../lib/public-status";
import { syncLoanFromCard } from "../lib/inventory-loans";
import { moveToTrash } from "../lib/trash";

after(() => pool.end());

function assertIsolatedTestDb() {
  assert.match(new URL(process.env.DATABASE_URL!).pathname, /^\/orlina_workflows_test_/);
}

test("R4-SEC-03 & R4-SEC-04 & R4-BUG-05: verifyDocument prüft jüngsten Bescheid-Hash, Stream-Token prüft Löschung, Rückzug blockiert Betragsänderung", async () => {
  assertIsolatedTestDb();
  const suffix = randomUUID();
  const token = randomBytes(16).toString("hex");
  const [admin] = await db.insert(s.users).values({ username: `r4-admin-${suffix}`, role: "admin" }).returning();
  const [lockedBoard, activeBoard] = await db.insert(s.boards).values([
    { name: `R4 Locked ${suffix}`, ownerId: admin.id, isApplicationBoard: true },
    { name: `R4 Active ${suffix}`, ownerId: admin.id, isApplicationBoard: true },
  ]).returning();
  const [lockedStatus, activeStatus] = await db.insert(s.boardStatuses).values([
    { boardId: lockedBoard.id, name: "Eingegangen", position: 0 },
    { boardId: activeBoard.id, name: "Eingegangen", position: 0 },
  ]).returning();
  const [lockedCard, activeCard] = await db.insert(s.cards).values([
    {
      boardId: lockedBoard.id,
      statusId: lockedStatus.id,
      title: `R4 Gesperrt ${suffix}`,
      applicant: "Max Muster",
      token: randomBytes(16).toString("hex"),
      applicationDecision: "approved",
    },
    {
      boardId: activeBoard.id,
      statusId: activeStatus.id,
      title: `R4 Aktiv ${suffix}`,
      applicant: "Max Muster",
      token,
      withdrawnAt: new Date(),
    },
  ]).returning();

    // R4-SEC-03: Zwei decision_hashes für denselben Bescheid-Anhang (Entwurf vs. signierter Endstand).
    const [att] = await db.insert(s.attachments).values({
      cardId: lockedCard.id,
      kind: "decision",
      filename: "bescheid.pdf",
      mime: "application/pdf",
      size: 64,
      path: `cards/${lockedCard.id}/bescheid-${suffix}.pdf`,
    }).returning();
    const unsignedBytes = Buffer.from(`%PDF-1.4 unsigned-decision-${suffix}`);
    const signedBytes = Buffer.from(`%PDF-1.4 signed-decision-${suffix}-with-sig`);
    await recordDecisionHash(lockedCard.id, att.id, unsignedBytes);
    await recordDecisionHash(lockedCard.id, att.id, signedBytes);
    await db.update(s.cards).set({ lockedAt: new Date() }).where(eq(s.cards.id, lockedCard.id));

    // Nur der jüngste Stand wird anerkannt; der frühere unsignierte Entwurf gilt nicht mehr als echter Bescheid.
    const checkOld = await verifyDocument(unsignedBytes);
    assert.equal(checkOld.status, "unknown");
    const checkOldModified = await verifyDocument(Buffer.concat([unsignedBytes, Buffer.from("\n%%extra")]));
    assert.equal(checkOldModified.status, "unknown");
    const checkLatest = await verifyDocument(signedBytes);
    assert.equal(checkLatest.status, "decision");
    const checkLatestModified = await verifyDocument(Buffer.concat([signedBytes, Buffer.from("\n%%extra")]));
    assert.equal(checkLatestModified.status, "modified");

    // R4-BUG-05: Zurückgezogener Antrag darf über setApprovedAmount nicht mehr geändert werden.
    const [version] = await db.insert(s.applicationVersions).values({
      cardId: activeCard.id,
      version: 1,
      payload: {},
      declarationText: "Erklärung",
      declarationVersion: 1,
      clientHash: "h",
      dataHash: "h",
    }).returning();
    const [item] = await db.insert(s.applicationItems).values({
      cardId: activeCard.id,
      versionId: version.id,
      position: 0,
      annex: "A",
      label: "Posten",
      requestedCents: 1000,
    }).returning();
    await assert.rejects(
      setApprovedAmount(admin, activeCard.id, item.id, 500),
      /zurückgezogen/i,
    );

    // R4-SEC-04: Public-Stream-Token wird bei gelöschter Karte oder gelöschtem Board abgewiesen.
    const tokenBoardTrash = randomBytes(16).toString("hex");
    const [boardTrash] = await db.insert(s.boards).values({
      name: `R4 BoardTrash ${suffix}`,
      ownerId: admin.id,
      isApplicationBoard: true,
    }).returning();
    const [boardTrashStatus] = await db.insert(s.boardStatuses).values({
      boardId: boardTrash.id,
      name: "Eingegangen",
      position: 0,
    }).returning();
    await db.insert(s.cards).values({
      boardId: boardTrash.id,
      statusId: boardTrashStatus.id,
      title: `R4 BoardTrash Karte ${suffix}`,
      applicant: "Max Muster",
      token: tokenBoardTrash,
    });

    assert.equal(await isPublicCardStreamToken(token), true);
    await moveToTrash(admin, "card", activeCard.id, "LÖSCHEN");
    assert.equal(await isPublicCardStreamToken(token), false);

    assert.equal(await isPublicCardStreamToken(tokenBoardTrash), true);
    await moveToTrash(admin, "board", boardTrash.id, "LÖSCHEN", { boardName: boardTrash.name });
    assert.equal(await isPublicCardStreamToken(tokenBoardTrash), false);
});

test("R4-BUG-03: syncLoanFromCard überschreibt zurückgezogene oder abgelehnte Leihvorgänge nicht als zurückgegeben oder aktiv", async () => {
  assertIsolatedTestDb();
  const suffix = randomUUID();
  const [admin] = await db.insert(s.users).values({ username: `r4-inv-${suffix}`, role: "admin" }).returning();
  const [invBoard] = await db.insert(s.inventoryBoards).values({
    name: `R4 Inv ${suffix}`,
    ownerId: admin.id,
  }).returning();
  const [trackBoard] = await db.insert(s.boards).values({
    name: `R4 Track ${suffix}`,
    ownerId: admin.id,
    inventoryBoardId: invBoard.id,
  }).returning();
  const [stActive, stReturned] = await db.insert(s.boardStatuses).values([
    { boardId: trackBoard.id, name: "Ausgeliehen", position: 0 },
    { boardId: trackBoard.id, name: "Zurückgegeben", position: 1 },
  ]).returning();
  await db.update(s.inventoryBoards).set({
    loanActiveStatusId: stActive.id,
    loanReturnedStatusId: stReturned.id,
  }).where(eq(s.inventoryBoards.id, invBoard.id));
  const [item] = await db.insert(s.inventoryItems).values({
    boardId: invBoard.id,
    name: `Beamer ${suffix}`,
  }).returning();
  const [cardWithdrawn, cardRejected] = await db.insert(s.cards).values([
    { boardId: trackBoard.id, statusId: stReturned.id, title: "Beamer W", applicant: "Alice", token: randomBytes(16).toString("hex") },
    { boardId: trackBoard.id, statusId: stActive.id, title: "Beamer R", applicant: "Bob", token: randomBytes(16).toString("hex") },
  ]).returning();
  const [loanWithdrawn, loanRejected] = await db.insert(s.inventoryLoans).values([
    {
      itemId: item.id,
      cardId: cardWithdrawn.id,
      borrower: "Alice",
      status: "withdrawn",
      token: randomBytes(16).toString("hex"),
      startDate: "2027-01-01",
      endDate: "2027-01-02",
    },
    {
      itemId: item.id,
      cardId: cardRejected.id,
      borrower: "Bob",
      status: "rejected",
      token: randomBytes(16).toString("hex"),
      startDate: "2027-01-01",
      endDate: "2027-01-02",
    },
  ]).returning();

  try {
    await syncLoanFromCard(cardWithdrawn.id, stReturned.id);
    await syncLoanFromCard(cardRejected.id, stActive.id);

    const [afterWithdrawn] = await db.select().from(s.inventoryLoans).where(eq(s.inventoryLoans.id, loanWithdrawn.id));
    const [afterRejected] = await db.select().from(s.inventoryLoans).where(eq(s.inventoryLoans.id, loanRejected.id));
    assert.equal(afterWithdrawn.status, "withdrawn");
    assert.equal(afterWithdrawn.returnedAt, null);
    assert.equal(afterRejected.status, "rejected");
  } finally {
    await db.delete(s.boards).where(eq(s.boards.id, trackBoard.id));
    await db.delete(s.inventoryBoards).where(eq(s.inventoryBoards.id, invBoard.id));
    await db.delete(s.users).where(eq(s.users.id, admin.id));
  }
});
