// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
// DB-Regressionstests für Befunde aus Security-, Technik- und UI-Audit (Runde 5, 2026-12-29).
// Nur gegen eine isolierte, migrierte Testdatenbank mit temporärem Upload-Verzeichnis ausführen.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { eq } from "drizzle-orm";
import { db, pool } from "../lib/db";
import * as s from "../lib/db/schema";
import { absPath } from "../lib/attachments";
import { createBoardFromTemplate } from "../lib/boards";
import { lockApplicationCard, LockGateError } from "../lib/card-lock";
import { recordDecisionHash } from "../lib/application-portal/review";
import { decisionFingerprint } from "../lib/application-portal/versions";
import { closeApplicationBoard, closeCashbook, CLOSE_WORD } from "../lib/fiscal-years";
import { moveToTrash, restoreTrashEntry } from "../lib/trash";
import { defaultCashbookConfig } from "../lib/cashbook-types";
import { freeFiscalYear } from "./helpers/fiscal-year";

after(() => pool.end());

function assertIsolatedTestDb() {
  assert.match(new URL(process.env.DATABASE_URL!).pathname, /^\/orlina_workflows_test_/);
}

test("R5-SEC-02: lockApplicationCard verweigert Sperre bei manipuliertem Bescheid und legitimiert ihn nicht", async () => {
  assertIsolatedTestDb();
  const suffix = randomUUID();
  const [admin] = await db.insert(s.users).values({ username: `r5-lock-${suffix}`, role: "admin" }).returning();
  const [template] = await db.insert(s.boardTemplates).values({ name: `R5 Lock ${suffix}` }).returning();
  await db.insert(s.boardTemplateStatuses).values([
    { templateId: template.id, name: "Eingegangen", position: 0, allowsAmendment: true },
    { templateId: template.id, name: "Angenommen", position: 1, isLockColumn: true, isReceiptTrigger: true },
    { templateId: template.id, name: "Abgelehnt", position: 2, isLockColumn: true, role: "rejected" },
    { templateId: template.id, name: "Quittungen", position: 3, role: "receipt_target" },
    { templateId: template.id, name: "Bezahlt", position: 4, role: "completed" },
    { templateId: template.id, name: "Verfallen", position: 5, role: "expired" },
    { templateId: template.id, name: "Zurückgezogen", position: 6, role: "withdrawn" },
  ]);
  const boardId = await createBoardFromTemplate(admin.id, `R5 Lock ${suffix}`, null, template.id, {
    attachmentFields: ["finance_request", "student_card", "receipts"],
  });
  const statuses = await db.select().from(s.boardStatuses).where(eq(s.boardStatuses.boardId, boardId));
  const accepted = statuses.find((st) => st.name === "Angenommen")!;

  const [card] = await db.insert(s.cards).values({
    boardId,
    statusId: accepted.id,
    title: `R5 Bescheid ${suffix}`,
    applicant: "Max Muster",
    token: randomBytes(16).toString("hex"),
    applicationDecision: "approved",
  }).returning();
  const [version] = await db.insert(s.applicationVersions).values({
    cardId: card.id,
    version: 1,
    payload: {},
    declarationText: "Erklärung",
    declarationVersion: 1,
    clientHash: "h",
    dataHash: "h",
    pdfState: "ready",
  }).returning();
  const [item] = await db.insert(s.applicationItems).values({
    cardId: card.id,
    versionId: version.id,
    position: 0,
    annex: "A",
    label: "Posten",
    requestedCents: 1000,
    approvedCents: 1000,
  }).returning();
  const fingerprint = decisionFingerprint({
    decision: "approved",
    versionId: version.id,
    items: [item],
    applicantNote: null,
    titles: new Map(),
  });
  await db.update(s.cards).set({ decisionDataHash: fingerprint }).where(eq(s.cards.id, card.id));

  const relPath = `cards/${card.id}/decision-${suffix}.pdf`;
  const origBytes = Buffer.from(`%PDF-1.4 original-decision-${suffix}`);
  await mkdir(dirname(absPath(relPath)), { recursive: true });
  await writeFile(absPath(relPath), origBytes);
  const [att] = await db.insert(s.attachments).values({
    cardId: card.id,
    kind: "decision",
    filename: "bescheid.pdf",
    mime: "application/pdf",
    size: origBytes.length,
    path: relPath,
  }).returning();
  await recordDecisionHash(card.id, att.id, origBytes);

  // Datei auf Platte manipulieren → lockApplicationCard muss mit LockGateError abbrechen und keinen neuen Hash anlegen.
  await writeFile(absPath(relPath), Buffer.from(`%PDF-1.4 tampered-decision-${suffix}`));
  await assert.rejects(
    lockApplicationCard(admin, card.id, accepted.id, { acknowledgeUnsigned: true }),
    (error: unknown) => error instanceof LockGateError && /beschädigt|verändert/i.test(error.message),
  );
  const hashes = await db.select().from(s.decisionHashes).where(eq(s.decisionHashes.attachmentId, att.id));
  assert.equal(hashes.length, 1);
  const [afterCard] = await db.select().from(s.cards).where(eq(s.cards.id, card.id));
  assert.equal(afterCard.lockedAt, null);
});

