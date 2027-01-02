// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
// DB-Regressionstests für Befunde aus Security-, Technik- und UI-Audit (Runde 14, 2026-12-30).
// Nur gegen eine isolierte, migrierte Testdatenbank mit temporärem Upload-Verzeichnis ausführen.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { db, pool } from "../lib/db";
import * as s from "../lib/db/schema";
import { createBoardFromTemplate } from "../lib/boards";
import { budgetPlanWarnings } from "../lib/budget-plan-warnings";
import { writeBudgetPlan } from "../lib/card-budget-plan-db";
import { saveArea } from "../lib/meetings/service";
import { saveFinanceConfiguration } from "../lib/meetings/finance";
import { moveToTrash, purgeTrashEntry } from "../lib/trash";
import { restoreBoardCard } from "../lib/card-trash";
import { restoreBoardAttachment } from "../lib/attachment-trash";
import { changeOwnership } from "../lib/board-ownership";
import { generateDecision } from "../lib/application-portal/review";
import { defaultCashbookConfig } from "../lib/cashbook-types";
import { cashbookDocumentState, syncCashbookDocuments } from "../lib/cashbook/documents";
import { systemUserId } from "../lib/system-user";
import { freeFiscalYear } from "./helpers/fiscal-year";

after(() => pool.end());

function assertIsolatedTestDb() {
  assert.match(new URL(process.env.DATABASE_URL!).pathname, /^\/orlina_workflows_test_/);
}

test("R14-SEC-02: Antragsboard eines Haushaltsjahres ohne zugeordnete Konten ist fail-closed (keine Cross-Account-Einplanung oder Warnung)", async () => {
  assertIsolatedTestDb();
  const suffix = randomUUID();
  const year = await freeFiscalYear();
  const [admin] = await db.insert(s.users).values({ username: `r14-fy-admin-${suffix}`, role: "admin" }).returning();
  const [writer] = await db.insert(s.users).values({ username: `r14-fy-writer-${suffix}`, role: "user" }).returning();
  const [foreignAccount] = await db.insert(s.accounts).values({ name: `R14 Fremdkonto ${suffix}` }).returning();
  const [fb] = await db
    .insert(s.financeBoards)
    .values({ name: `R14 FB ${suffix}`, ownerId: admin.id, accountId: foreignAccount.id, year, legacySources: false })
    .returning();
  await db.insert(s.financePlanItems).values({
    financeBoardId: fb.id,
    kind: "expense",
    haushaltstitel: "1200",
    title: "Sachmittel",
    plannedAmount: 1000,
    position: 0,
  });
  // Haushaltsjahr OHNE Einträge in fiscal_year_accounts → yearAccountIds(board) === [] (nicht null!).
  const [fy] = await db.insert(s.fiscalYears).values({ year, createdBy: admin.id }).returning();
  const boardId = await createBoardFromTemplate(admin.id, `R14 FY Board ${suffix}`, null, null, { attachmentFields: [], fiscalYearId: fy.id });
  await db.insert(s.boardAccess).values({ boardId, userId: writer.id, accessLevel: "write" });
  const [status] = await db.insert(s.boardStatuses).values({ boardId, name: "Neu", position: 0 }).returning();
  const [card] = await db
    .insert(s.cards)
    .values({ boardId, statusId: status.id, title: "Antrag", applicant: "Person", token: `tok-${suffix}`, position: 0 })
    .returning();

  const warnings = await budgetPlanWarnings(writer, card.id, [{ amount: "50,00", budgetTitle: "1200", accountId: foreignAccount.id }]);
  assert.deepEqual(warnings, [], "Fremdes Konto darf bei leerem Haushaltsjahr keine Budgetwarnung auslösen");

  await assert.rejects(
    writeBudgetPlan(writer, card.id, 0, [{ amount: "50,00", budgetTitle: "1200", accountId: foreignAccount.id }], { confirmAccountChange: true }),
    /freigegeben/,
    "Fremdes Konto muss bei leerem Haushaltsjahr abgewiesen werden",
  );
});

