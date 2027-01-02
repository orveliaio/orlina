// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
// DB-Regressionstests für Audit-Runde 17.
// Nur gegen eine isolierte, migrierte Testdatenbank ausführen.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import forge from "node-forge";
import { and, eq, isNull } from "drizzle-orm";
import { db, pool } from "../lib/db";
import * as s from "../lib/db/schema";
import { createBoardFromTemplate, createLoanBoardForInventory } from "../lib/boards";
import { boardRole } from "../lib/api";
import { createCardViaApi, updateCardViaApi } from "../lib/api-cards";
import { getOfficeMoveRules } from "../lib/authz";
import { BudgetValidationError, writeBudgetPositions } from "../lib/card-budget-db";
import { createDraft, createDraftFromCard, saveDraft } from "../lib/application-portal/drafts";
import { emptyDraft } from "../lib/application-portal/model";
import { submitDraft } from "../lib/application-portal/submission";
import { verifyDocument } from "../lib/application-portal/verify";
import { submitPublicWorkflow } from "../lib/public-workflow";
import { activeSealCertificate, uploadSealCertificate } from "../lib/seal";
import { assignBoardToYear, createFiscalYear } from "../lib/fiscal-years";
import { moveToTrash, restoreTrashEntry } from "../lib/trash";
import { restoreBoardCard } from "../lib/card-trash";
import { defaultCashbookConfig } from "../lib/cashbook-types";
import { transitionCashbook } from "../lib/cashbook/service";
import { saveCashbookArchive } from "../lib/cashbook/archive";
import { addWorkingLink, removeWorkingFile } from "../lib/cashbook/working-files";
import { cashbookInvoiceDuplicates } from "../lib/e-invoice/duplicates";
import { addLoanItem, approveLoan, createLoan, getAddableGroupUnits, getLoanItems, removeLoanItem } from "../lib/inventory-loans";
import { addSignedLoanContract } from "../lib/inventory-attachments";
import { linkCardMeeting } from "../lib/meetings/card-links";
import { bindMeetingBoard, saveArea } from "../lib/meetings/service";
import { addRegisterAccess, createResolution } from "../lib/resolutions/service";
import { actAs, loadServerActions } from "./helpers/server-actions";
import { freeFiscalYear } from "./helpers/fiscal-year";

after(() => pool.end());

function assertIsolatedTestDb() {
  assert.match(new URL(process.env.DATABASE_URL!).pathname, /^\/orlina_workflows_test_/);
}

function makePdfFile(name: string, body = "test"): File {
  const bytes = Buffer.from(`%PDF-1.4\n% ${body}\n%%EOF\n`);
  return new File([bytes], name, { type: "application/pdf" });
}

function makeP12(notBefore: Date, notAfter: Date, cn = "Seal Test"): Buffer {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  const key = forge.pki.privateKeyFromPem(privateKey);
  const cert = forge.pki.createCertificate();
  cert.publicKey = forge.pki.publicKeyFromPem(publicKey);
  cert.serialNumber = `01${randomBytes(8).toString("hex")}`;
  cert.validity.notBefore = notBefore;
  cert.validity.notAfter = notAfter;
  const attrs = [{ name: "commonName", value: cn }];
  cert.setSubject(attrs);
  cert.setIssuer(attrs);
  cert.sign(key, forge.md.sha256.create());
  const p12Asn1 = forge.pkcs12.toPkcs12Asn1(key, [cert], "pw", { algorithm: "3des" });
  return Buffer.from(forge.asn1.toDer(p12Asn1).getBytes(), "binary");
}

test("R17-A4/C8: boardRole ignoriert stale boardOwners auf Leihboards und getOfficeMoveRules prüft closedAt", async () => {
  assertIsolatedTestDb();
  const suffix = randomUUID();
  const [owner, staleUser, officeUser] = await db
    .insert(s.users)
    .values([
      { username: `r17-own-${suffix}`, role: "user" as const },
      { username: `r17-stale-${suffix}`, role: "user" as const },
      { username: `r17-off-${suffix}`, role: "user" as const },
    ])
    .returning();

  const [inv] = await db
    .insert(s.inventoryBoards)
    .values({ name: `Inv ${suffix}`, ownerId: owner.id })
    .returning();
  const loanBoardId = await createLoanBoardForInventory(inv, `Leih ${suffix}`);
  const [loanBoard] = await db.select().from(s.boards).where(eq(s.boards.id, loanBoardId));
  // Veralteter/fremder boardOwners-Eintrag darf keine Eigentümerrolle am Leihboard geben
  await db.insert(s.boardOwners).values({ boardId: loanBoard.id, userId: staleUser.id });
  assert.equal(await boardRole(staleUser, loanBoard), "member");
  assert.equal(await boardRole(owner, loanBoard), "owner");

  // getOfficeMoveRules gibt null bei geschlossenem Board zurück
  const boardId = await createBoardFromTemplate(owner.id, `Closed Office ${suffix}`, null, null);
  const [st1, st2] = await db
    .insert(s.boardStatuses)
    .values([
      { boardId, name: "A", position: 0 },
      { boardId, name: "B", position: 1 },
    ])
    .returning();
  await db.insert(s.boardAccess).values({ boardId, userId: officeUser.id, accessLevel: "read" });
  await db.insert(s.boardOfficeRoles).values({ boardId, userId: officeUser.id, enabled: true });
  await db.insert(s.boardOfficeStatuses).values([
    { boardId, statusId: st1.id, direction: "source" },
    { boardId, statusId: st2.id, direction: "target" },
  ]);
  const [openBoard] = await db.select().from(s.boards).where(eq(s.boards.id, boardId));
  assert.ok(await getOfficeMoveRules(officeUser, openBoard));
  assert.equal(await getOfficeMoveRules(officeUser, { ...openBoard, closedAt: new Date() }), null);
});

