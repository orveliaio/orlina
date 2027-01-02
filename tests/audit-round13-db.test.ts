// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
// DB-Regressionstests für Befunde aus Security-, Technik- und UI-Audit (Runde 13, 2026-12-30).
// Nur gegen eine isolierte, migrierte Testdatenbank mit temporärem Upload-Verzeichnis ausführen.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { gzipSync } from "node:zlib";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { eq } from "drizzle-orm";
import { PDFDocument } from "pdf-lib";
import { db, pool } from "../lib/db";
import * as s from "../lib/db/schema";
import { absPath } from "../lib/attachments";
import { createBoardFromTemplate } from "../lib/boards";
import { budgetPlanWarnings } from "../lib/budget-plan-warnings";
import { uploadResultProtocol } from "../lib/meetings/result-protocol";
import { saveArea, saveMeeting } from "../lib/meetings/service";
import { buildFinanceApplications } from "../lib/reports/applications";
import { setCashbookMeeting } from "../lib/cashbook/documents";
import { defaultCashbookConfig } from "../lib/cashbook-types";
import { moveCashbookEntries } from "../lib/fiscal-years";
import { freeFiscalYear } from "./helpers/fiscal-year";

after(() => pool.end());

function assertIsolatedTestDb() {
  assert.match(new URL(process.env.DATABASE_URL!).pathname, /^\/orlina_workflows_test_/);
}

test("R13-SEC-03: uploadResultProtocol lehnt PDF-Polyglot mit ausführbarer Endung (.hta/.cmd) ab", async () => {
  assertIsolatedTestDb();
  const suffix = randomUUID();
  const [admin] = await db.insert(s.users).values({ username: `r13-proto-${suffix}`, role: "admin" }).returning();
  const areaId = await saveArea(admin, null, `R13 Proto ${suffix}`, "");
  const meetingId = await saveMeeting(admin, null, {
    areaId,
    title: `Sitzung ${suffix}`,
    startsAt: "2027-03-01T18:00",
    submissionDeadline: "",
    location: "Raum 1",
    chair: "Leitung",
    state: "planning",
  });
  const doc = await PDFDocument.create();
  doc.addPage([200, 200]);
  const pdfBytes = new Uint8Array(await doc.save());

  for (const badName of ["Protokoll.hta", "Protokoll.cmd", ".exe"]) {
    await assert.rejects(
      uploadResultProtocol(admin, meetingId, 0, new File([pdfBytes], badName, { type: "application/pdf" })),
      /Dateityp|Endung/i,
      badName,
    );
  }
});