test("R14-SEC-05: saveFinanceConfiguration prüft Board-Verwaltungsrechte vor Platzhalter-/Feld-Sichtbarkeit", async () => {
  assertIsolatedTestDb();
  const suffix = randomUUID();
  const [ownerA] = await db.insert(s.users).values({ username: `r14-meet-a-${suffix}`, role: "user" }).returning();
  const [ownerB] = await db.insert(s.users).values({ username: `r14-meet-b-${suffix}`, role: "admin" }).returning();
  const areaId = await saveArea(ownerA, null, `R14 Bereich ${suffix}`, "");
  const foreignBoardId = await createBoardFromTemplate(ownerB.id, `R14 Fremdboard ${suffix}`, null, null, { attachmentFields: [] });
  const [status] = await db.insert(s.boardStatuses).values({ boardId: foreignBoardId, name: "Neu", position: 0 }).returning();

  // Unbekannter/ausgeblendeter Platzhalter darf bei fremdem Board NICHT zu Platzhalter-Fehler führen,
  // sondern muss zuerst am fehlenden Verwaltungsrecht scheitern.
  await assert.rejects(
    saveFinanceConfiguration(ownerA, areaId, foreignBoardId, [status.id], status.id, "Antrag {{nonexistent_field_or_hidden}}"),
    /Verwaltungsrechte/,
  );
});

test("R14-SEC-06: Board-Papierkorb verrät weder Existenz noch Typ globaler oder fremder trash_entries", async () => {
  assertIsolatedTestDb();
  const suffix = randomUUID();
  const [admin] = await db.insert(s.users).values({ username: `r14-trash-admin-${suffix}`, role: "admin" }).returning();
  const [writer] = await db.insert(s.users).values({ username: `r14-trash-writer-${suffix}`, role: "user" }).returning();
  const boardId = await createBoardFromTemplate(writer.id, `R14 Eigenes Board ${suffix}`, null, null);
  const foreignBoardId = await createBoardFromTemplate(admin.id, `R14 Fremdes Board ${suffix}`, null, null);

  // Globaler Papierkorb-Eintrag (Kassenbuch)
  const [cb] = await db
    .insert(s.cashbooks)
    .values({ name: `R14 CB ${suffix}`, ownerId: admin.id, config: defaultCashbookConfig })
    .returning();
  const globalTrashId = await moveToTrash(admin, "cashbook", cb.id, "LÖSCHEN", { cashbookName: cb.name });

  // Fremde gelöschte Karte
  const [fStatus] = await db.insert(s.boardStatuses).values({ boardId: foreignBoardId, name: "Neu", position: 0 }).returning();
  const [fCard] = await db
    .insert(s.cards)
    .values({ boardId: foreignBoardId, statusId: fStatus.id, title: "Geheim", applicant: "Person", token: `tok-f-${suffix}`, position: 0 })
    .returning();
  const foreignCardTrashId = await moveToTrash(admin, "card", fCard.id, "LÖSCHEN");

  const captureMessage = async (p: Promise<unknown>) => {
    try { await p; assert.fail("Fehler erwartet"); }
    catch (err) { return (err as Error).message; }
  };

  const missingPurgeMsg = await captureMessage(purgeTrashEntry(writer, 999_999_999, "ENDGÜLTIG", new Date(), boardId, "card"));
  const globalPurgeMsg = await captureMessage(purgeTrashEntry(writer, globalTrashId, "ENDGÜLTIG", new Date(), boardId, "card"));
  const foreignPurgeMsg = await captureMessage(purgeTrashEntry(writer, foreignCardTrashId, "ENDGÜLTIG", new Date(), boardId, "card"));
  assert.equal(globalPurgeMsg, missingPurgeMsg, "Globaler trash_entry darf keine andere Fehlermeldung liefern als fehlende ID");
  assert.equal(foreignPurgeMsg, missingPurgeMsg, "Fremder Board-Eintrag darf keine andere Fehlermeldung liefern als fehlende ID");

  const missingRestoreCard = await captureMessage(restoreBoardCard(writer, boardId, 999_999_999, "WIEDERHERSTELLEN"));
  const foreignRestoreCard = await captureMessage(restoreBoardCard(writer, boardId, foreignCardTrashId, "WIEDERHERSTELLEN"));
  assert.equal(foreignRestoreCard, missingRestoreCard);

  const missingRestoreAtt = await captureMessage(restoreBoardAttachment(writer, boardId, 999_999_999, "WIEDERHERSTELLEN"));
  const foreignRestoreAtt = await captureMessage(restoreBoardAttachment(writer, boardId, globalTrashId, "WIEDERHERSTELLEN"));
  assert.equal(foreignRestoreAtt, missingRestoreAtt);
});