test("R17-A6/C1/C5/C7: API-Reihenfolge 403 vor 409, atomare Kartenanlage, kein Hidden-Field-Orakel und globale Positions-UUIDs", async () => {
  assertIsolatedTestDb();
  const suffix = randomUUID();
  const [admin, reader] = await db
    .insert(s.users)
    .values([
      { username: `r17-api-adm-${suffix}`, role: "admin" as const },
      { username: `r17-api-rd-${suffix}`, role: "user" as const },
    ])
    .returning();
  const [acc] = await db.insert(s.accounts).values({ name: `Konto ${suffix}` }).returning();
  const boardId = await createBoardFromTemplate(admin.id, `API Board ${suffix}`, null, null);
  await db.insert(s.boardAccess).values({ boardId, userId: reader.id, accessLevel: "read" });
  await db
    .insert(s.boardNumbering)
    .values({ boardId, enabled: true, prefix: "ANT", separator: "-", padding: 3, next: 1 })
    .onConflictDoUpdate({ target: s.boardNumbering.boardId, set: { enabled: true, prefix: "ANT", separator: "-", padding: 3, next: 1 } });
  const [st] = await db.insert(s.boardStatuses).values({ boardId, name: "Neu", position: 0 }).returning();
  const [board] = await db.select().from(s.boards).where(eq(s.boards.id, boardId));

  // C5: createCardViaApi vergibt Nummer + Zuständige atomar
  const created = await createCardViaApi(admin, board, { title: "Karte 1", statusId: st.id, assigneeUserIds: [admin.id] });
  assert.equal(created.ok, true);
  if (!created.ok) return;
  assert.equal(created.value.number, "ANT001");
  const assignees = await db.select().from(s.cardAssignees).where(eq(s.cardAssignees.cardId, created.value.id));
  assert.equal(assignees.length, 1);

  // A6: Gesperrte Karte + Reader → 403 vor 409
  const [lockedCard] = await db
    .update(s.cards)
    .set({ lockedAt: new Date(), lockedBy: admin.id })
    .where(eq(s.cards.id, created.value.id))
    .returning();
  const forbidden = await updateCardViaApi(reader, board, lockedCard, { title: "Probe" });
  assert.equal(forbidden.ok, false);
  if (!forbidden.ok) assert.equal(forbidden.status, 403);

  // C1: Hidden amount field probe (even matching stored value) MUST reject
  const [c2] = await db
    .insert(s.cards)
    .values({ boardId, statusId: st.id, title: "Budgetkarte", applicant: "A", token: randomBytes(16).toString("hex"), position: 1 })
    .returning();
  const posId = randomUUID();
  const allVisible = new Set(["budget_title", "account", "requested_amount", "approved_amount", "actual_amount"]);
  await db.transaction(async (tx) => {
    await writeBudgetPositions(
      tx,
      c2,
      [
        { id: posId, accountId: acc.id, budgetTitle: "1200", description: "A", requestedAmount: 5000, approvedAmount: 4200, actualAmount: null },
        { id: randomUUID(), accountId: acc.id, budgetTitle: "1201", description: "B", requestedAmount: 1000, approvedAmount: 1000, actualAmount: null },
      ],
      0,
      allVisible,
    );
  });
  const [c2After] = await db.select().from(s.cards).where(eq(s.cards.id, c2.id));
  const hideApproved = new Set(["budget_title", "account", "requested_amount", "actual_amount"]);
  await assert.rejects(
    db.transaction(async (tx) => {
      await writeBudgetPositions(
        tx,
        c2After,
        [{ id: posId, accountId: acc.id, budgetTitle: "1200", description: "A", requestedAmount: 5000, approvedAmount: 4200, actualAmount: null }],
        c2After.budgetRevision,
        hideApproved,
      );
    }),
    (err) => err instanceof BudgetValidationError && /nicht aktiviert/.test(err.message),
  );

  // C7: Positions-UUID einer Karte im Papierkorb wird sauber als BudgetValidationError abgewiesen (kein PG 23505)
  await moveToTrash(admin, "card", c2.id, "LÖSCHEN");
  const [c3] = await db
    .insert(s.cards)
    .values({ boardId, statusId: st.id, title: "Neue Karte", applicant: "A", token: randomBytes(16).toString("hex"), position: 2 })
    .returning();
  await assert.rejects(
    db.transaction(async (tx) => {
      await writeBudgetPositions(
        tx,
        c3,
        [
          { id: posId, accountId: acc.id, budgetTitle: "1200", description: "Duplikat", requestedAmount: 100, approvedAmount: null, actualAmount: null },
          { id: randomUUID(), accountId: acc.id, budgetTitle: "1201", description: "Zwei", requestedAmount: 100, approvedAmount: null, actualAmount: null },
        ],
        0,
        allVisible,
      );
    }),
    (err) => err instanceof BudgetValidationError && /bereits verwendet/.test(err.message),
  );
});