test("R5-BUG-03: closeCashbook blockiert bei offenen cashbook_supplement_archives", async () => {
  assertIsolatedTestDb();
  const suffix = randomUUID();
  const yearNum = await freeFiscalYear();
  const [admin] = await db.insert(s.users).values({ username: `r5-cb-${suffix}`, role: "admin" }).returning();
  const [account] = await db.insert(s.accounts).values({ name: `R5 Konto ${suffix}`, iban: "DE89370400440532013000" }).returning();
  const [fy] = await db.insert(s.fiscalYears).values({ year: yearNum, createdBy: admin.id }).returning();
  await db.insert(s.fiscalYearAccounts).values({ fiscalYearId: fy.id, accountId: account.id });
  const [book] = await db.insert(s.cashbooks).values({
    name: `R5 Buch ${suffix}`,
    ownerId: admin.id,
    accountId: account.id,
    year: yearNum,
    config: defaultCashbookConfig,
  }).returning();
  const [entry] = await db.insert(s.cashbookEntries).values({
    cashbookId: book.id,
    kind: "expense",
    role: "speaker",
    state: "posted",
    bookingNumber: "1",
    authorizedAt: new Date(),
    bookingDate: `${yearNum}-02-01`,
    creatorId: admin.id,
    data: {
      cardId: null,
      business: false,
      number: "1",
      receiptIds: [],
      amount: 1000,
      budgetTitle: "",
      holder: "Shop",
      iban: "DE89370400440532013000",
      bank: "Testbank",
      purpose: "Test",
      place: "Berlin",
      date: `${yearNum}-02-01`,
    },
  }).returning();
  await db.insert(s.cashbookArchiveJobs).values({
    entryId: entry.id,
    cashbookId: book.id,
    requestedBy: admin.id,
    archivedAt: new Date(),
    archivePath: "/archive/1",
  });
  await db.insert(s.cashbookSupplementArchives).values({
    entryId: entry.id,
    fileId: "supp-1",
    archivedAt: null,
  });

  await assert.rejects(
    closeCashbook(admin, book.id, CLOSE_WORD),
    /Nextcloud-Archivierungen/i,
  );
});

test("R5-BUG-04: restoreTrashEntry deaktiviert Standort, dessen Ziel-Board zwischenzeitlich gesperrt wurde", async () => {
  assertIsolatedTestDb();
  const suffix = randomUUID();
  const yearNum = await freeFiscalYear();
  const [admin] = await db.insert(s.users).values({ username: `r5-tr-${suffix}`, role: "admin" }).returning();
  const [fy] = await db.insert(s.fiscalYears).values({ year: yearNum, createdBy: admin.id }).returning();
  const [template] = await db.insert(s.boardTemplates).values({ name: `R5 Trash ${suffix}` }).returning();
  await db.insert(s.boardTemplateStatuses).values([
    { templateId: template.id, name: "Eingegangen", position: 0, allowsAmendment: true },
    { templateId: template.id, name: "Angenommen", position: 1, isLockColumn: true, isReceiptTrigger: true },
    { templateId: template.id, name: "Abgelehnt", position: 2, isLockColumn: true, role: "rejected" },
    { templateId: template.id, name: "Quittungen", position: 3, role: "receipt_target" },
    { templateId: template.id, name: "Bezahlt", position: 4, role: "completed" },
    { templateId: template.id, name: "Verfallen", position: 5, role: "expired" },
    { templateId: template.id, name: "Zurückgezogen", position: 6, role: "withdrawn" },
  ]);
  const boardId = await createBoardFromTemplate(admin.id, `R5 Closed ${suffix}`, null, template.id, {
    attachmentFields: ["finance_request", "student_card", "receipts"],
  });
  await db.update(s.boards).set({ fiscalYearId: fy.id }).where(eq(s.boards.id, boardId));
  const statuses = await db.select().from(s.boardStatuses).where(eq(s.boardStatuses.boardId, boardId));
  const inbox = statuses.find((st) => st.name === "Eingegangen")!;

  const [location] = await db.insert(s.locations).values({
    name: `R5 Standort ${suffix}`,
    module: "finance",
    enabled: true,
    targetBoardId: boardId,
    targetStatusId: inbox.id,
  }).returning();

  const trashId = await moveToTrash(admin, "location", location.id, "LÖSCHEN");
  await closeApplicationBoard(admin, boardId, CLOSE_WORD);
  await restoreTrashEntry(admin, trashId, "WIEDERHERSTELLEN");

  const [restored] = await db.select().from(s.locations).where(eq(s.locations.id, location.id));
  assert.equal(restored.deletedAt, null);
  assert.equal(restored.enabled, false);
});