test("R14-SEC-07: Einheitliche Ablehnungsmeldungen verhindern Existenz- und System-Owner-Orakel", async () => {
  assertIsolatedTestDb();
  const suffix = randomUUID();
  const [admin] = await db.insert(s.users).values({ username: `r14-sec07-admin-${suffix}`, role: "admin" }).returning();
  const [outsider] = await db.insert(s.users).values({ username: `r14-sec07-out-${suffix}`, role: "user" }).returning();
  const sysId = await systemUserId();
  const sysBoardId = await createBoardFromTemplate(admin.id, `R14 SystemBoard ${suffix}`, null, null, { attachmentFields: [] });
  await db.update(s.boards).set({ ownerId: sysId }).where(eq(s.boards.id, sysBoardId));
  const privBoardId = await createBoardFromTemplate(admin.id, `R14 PrivBoard ${suffix}`, null, null, { attachmentFields: [] });
  const [status] = await db.insert(s.boardStatuses).values({ boardId: privBoardId, name: "Neu", position: 0 }).returning();
  const [card] = await db
    .insert(s.cards)
    .values({ boardId: privBoardId, statusId: status.id, title: "Privat", applicant: "Person", token: `tok-p-${suffix}`, position: 0 })
    .returning();

  const captureMessage = async (p: Promise<unknown>) => {
    try { await p; assert.fail("Fehler erwartet"); }
    catch (err) { return (err as Error).message; }
  };

  const mMissing = await captureMessage(changeOwnership(outsider, "board", 999_999_999, outsider.id, "add", "ERNENNEN"));
  const mSystem = await captureMessage(changeOwnership(outsider, "board", sysBoardId, outsider.id, "add", "ERNENNEN"));
  const mPrivate = await captureMessage(changeOwnership(outsider, "board", privBoardId, outsider.id, "add", "ERNENNEN"));
  assert.equal(mSystem, mMissing, "Outsider darf System-Eigentum nicht von fehlender ID unterscheiden können");
  assert.equal(mPrivate, mMissing, "Outsider darf bestehendes Privatboard nicht von fehlender ID unterscheiden können");

  const dMissing = await captureMessage(generateDecision(outsider, 999_999_999, "approved", false));
  const dPrivate = await captureMessage(generateDecision(outsider, card.id, "approved", false));
  assert.equal(dPrivate, dMissing, "Outsider darf bestehende Karte bei generateDecision nicht von fehlender ID unterscheiden können");
});

test("R14-BUG-01: Parallele syncCashbookDocuments-Aufrufe warten auf Fertigstellung statt leer zurückzukehren", async () => {
  assertIsolatedTestDb();
  const suffix = randomUUID();
  const [admin] = await db.insert(s.users).values({ username: `r14-cb-${suffix}`, role: "admin" }).returning();
  const [book] = await db
    .insert(s.cashbooks)
    .values({ name: `R14 Sync Book ${suffix}`, year: 2026, ownerId: admin.id, config: defaultCashbookConfig })
    .returning();
  const [entry] = await db
    .insert(s.cashbookEntries)
    .values({
      cashbookId: book.id,
      creatorId: admin.id,
      role: "speaker",
      kind: "income",
      state: "posted",
      authorizedAt: new Date(),
      bookingNumber: `E-${suffix.slice(0, 6)}`,
      bookingDate: "2026-12-30",
      data: {
        cardId: null,
        business: false,
        receiptIds: [],
        place: "Köthen",
        date: "2026-12-30",
        number: "E-1",
        amount: 2500,
        budgetTitle: "1100",
        holder: "Förderverein",
        iban: "",
        bank: "",
        purpose: "Spende",
      },
    })
    .returning();
  await db.insert(s.cashbookDocumentJobs).values({ entryId: entry.id, revision: 1, completedRevision: 0 }).onConflictDoUpdate({
    target: s.cashbookDocumentJobs.entryId,
    set: { revision: 1, completedRevision: 0, lastError: null },
  });

  // Beide Aufrufe starten zeitgleich; der zweite darf NICHT frühzeitig vor Erstellung des Belegs zurückkehren.
  const [r1, r2] = await Promise.all([
    syncCashbookDocuments(entry.id).then(() => cashbookDocumentState(entry.id)),
    syncCashbookDocuments(entry.id).then(() => cashbookDocumentState(entry.id)),
  ]);

  assert.ok(r1.files.some((f) => f.kind === "voucher" && !f.obsolete), "Aufrufer 1 muss den erzeugten Buchungsbeleg sehen");
  assert.ok(r2.files.some((f) => f.kind === "voucher" && !f.obsolete), "Aufrufer 2 muss auf den laufenden Lauf warten und ebenfalls den Beleg sehen");
  const [job] = await db.select().from(s.cashbookDocumentJobs).where(eq(s.cashbookDocumentJobs.entryId, entry.id));
  assert.equal(job.completedRevision, job.revision);
  assert.equal(job.lastError, null);
});