test("R17-B2/B3/B6/B7/B9: Portal-Entwurf ohne Standort-FK-Crash, Amendment-Location-Lock, Verify-Schutz, Public-Receipt-Unarchive und Seal-notBefore", async () => {
  assertIsolatedTestDb();
  const suffix = randomUUID();
  const [admin] = await db.insert(s.users).values({ username: `r17-port-${suffix}`, role: "admin" as const }).returning();
  const boardId = await createBoardFromTemplate(admin.id, `Portal ${suffix}`, null, null, { attachmentFields: ["receipts"] });
  const [stIn, stRec, stDone, stLock, stRej, stExp, stWith] = await db
    .insert(s.boardStatuses)
    .values([
      { boardId, name: "Eingang", position: 0, isReceiptTrigger: true },
      { boardId, name: "Quittungen", position: 1 },
      { boardId, name: "Erledigt", position: 2 },
      { boardId, name: "Beschlossen", position: 3, isLockColumn: true },
      { boardId, name: "Abgelehnt", position: 4, isLockColumn: true },
      { boardId, name: "Verfallen", position: 5 },
      { boardId, name: "Zurückgezogen", position: 6 },
    ])
    .returning();
  await db
    .update(s.boards)
    .set({
      isApplicationBoard: true,
      receiptToStatusId: stRec.id,
      doneStatusId: stDone.id,
      completedStatusId: stDone.id,
      rejectedStatusId: stRej.id,
      expiredStatusId: stExp.id,
      withdrawnStatusId: stWith.id,
    })
    .where(eq(s.boards.id, boardId));

  const [loc] = await db
    .insert(s.locations)
    .values({ name: `Loc ${suffix}`, targetBoardId: boardId, targetStatusId: stIn.id, module: "finance", enabled: true })
    .returning();
  const [card] = await db
    .insert(s.cards)
    .values({
      boardId,
      statusId: stIn.id,
      publicStatusId: stIn.id,
      locationId: loc.id,
      title: "Portalantrag",
      applicant: "Erika",
      token: randomBytes(16).toString("hex"),
      archivedAt: new Date(),
      position: 0,
    })
    .returning();

  // B7: submitPublicWorkflow("receipt") leert archivedAt auf ungesperrter Karte
  const moved = await submitPublicWorkflow(card.id, "receipt");
  assert.equal(moved.target, stRec.id);
  const [afterMove] = await db.select().from(s.cards).where(eq(s.cards.id, card.id));
  assert.equal(afterMove.archivedAt, null);

  // B2: createDraftFromCard mit nicht existierender/gelöschter locationId darf keinen FK-Crash (23503) auslösen
  const draftToken = await createDraftFromCard(card.id, "replacement", emptyDraft(), 999_999_999);
  const saved = await saveDraft(draftToken, 0, emptyDraft(), null);
  assert.equal(saved.revision, 1);

  // B3: submitAmendment prüft Standort-Aktivierung in der Transaktion
  await db.insert(s.applicationVersions).values({
    cardId: card.id,
    version: 1,
    payload: { locationId: loc.id, locationName: loc.name, applicant: { name: "Erika", email: "e@example.org" }, event: { title: "Fest", date: "", place: "Campus", participants: null, description: "Text" }, payee: null, studentCard: null },
    declarationText: "Erklärung",
    declarationVersion: 1,
    clientHash: "test",
    dataHash: "0".repeat(64),
  });
  await db.update(s.cards).set({ statusId: stIn.id, publicStatusId: stIn.id }).where(eq(s.cards.id, card.id));
  const amendToken = await createDraftFromCard(card.id, "amendment", emptyDraft(), loc.id);
  const validDraftData = emptyDraft();
  validDraftData.applicant = { name: "Erika", email: "e@example.org" };
  validDraftData.event = { title: "Fest", date: "", place: "Campus", participants: null, description: "Text" };
  validDraftData.invoiceChosen = true;
  validDraftData.items = [{ id: "p1", label: "Kabel", amountCents: 1000, invoice: true, productName: "Kabel", productUrl: "https://example.org/p", offers: [], offerReason: "" }];
  await saveDraft(amendToken, 0, validDraftData, loc.id);
  // Standort abschalten → Einreichen muss scheitern
  await db.update(s.locations).set({ enabled: false }).where(eq(s.locations.id, loc.id));
  await assert.rejects(
    submitDraft(amendToken, { revision: 1, dataHash: "0".repeat(64), declarationVersion: 1, accepted: true }),
    /Angaben|Standort/,
  );

  // B6: verifyDocument lehnt Nicht-PDF ohne Präfix-Scan ab und ignoriert veraltete/ungesperrte Bescheid-Hashes öffentlich
  const [decAtt] = await db
    .insert(s.attachments)
    .values({ cardId: card.id, kind: "decision", filename: "bescheid.pdf", path: `cards/${card.id}/d.pdf`, mime: "application/pdf", size: 20 })
    .returning();
  const oldPrefix = Buffer.from(`%PDF-1.4\nOLD_DRAFT_${suffix}\n`);
  const newPrefix = Buffer.from(`%PDF-1.4\nNEW_FINAL_${suffix}\n`);
  await db.insert(s.decisionHashes).values([
    { cardId: card.id, attachmentId: decAtt.id, sha256: createHash("sha256").update(oldPrefix).digest("hex"), length: oldPrefix.length },
    { cardId: card.id, attachmentId: decAtt.id, sha256: createHash("sha256").update(newPrefix).digest("hex"), length: newPrefix.length },
  ]);
  // Öffentlich bei ungesperrter Karte: weder alter noch neuer Präfix wird gemeldet
  assert.deepEqual(await verifyDocument(Buffer.concat([newPrefix, Buffer.from("APPEND")])), { status: "unknown" });
  // Nach Sperre: alter Präfix bleibt unknown, aktueller Präfix wird als modified erkannt
  await db.update(s.cards).set({ lockedAt: new Date(), lockedBy: admin.id, statusId: stLock.id, publicStatusId: stLock.id }).where(eq(s.cards.id, card.id));
  assert.deepEqual(await verifyDocument(Buffer.concat([oldPrefix, Buffer.from("APPEND")])), { status: "unknown" });
  const mod = await verifyDocument(Buffer.concat([newPrefix, Buffer.from("APPEND")]));
  assert.equal(mod.status, "modified");
  // Nicht-PDF bleibt sofort unknown
  assert.deepEqual(await verifyDocument(Buffer.from("NOT_A_PDF_AT_ALL_1234567890")), { status: "unknown" });

  // B9: uploadSealCertificate lehnt notBefore > now ab
  const futureP12 = makeP12(new Date(Date.now() + 86_400_000), new Date(Date.now() + 2 * 86_400_000));
  await assert.rejects(uploadSealCertificate(admin, futureP12, "pw"), /noch nicht gültig/);
  // Direkter DB-Stand mit notBefore in der Zukunft: activeSealCertificate liefert null
  await db.update(s.sealCertificates).set({ retiredAt: new Date() }).where(and(isNull(s.sealCertificates.retiredAt), eq(s.sealCertificates.source, "generated")));
  const active = await activeSealCertificate();
  assert.ok(active == null || active.notBefore.getTime() <= Date.now());
});