test("R13-SEC-04: buildFinanceApplications rasterisiert kein eingeschleustes SVGZ über sharp bei student_card", async () => {
  assertIsolatedTestDb();
  const suffix = randomUUID();
  const year = await freeFiscalYear();
  const [admin] = await db.insert(s.users).values({ username: `r13-svgz-${suffix}`, role: "admin" }).returning();
  const [account] = await db.insert(s.accounts).values({ name: `R13 Konto ${suffix}` }).returning();
  const boardId = await createBoardFromTemplate(admin.id, `R13 Board ${suffix}`, null, null, {
    attachmentFields: ["student_card"],
  });
  const [status] = await db.insert(s.boardStatuses).values({ boardId, name: "Neu", position: 0 }).returning();
  const [fb] = await db
    .insert(s.financeBoards)
    .values({ name: `R13 FB ${suffix}`, ownerId: admin.id, accountId: account.id, year, legacySources: false })
    .returning();
  const [card] = await db
    .insert(s.cards)
    .values({
      boardId,
      statusId: status.id,
      title: `SVGZ Test ${suffix}`,
      applicant: "Test",
      token: randomBytes(16).toString("hex"),
      accountId: account.id,
      approvedAmount: 1000,
      budgetTitle: "1000",
    })
    .returning();
  await db.insert(s.cardBudgetPlans).values({
    cardId: card.id,
    revision: 1,
    allocations: [{ accountId: account.id, budgetTitle: "1000", amount: 1000 }],
  });

  // Gzip-komprimiertes SVGZ getarnt als PNG-Studierendenausweis
  const svgz = gzipSync(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><rect width="100" height="100" fill="red"/></svg>'));
  const relPath = `cards/${card.id}/svgz-${suffix}.png`;
  await mkdir(dirname(absPath(relPath)), { recursive: true });
  await writeFile(absPath(relPath), svgz);
  await db.insert(s.attachments).values({
    cardId: card.id,
    kind: "student_card",
    filename: "ausweis.png",
    mime: "image/png",
    size: svgz.length,
    path: relPath,
  });

  const pdfBytes = await buildFinanceApplications(admin, fb.id);
  const parsed = await PDFDocument.load(pdfBytes);
  // Falls SVGZ als Bild gerastert worden wäre, gäbe es eingebettete Image-XObjects; stattdessen erscheint eine Hinweisseite.
  const hasEmbeddedImage = parsed.context.enumerateIndirectObjects().some(([, obj]) => {
    const str = obj.toString();
    return str.includes("/Subtype /Image");
  });
  assert.equal(hasEmbeddedImage, false, "SVGZ darf nicht über sharp/librsvg in den Report gerastert werden");
});

test("R13-SEC-05: budgetPlanWarnings gibt keine Hinweise für fremde, nicht für das Board freigegebene Konten zurück", async () => {
  assertIsolatedTestDb();
  const suffix = randomUUID();
  const year = new Date().getFullYear();
  const [admin, writer] = await db
    .insert(s.users)
    .values([
      { username: `r13-bp-admin-${suffix}`, role: "admin" as const },
      { username: `r13-bp-writer-${suffix}`, role: "user" as const },
    ])
    .returning();
  const [accA, accB] = await db
    .insert(s.accounts)
    .values([{ name: `R13 Konto A ${suffix}` }, { name: `R13 Konto B ${suffix}` }])
    .returning();
  const boardId = await createBoardFromTemplate(admin.id, `R13 Antragsboard ${suffix}`, null, null, {
    attachmentFields: ["receipts"],
  });
  await db.insert(s.boardAccounts).values({ boardId, accountId: accA.id });
  await db.insert(s.boardAccess).values({ boardId, userId: writer.id, accessLevel: "write" });
  const [status] = await db.insert(s.boardStatuses).values({ boardId, name: "Offen", position: 0 }).returning();
  const [card] = await db
    .insert(s.cards)
    .values({ boardId, statusId: status.id, title: `Antrag ${suffix}`, applicant: "A", token: randomBytes(16).toString("hex") })
    .returning();

  // Fremde Finanzübersicht für Konto B (ohne Zugriff für writer) mit kleinem Ansatz
  const [fbB] = await db
    .insert(s.financeBoards)
    .values({ name: `Fremde FB B ${suffix}`, ownerId: admin.id, accountId: accB.id, year, legacySources: false })
    .returning();
  await db.insert(s.financePlanItems).values({
    financeBoardId: fbB.id,
    kind: "expense",
    haushaltstitel: "9999",
    title: "Geheimer Titel",
    plannedAmount: 1000,
    position: 0,
  });

  // Writer auf Board (beschränkt auf Konto A) darf Konto B nicht abfragen können
  const leakWarnings = await budgetPlanWarnings(writer, card.id, [
    { accountId: accB.id, budgetTitle: "9999", amount: "50,00" },
  ]);
  assert.deepEqual(leakWarnings, [], "Fremde Konten außerhalb board_accounts dürfen keine Budget-Warnungen liefern");
});

test("R13-SEC-06: setCashbookMeeting verweigert Änderung nach Übertrag eines Vorgangs in ein anderes Kassenbuch", async () => {
  assertIsolatedTestDb();
  const suffix = randomUUID();
  const year1 = await freeFiscalYear();
  const year2 = year1 + 1;
  const [admin, writerA] = await db
    .insert(s.users)
    .values([
      { username: `r13-cb-admin-${suffix}`, role: "admin" as const },
      { username: `r13-cb-writer-${suffix}`, role: "user" as const },
    ])
    .returning();
  const [account] = await db.insert(s.accounts).values({ name: `R13 CB Konto ${suffix}` }).returning();

  const [bookA, bookB] = await db
    .insert(s.cashbooks)
    .values([
      { name: `CB A ${suffix}`, ownerId: admin.id, accountId: account.id, year: year1, config: defaultCashbookConfig },
      { name: `CB B ${suffix}`, ownerId: admin.id, accountId: account.id, year: year2, config: defaultCashbookConfig },
    ])
    .returning();
  await db.insert(s.cashbookAccess).values({ cashbookId: bookA.id, userId: writerA.id, accessLevel: "write" });

  const [entry] = await db
    .insert(s.cashbookEntries)
    .values({
      cashbookId: bookA.id,
      creatorId: admin.id,
      state: "draft",
      kind: "expense",
      role: "finance",
      data: { cardId: null, business: false, receiptIds: [], place: "Köthen", date: "2026-01-01", number: "1_26", holder: "Max", iban: "DE89370400440532013000", bank: "Test", amount: 1000, budgetTitle: "1000", purpose: "Test" },
      files: [],
    })
    .returning();

  // Admin überträgt den Vorgang in bookB (auf das writerA keinen Zugriff hat)
  await moveCashbookEntries(admin, [entry.id], bookB.id);

  // writerA hat auf bookB keinen Zugriff → setCashbookMeeting muss sauber ablehnen
  await assert.rejects(setCashbookMeeting(writerA, entry.id, null, -1), /Zugriff|Kassenbuch|geändert/i);
  const acts = await db.select().from(s.cashbookActivity).where(eq(s.cashbookActivity.entryId, entry.id));
  assert.ok(
    acts.every((row) => row.type !== "meeting_link"),
    "Kein Cross-Cashbook-Activity-Eintrag darf nach Übertrag geschrieben werden",
  );
});