test("R17-B5: Parallele createDraft-Aufrufe überschreiten das Tageslimit nicht", async () => {
  assertIsolatedTestDb();
  // Alle alten "local"-Entwürfe aufräumen, damit genau 20 Plätze frei sind
  await db.delete(s.applicationDrafts).where(eq(s.applicationDrafts.clientHash, "local"));
  const results = await Promise.allSettled(
    Array.from({ length: 24 }, (_, i) => createDraft(makePdfFile(`card-${i}.pdf`, `p-${i}`))),
  );
  const ok = results.filter((r) => r.status === "fulfilled");
  const rejected = results.filter((r) => r.status === "rejected");
  assert.equal(ok.length, 20, "Maximal 20 Entwürfe pro Tag zulässig");
  assert.equal(rejected.length, 4, "Überschüssige parallele Entwürfe müssen abgewiesen werden");
  await db.delete(s.applicationDrafts).where(eq(s.applicationDrafts.clientHash, "local"));
});

test("R17-D1/D2: Gesperrte Finanzübersichten blockieren Board-Jahreswechsel und Papierkorb; closed_parent schützt E-Mail-Regeln", async () => {
  assertIsolatedTestDb();
  const suffix = randomUUID();
  const year1 = await freeFiscalYear();
  const year2 = year1 + 1;
  const [admin] = await db.insert(s.users).values({ username: `r17-fy-${suffix}`, role: "admin" as const }).returning();
  const [acc] = await db.insert(s.accounts).values({ name: `FY Konto ${suffix}` }).returning();

  const fy2Id = await createFiscalYear(admin, year2);

  // Geschlossene Finanzübersicht für year1
  const [fb1] = await db
    .insert(s.financeBoards)
    .values({ name: `FB ${year1} ${suffix}`, ownerId: admin.id, accountId: acc.id, year: year1, legacySources: false, closedAt: new Date(), closedBy: admin.id })
    .returning();
  assert.ok(fb1.id > 0);

  // Alt-Antragsboard ohne fiscalYearId mit Karte, die per Sitzung in year1 eingeplant ist
  const legacyBoardId = await createBoardFromTemplate(admin.id, `Legacy ${suffix}`, null, null, { attachmentFields: [] });
  const [st] = await db.insert(s.boardStatuses).values({ boardId: legacyBoardId, name: "Offen", position: 0 }).returning();
  const [card] = await db
    .insert(s.cards)
    .values({
      boardId: legacyBoardId,
      statusId: st.id,
      title: "Geplanter Antrag",
      applicant: "A",
      token: randomBytes(16).toString("hex"),
      createdAt: new Date(`${year2}-03-01T10:00:00Z`),
      position: 0,
    })
    .returning();
  await db.insert(s.cardBudgetPlans).values({
    cardId: card.id,
    allocations: [{ amount: 5000, budgetTitle: "1200", accountId: acc.id }],
    revision: 1,
  });

  const areaId = await saveArea(admin, null, `FY Bereich ${suffix}`, "");
  const [meeting] = await db
    .insert(s.meetings)
    .values({ areaId, ownerId: admin.id, title: "Sitzung Jahr 1", startsAt: new Date(`${year1}-06-15T12:00:00Z`) })
    .returning();
  await db.insert(s.cardMeetingLinks).values({ cardId: card.id, meetingId: meeting.id, revision: 0, updatedBy: admin.id });

  // D1.1: assignBoardToYear nach year2 würde Karte aus gesperrter Finanzübersicht year1 entfernen → geblockt
  await assert.rejects(assignBoardToYear(admin, legacyBoardId, fy2Id), /gesperrten? Finanzübersicht/);
  // D1.2: moveToTrash auf Karte, Board, Sitzung und Sitzungsbereich müssen blockieren
  await assert.rejects(moveToTrash(admin, "card", card.id, "LÖSCHEN"), /gesperrten? Finanzübersicht/);
  await assert.rejects(moveToTrash(admin, "board", legacyBoardId, "LÖSCHEN", { boardName: `Legacy ${suffix}` }), /gesperrten? Finanzübersicht/);
  await assert.rejects(moveToTrash(admin, "meeting", meeting.id, "LÖSCHEN"), /gesperrten? Finanzübersicht/);
  await assert.rejects(moveToTrash(admin, "meeting_area", areaId, "LÖSCHEN", { areaName: `FY Bereich ${suffix}` }), /gesperrten? Finanzübersicht/);

  // D1.3: Karte im Papierkorb, danach Finanzübersicht für ihr Planungsjahr gesperrt → restoreBoardCard blockiert
  const [openAcc] = await db.insert(s.accounts).values({ name: `FY Open ${suffix}` }).returning();
  const [card2] = await db
    .insert(s.cards)
    .values({ boardId: legacyBoardId, statusId: st.id, title: "Restore Test", applicant: "A", token: randomBytes(16).toString("hex"), createdAt: new Date(`${year1}-04-01T10:00:00Z`), position: 1 })
    .returning();
  await db.insert(s.cardBudgetPlans).values({ cardId: card2.id, allocations: [{ amount: 1000, budgetTitle: "1200", accountId: openAcc.id }], revision: 1 });
  const card2Trash = await moveToTrash(admin, "card", card2.id, "LÖSCHEN");
  await db.insert(s.financeBoards).values({ name: `FB OpenClosed ${suffix}`, ownerId: admin.id, accountId: openAcc.id, year: year1, legacySources: false, closedAt: new Date(), closedBy: admin.id });
  await assert.rejects(restoreBoardCard(admin, legacyBoardId, card2Trash, "WIEDERHERSTELLEN"), /gesperrten? Finanzübersicht/);

  // D1.4: Meeting im Papierkorb, danach Finanzübersicht für year1 gesperrt → restoreTrashEntry blockiert
  const area2Id = await saveArea(admin, null, `FY Bereich 2 ${suffix}`, "");
  const [m2] = await db.insert(s.meetings).values({ areaId: area2Id, ownerId: admin.id, title: "M2", startsAt: new Date(`${year1}-05-01T10:00:00Z`) }).returning();
  const [card3] = await db
    .insert(s.cards)
    .values({ boardId: legacyBoardId, statusId: st.id, title: "Meeting Restore", applicant: "A", token: randomBytes(16).toString("hex"), createdAt: new Date(`${year2}-04-01T10:00:00Z`), position: 2 })
    .returning();
  await db.insert(s.cardMeetingLinks).values({ cardId: card3.id, meetingId: m2.id, revision: 0, updatedBy: admin.id });
  const m2Trash = await moveToTrash(admin, "meeting", m2.id, "LÖSCHEN");
  // Karte erst nach Meeting-Löschung in year2 einplanen (offen), dann würde Restore von m2 sie in das gesperrte year1 ziehen!
  await db.insert(s.cardBudgetPlans).values({ cardId: card3.id, allocations: [{ amount: 1000, budgetTitle: "1200", accountId: acc.id }], revision: 1 });
  await assert.rejects(restoreTrashEntry(admin, m2Trash, "WIEDERHERSTELLEN"), /gesperrten? Finanzübersicht/);

  // D2: closed_parent-Trigger auf email_confirmation_settings und board_email_rules
  const closedBoardId = await createBoardFromTemplate(admin.id, `Closed Email ${suffix}`, null, null);
  const [closedStatus] = await db.insert(s.boardStatuses).values({ boardId: closedBoardId, name: "Neu", position: 0 }).returning();
  await db.update(s.boards).set({ closedAt: new Date(), closedBy: admin.id }).where(eq(s.boards.id, closedBoardId));
  const closedTrigger = (err: unknown) => /Haushaltsjahr gesperrt/.test(String((err as { cause?: { message?: string }; message?: string })?.cause?.message ?? (err as { message?: string })?.message ?? ""));
  await assert.rejects(
    db.insert(s.emailConfirmationSettings).values({ kind: "application", boardId: closedBoardId, enabled: true }),
    closedTrigger,
  );
  await assert.rejects(
    db.insert(s.boardEmailRules).values({ statusId: closedStatus.id, enabled: true, recipients: ["a@example.org"] }),
    closedTrigger,
  );
});

test("R17-D4: cashbookInvoiceDuplicates filtert officeOnly und dedupliziert fremde Korrekturketten", async () => {
  assertIsolatedTestDb();
  const suffix = randomUUID();
  const [admin, second] = await db
    .insert(s.users)
    .values([
      { username: `r17-dup-${suffix}`, role: "admin" as const },
      { username: `r17-dup2-${suffix}`, role: "admin" as const },
    ])
    .returning();
  const [book] = await db.insert(s.cashbooks).values({ name: `CB ${suffix}`, ownerId: admin.id, year: 2026, config: defaultCashbookConfig }).returning();
  const inv = {
    version: 1 as const,
    embedded: false,
    format: "XRechnung",
    number: "RE-2026-42",
    issueDate: "2026-01-10",
    dueDate: "",
    typeCode: "380",
    credit: false,
    seller: "Acme GmbH",
    sellerTaxId: "",
    buyer: "StuRa",
    payee: "",
    accounts: [],
    directDebit: false,
    currency: "EUR",
    totalCents: 1000,
    dueCents: 1000,
    remittance: "",
    buyerReference: "",
    warnings: [],
  };
  const baseData = { number: "1", amount: 1000, budgetTitle: "1200", purpose: "Test", holder: "A", iban: "", bank: "", business: false, cardId: null, receiptIds: [], place: "", date: "" };
  const makeFile = (id: string) => ({ id, kind: "receipt" as const, filename: "r.pdf", path: "p", mime: "application/pdf", sha256: "0".repeat(64), invoice: inv });
  const now = new Date();
  const postedExpense = { state: "posted" as const, kind: "expense" as const, creatorId: admin.id, secondSignerId: second.id, firstSignedAt: now, secondSignedAt: now, authorizedAt: now, role: "finance" as const, data: baseData };

  const [own] = await db.insert(s.cashbookEntries).values({ cashbookId: book.id, ...postedExpense, bookingNumber: "2026-001", files: [makeFile("f1")] }).returning();
  // Fremder Entwurf + Einnahme (für office verboten)
  await db.insert(s.cashbookEntries).values({ cashbookId: book.id, state: "draft", kind: "expense", creatorId: admin.id, role: "finance", data: baseData, files: [makeFile("f2")] });
  await db.insert(s.cashbookEntries).values({ cashbookId: book.id, state: "posted", kind: "income", bookingNumber: "2026-002", bookingDate: "2026-01-15", creatorId: admin.id, authorizedAt: now, role: "finance", data: baseData, files: [makeFile("f3")] });
  // Fremde Korrekturkette (Original + Korrektur)
  const [orig] = await db.insert(s.cashbookEntries).values({ cashbookId: book.id, ...postedExpense, bookingNumber: "2026-003", files: [makeFile("f4")] }).returning();
  const [corr] = await db.insert(s.cashbookEntries).values({ cashbookId: book.id, ...postedExpense, bookingNumber: "2026-004", correctsId: orig.id, correctionReason: "Korrektur", files: [makeFile("f5")] }).returning();

  const full = await cashbookInvoiceDuplicates(own);
  const fullHints = full.get("f1") ?? [];
  // Korrekturkette orig -> corr erscheint genau EINMAL mit dem neuesten Stand corr, nicht zweimal
  assert.equal(fullHints.filter((h) => h.label === orig.bookingNumber).length, 0);
  assert.equal(fullHints.filter((h) => h.label === corr.bookingNumber).length, 1);

  const office = await cashbookInvoiceDuplicates(own, { officeOnly: true });
  const officeHints = office.get("f1") ?? [];
  assert.deepEqual(officeHints.map((h) => h.label), [corr.bookingNumber]);
});

test("R17-E1/E3/E7: Inventar-Feldsichtbarkeit auf Leihvorgängen, Anhang-Umzug bei Leit-Stück-Wechsel und vereinheitlichtes Vertraulichkeits-Orakel", async () => {
  assertIsolatedTestDb();
  const suffix = randomUUID();
  const [admin, member] = await db
    .insert(s.users)
    .values([
      { username: `r17-inv-adm-${suffix}`, role: "admin" as const },
      { username: `r17-inv-mem-${suffix}`, role: "user" as const },
    ])
    .returning();

  // E1 & E7: Inventar-Board mit ausgeblendeter Inventarnummer
  const [inv] = await db.insert(s.inventoryBoards).values({ name: `Inv E1 ${suffix}`, ownerId: admin.id }).returning();
  await db.insert(s.inventoryBoardFields).values({ boardId: inv.id, fieldKey: "number", visible: false, position: 0 });
  const [itemA, itemB] = await db
    .insert(s.inventoryItems)
    .values([
      { boardId: inv.id, name: "Mikrofon A", number: "SECRET-001", groupName: "Mikros", quantity: 1, lendable: true, condition: "active" },
      { boardId: inv.id, name: "Mikrofon B", number: "SECRET-002", groupName: "Mikros", quantity: 1, lendable: true, condition: "active" },
    ])
    .returning();

  const loanId = await createLoan(
    [{ itemId: itemA.id, quantity: 1 }, { itemId: itemB.id, quantity: 1 }],
    admin.id,
    { borrower: "Max", borrowerEmail: null, purpose: "Test", startDate: null, endDate: null, notes: null },
  );
  // Status auf contract_provided setzen, damit addSignedLoanContract erlaubt ist
  await db.update(s.inventoryLoans).set({ status: "contract_provided" }).where(eq(s.inventoryLoans.id, loanId));
  const attId = await addSignedLoanContract(loanId, itemA.id, makePdfFile("vertrag.pdf"));

  // E1: getLoanItems und getAddableGroupUnits mit showNumber=false maskieren number
  const maskedItems = await getLoanItems(loanId, { showNumber: false });
  assert.ok(maskedItems.every((r) => r.number === null));
  const [itemC] = await db
    .insert(s.inventoryItems)
    .values({ boardId: inv.id, name: "Mikrofon C", number: "SECRET-003", groupName: "Mikros", quantity: 1, lendable: true, condition: "active" })
    .returning();
  const maskedAddable = await getAddableGroupUnits(loanId, { showNumber: false });
  assert.equal(maskedAddable.length, 1);
  assert.equal(maskedAddable[0].id, itemC.id);
  assert.equal(maskedAddable[0].number, null);

  // E7: Entfernen des Leit-Stücks itemA muss den Vertrags-Anhang auf itemB umhängen!
  await removeLoanItem(loanId, itemA.id);
  const [movedAtt] = await db.select().from(s.inventoryAttachments).where(eq(s.inventoryAttachments.id, attId));
  assert.equal(movedAtt.itemId, itemB.id, "Leihvorgangs-Anhang muss beim Leit-Stück-Wechsel mit umziehen");
  // Stale itemA.id beim öffentlichen Upload nutzt unter FOR UPDATE das aktuelle Leit-Stück itemB.id
  const attId2 = await addSignedLoanContract(loanId, itemA.id, makePdfFile("vertrag2.pdf"));
  const [att2] = await db.select().from(s.inventoryAttachments).where(eq(s.inventoryAttachments.id, attId2));
  assert.equal(att2.itemId, itemB.id);

  // E1: loanShortageError in approveLoan darf versteckte Inventarnummer nicht preisgeben
  // Zweiten Vorgang auf itemB aktiv setzen → erster Vorgang (contract_provided) hat Engpass auf itemB
  await createLoan([{ itemId: itemB.id, quantity: 1 }], admin.id, { borrower: "Andere", borrowerEmail: null, purpose: null, startDate: null, endDate: null, notes: null });
  const shortage = await approveLoan(loanId);
  assert.ok(shortage.error && !shortage.error.includes("SECRET-002"), `Versteckte Nummer darf nicht im Fehler stehen: ${shortage.error}`);

  // E3: Vertraulicher Finanzanträge-TOP vs. vertraulicher Einzel-TOP geben identische Meldung
  const boardId = await createBoardFromTemplate(admin.id, `Meet Card ${suffix}`, null, null);
  await db.insert(s.boardAccess).values({ boardId, userId: member.id, accessLevel: "write" });
  const [st] = await db.insert(s.boardStatuses).values({ boardId, name: "Neu", position: 0 }).returning();
  const [cA, cB] = await db
    .insert(s.cards)
    .values([
      { boardId, statusId: st.id, title: "A", applicant: "A", token: randomBytes(16).toString("hex"), position: 0 },
      { boardId, statusId: st.id, title: "B", applicant: "B", token: randomBytes(16).toString("hex"), position: 1 },
    ])
    .returning();
  const areaId = await saveArea(admin, null, `Conf Area ${suffix}`, "");
  await db.insert(s.meetingAreaAccess).values({ areaId, userId: member.id, accessLevel: "write" });
  const [mRootConf, mItemConf] = await db
    .insert(s.meetings)
    .values([
      { areaId, ownerId: admin.id, title: "M Root Conf" },
      { areaId, ownerId: admin.id, title: "M Item Conf" },
    ])
    .returning();
  await db.insert(s.meetingTopics).values({ meetingId: mRootConf.id, title: "Finanzanträge", isFinanceTopic: true, confidential: true, state: "scheduled", position: 0 });
  const [openRoot] = await db.insert(s.meetingTopics).values({ meetingId: mItemConf.id, title: "Finanzanträge", isFinanceTopic: true, confidential: false, state: "scheduled", position: 0 }).returning();
  await db.insert(s.meetingTopics).values({ meetingId: mItemConf.id, parentId: openRoot.id, title: "Geheim", isFinanceItem: true, financeCardId: cB.id, confidential: true, state: "scheduled", position: 1 });

  let errRoot = "";
  let errItem = "";
  await assert.rejects(linkCardMeeting(member, cA.id, mRootConf.id, -1), (e: Error) => { errRoot = e.message; return true; });
  await assert.rejects(linkCardMeeting(member, cB.id, mItemConf.id, -1), (e: Error) => { errItem = e.message; return true; });
  assert.equal(errRoot, errItem, "Fehlermeldung für vertraulichen Haupt- und Unter-TOP muss identisch sein");
  assert.ok(!errRoot.includes("Finanzanträge-TOP") && !errRoot.includes("Finanzantrag-TOP"));
});

test("R17-P2: Kassenbuch return+takeOver, Bürokraft+read, Nextcloud-Username/Pfad, User-Deaktivierung, Inventar-Gruppe, Meetings-Closed, Beschluss-Cap und Siegel-Livecheck", async () => {
  assertIsolatedTestDb();
  const suffix = randomUUID();
  const [admin, writerA, managerB, officeReader] = await db
    .insert(s.users)
    .values([
      { username: `r17p2-adm-${suffix}`, role: "admin" as const },
      { username: `r17p2-wa-${suffix}`, role: "user" as const },
      { username: `r17p2-mb-${suffix}`, role: "user" as const },
      { username: `r17p2-or-${suffix}`, role: "user" as const },
    ])
    .returning();

  // 1. Kassenbuch return + takeOver ohne CHECK-23514-Deadlock + Bürokraft mit Lesefreigabe + Nextcloud-Härtung
  const [book] = await db
    .insert(s.cashbooks)
    .values({
      name: `P2 Book ${suffix}`,
      ownerId: managerB.id,
      config: { ...defaultCashbookConfig, officeId: officeReader.id },
    })
    .returning();
  await db.insert(s.cashbookAccess).values([
    { cashbookId: book.id, userId: writerA.id, accessLevel: "write" },
    { cashbookId: book.id, userId: officeReader.id, accessLevel: "read" },
  ]);
  const baseData = {
    number: "A-1",
    amount: 1000,
    holder: "Max",
    iban: "DE02120300000000202051",
    bank: "Testbank",
    purpose: "Test",
    budgetTitle: "Titel 1",
    business: true,
    cardId: null,
    receiptIds: [],
    place: "Berlin",
    date: "2026-05-01",
  };
  const [subEntry] = await db
    .insert(s.cashbookEntries)
    .values({
      cashbookId: book.id,
      creatorId: writerA.id,
      secondSignerId: managerB.id,
      role: "speaker",
      state: "submitted",
      firstSignedAt: new Date(),
      data: baseData,
      files: [],
    })
    .returning();
  await transitionCashbook(managerB, subEntry.id, subEntry.revision, "return", { comment: "Korrektur nötig" });
  const [returned] = await db.select().from(s.cashbookEntries).where(eq(s.cashbookEntries.id, subEntry.id));
  assert.equal(returned.state, "draft");
  assert.equal(returned.secondSignerId, managerB.id);
  // Nach Rückgabe bleibt secondSignerId = managerB.id; übernimmt managerB den Entwurf, muss secondSignerId gelöscht werden (sonst CHECK 23514)
  await db.delete(s.cashbookAccess).where(and(eq(s.cashbookAccess.cashbookId, book.id), eq(s.cashbookAccess.userId, writerA.id)));
  await transitionCashbook(managerB, subEntry.id, returned.revision, "takeOver", {});
  const [takenOver] = await db.select().from(s.cashbookEntries).where(eq(s.cashbookEntries.id, subEntry.id));
  assert.equal(takenOver.creatorId, managerB.id);
  assert.equal(takenOver.secondSignerId, null);

  // Bürokraft + Lesefreigabe: Bearbeitungshilfe auf gebuchter Auszahlung erlaubt, auf Entwurf abgelehnt
  const [postedEntry] = await db
    .insert(s.cashbookEntries)
    .values({
      cashbookId: book.id,
      creatorId: managerB.id,
      role: "speaker",
      state: "posted",
      authorizedAt: new Date(),
      data: baseData,
      files: [],
    })
    .returning();
  await addWorkingLink(officeReader, postedEntry.id, "https://example.org/beleg", "Beleglink");
  const [wf] = await db.select().from(s.cashbookWorkingFiles).where(eq(s.cashbookWorkingFiles.entryId, postedEntry.id));
  assert.ok(wf);
  await removeWorkingFile(officeReader, postedEntry.id, wf.id, "LÖSCHEN");
  await assert.rejects(addWorkingLink(officeReader, subEntry.id, "https://example.org/draft", "Draft"), /keine Bearbeitungshilfen/);

  // Nextcloud-Zielordner-Traversal + Username-Wechsel ohne Passwort
  const ncBase = { enabled: true, ncUrl: "https://cloud.example.org/dav/", ncUsername: "archiv", ncPassword: "secret", targetFolder: "/Kasse" };
  await assert.rejects(saveCashbookArchive(managerB, book.id, 0, { ...ncBase, targetFolder: "/Kasse/../geheim" }), /Pfadsegmente/);
  await saveCashbookArchive(managerB, book.id, 0, ncBase);
  await assert.rejects(saveCashbookArchive(managerB, book.id, 1, { ...ncBase, ncUsername: "anderer", ncPassword: "" }), /App-Passwort erneut/);

  // 2. Benutzer-Deaktivierung widerruft API-Tokens und MCP-Grants sofort
  await db.insert(s.apiTokens).values({ userId: writerA.id, name: "T1", tokenHash: `hash-${suffix}`, prefix: "orl_test" });
  const [mcpClient] = await db.insert(s.mcpClients).values({ id: `cli-${suffix}`, name: "Test MCP", redirectUris: ["https://client.example.org/cb"] }).returning();
  await db.insert(s.mcpGrants).values({ id: `gr-${suffix}`, clientId: mcpClient.id, userId: writerA.id, scope: "read", restricted: true });
  const { api: adminApi, close: closeAdminApi } = await loadServerActions({ users: "app/admin/users/actions.ts" });
  try {
    actAs(admin);
    const res = await adminApi.users.setUserActiveAction(writerA.id, false, "DEAKTIVIEREN");
    assert.ok(res.success);
    assert.equal((await db.select().from(s.apiTokens).where(eq(s.apiTokens.userId, writerA.id))).length, 0);
    const [revokedGrant] = await db.select().from(s.mcpGrants).where(eq(s.mcpGrants.id, `gr-${suffix}`));
    assert.ok(revokedGrant.revokedAt instanceof Date);
  } finally {
    actAs(undefined);
    await closeAdminApi();
  }

  // 3. Inventar addLoanItem ignoriert versteckte Obergruppe
  const [inv] = await db.insert(s.inventoryBoards).values({ name: `P2 Inv ${suffix}`, ownerId: admin.id }).returning();
  await db.insert(s.inventoryBoardFields).values({ boardId: inv.id, fieldKey: "group", visible: false, position: 0 });
  const [i1, i2] = await db
    .insert(s.inventoryItems)
    .values([
      { boardId: inv.id, name: "Kabel 1", groupName: "Geheimgruppe", quantity: 1, lendable: true, condition: "active" },
      { boardId: inv.id, name: "Kabel 2", groupName: "Geheimgruppe", quantity: 1, lendable: true, condition: "active" },
    ])
    .returning();
  const invLoanId = await createLoan([{ itemId: i1.id, quantity: 1 }], admin.id, { borrower: "Lea", borrowerEmail: null, purpose: null, startDate: null, endDate: null, notes: null });
  await addLoanItem(invLoanId, i2.id);
  assert.equal((await getLoanItems(invLoanId)).length, 1, "Mit ausgeblendeter Obergruppe darf addLoanItem kein Gruppenstück zuordnen");
  await db.update(s.inventoryBoardFields).set({ visible: true }).where(and(eq(s.inventoryBoardFields.boardId, inv.id), eq(s.inventoryBoardFields.fieldKey, "group")));
  await addLoanItem(invLoanId, i2.id);
  assert.equal((await getLoanItems(invLoanId)).length, 2, "Mit sichtbarer Obergruppe darf addLoanItem zuordnen");

  // 4. Meetings: geschlossene Sitzung schützt vertrauliche TOPs in linkCardMeeting & sperrt bindMeetingBoard
  const boardId = await createBoardFromTemplate(admin.id, `P2 MeetBoard ${suffix}`, null, null);
  await db.insert(s.boardAccess).values({ boardId, userId: managerB.id, accessLevel: "write" });
  const [st] = await db.insert(s.boardStatuses).values({ boardId, name: "Neu", position: 0 }).returning();
  const [cardPlain, cardConf] = await db
    .insert(s.cards)
    .values([
      { boardId, statusId: st.id, title: "Plain", applicant: "P", token: randomBytes(16).toString("hex"), position: 0 },
      { boardId, statusId: st.id, title: "Conf", applicant: "C", token: randomBytes(16).toString("hex"), position: 1 },
    ])
    .returning();
  const areaId = await saveArea(admin, null, `P2 Area ${suffix}`, "");
  await db.insert(s.meetingAreaAccess).values({ areaId, userId: managerB.id, accessLevel: "read" });
  const [closedMeeting] = await db.insert(s.meetings).values({ areaId, ownerId: admin.id, title: "Closed M", state: "closed" }).returning();
  await db.insert(s.meetingTopics).values({ meetingId: closedMeeting.id, title: "Geheim-Antrag", isFinanceItem: true, financeCardId: cardConf.id, confidential: true, state: "treated", position: 0 });
  let errNoTopic = "";
  let errConfTopic = "";
  await assert.rejects(linkCardMeeting(managerB, cardPlain.id, closedMeeting.id, -1), (e: Error) => { errNoTopic = e.message; return true; });
  await assert.rejects(linkCardMeeting(managerB, cardConf.id, closedMeeting.id, -1), (e: Error) => { errConfTopic = e.message; return true; });
  assert.equal(errConfTopic, errNoTopic, "Vertraulicher TOP in geschlossener Sitzung darf kein Existenz-Orakel bilden");
  await assert.rejects(bindMeetingBoard(admin, closedMeeting.id, boardId, false), /zwischenzeitlich geändert/);

  // 5. Beschlussregister: 999.999.999-Cap ohne PG-23514 + addRegisterAccess mit leerem userId
  const [reg] = await db
    .insert(s.resolutionRegisters)
    .values({ name: `P2 Reg ${suffix}`, numberPrefix: "B", numberSeparator: "-", numberPadding: 0, numberCode: "", numberNext: 999_999_999, position: 0 })
    .returning();
  const [grp] = await db.insert(s.groups).values({ name: `P2 Grp ${suffix}` }).returning();
  await addRegisterAccess(admin, reg.id, { userId: "", groupId: grp.id }, "read");
  const accessRows = await db.select().from(s.resolutionRegisterAccess).where(eq(s.resolutionRegisterAccess.registerId, reg.id));
  assert.equal(accessRows.length, 1);
  assert.equal(accessRows[0].groupId, grp.id);
  const created = await createResolution(admin, reg.id, {
    title: "Letzter Beschluss", body: "Text", decidedOn: "", meeting: "", meetingLabel: "",
    votesYes: "", votesNo: "", votesAbstain: "", effectiveFrom: "", isPublic: false, internalNote: "",
  });
  assert.equal(created.number, "B-999999999");
  await assert.rejects(
    createResolution(admin, reg.id, {
      title: "Überlauf", body: "Text", decidedOn: "", meeting: "", meetingLabel: "",
      votesYes: "", votesNo: "", votesAbstain: "", effectiveFrom: "", isPublic: false, internalNote: "",
    }),
    /maximale Beschlussnummer/,
  );

  // 6. Siegelzertifikat store() prüft Live-Admin-Status unter FOR SHARE in der Transaktion
  const validP12 = makeP12(new Date(Date.now() - 60_000), new Date(Date.now() + 86_400_000), `StaleAdmin-${suffix}`);
  await assert.rejects(
    uploadSealCertificate({ ...managerB, role: "admin" }, validP12, "pw"),
    /Nur Administrationskonten/,
  );
});
