// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
// Antragsportal bei Abbrüchen und gleichzeitigen Zugriffen: wiederholte Einreichung,
// Ausweis ersetzen, abgeschlossene Haushaltsjahre, unbestätigte Sperrspalten, PDF-Aufträge
// und Verklemmungen. Ohne PDF-Erzeugung; nur gegen eine isolierte, migrierte Testdatenbank.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { and, asc, eq, inArray } from "drizzle-orm";
import { Client } from "pg";
import { db, pool } from "../lib/db";
import * as s from "../lib/db/schema";
import { absPath } from "../lib/attachments";
import { createBoardFromTemplate } from "../lib/boards";
import { createDraft, createDraftFromCard, hashDraftToken, loadDraft, replaceDraftStudentCard, requireDraft, saveDraft, submittedApplication } from "../lib/application-portal/drafts";
import { retryApplicationPdfs } from "../lib/application-portal/jobs";
import { emptyDraft, type DraftData } from "../lib/application-portal/model";
import { getApplicationSettings, listPortalLocations } from "../lib/application-portal/settings";
import { amendmentGateTx, draftState, submitDraft } from "../lib/application-portal/submission";
import { currentVersion, draftFromVersion, versionItems } from "../lib/application-portal/versions";
import { isDeadlock, withdrawalGate, withdrawApplication } from "../lib/application-portal/withdrawal";
import { submitPublicWorkflow } from "../lib/public-workflow";
import { restoreBoardCard } from "../lib/card-trash";
import { moveToTrash } from "../lib/trash";
import { withFormModule } from "./helpers/form-module";

after(() => pool.end());
// Jede PDF-Erzeugung scheitert sofort: Geprüft wird nur, wie die Aufträge behandelt werden.
process.env.PDF_CHROMIUM_PATH = "/nonexistent/chromium";

const studentCard = (text: string) => new File([Buffer.from(`%PDF-1.4 ${text}`)], "ausweis.pdf", { type: "application/pdf" });
const data = (title: string): DraftData => ({
  ...emptyDraft(),
  applicant: { name: "Erika Muster", email: "erika@example.org" },
  event: { title, date: "", place: "Mensa", participants: null, description: "Ein Abend mit Brettspielen." },
  items: [{ id: "b", label: "Snacks", amountCents: 5000, invoice: false, productName: "", productUrl: "", offers: [], offerReason: "" }],
  invoiceChosen: true, receiptConfirmed: true,
  payee: { holder: "Erika Muster", iban: "DE89370400440532013000", bank: "Testbank", reason: "Einkauf vor Ort" },
});

test("portal submissions survive lost responses, parallel requests and closed fiscal years", { timeout: 240_000 }, () => withFormModule("finance", async () => {
  assert.match(new URL(process.env.DATABASE_URL!).pathname, /^\/orlina_workflows_test_/);
  const suffix = randomUUID();
  const [admin] = await db.insert(s.users).values({ username: `robust-${suffix}`, role: "admin" }).returning();
  const [template] = await db.insert(s.boardTemplates).values({ name: `Robust ${suffix}` }).returning();
  await db.insert(s.boardTemplateStatuses).values([
    { templateId: template.id, name: "Eingegangen", position: 0, allowsAmendment: true, isReceiptTrigger: true },
    { templateId: template.id, name: "Angenommen", position: 1, isLockColumn: true, isReceiptTrigger: true },
    { templateId: template.id, name: "Abgelehnt", position: 2, isLockColumn: true, role: "rejected" },
    { templateId: template.id, name: "Quittungen", position: 3, role: "receipt_target" },
    { templateId: template.id, name: "Bezahlt", position: 4, role: "completed" },
    { templateId: template.id, name: "Verfallen", position: 5, role: "expired" },
    { templateId: template.id, name: "Zurückgezogen", position: 6, role: "withdrawn" },
  ]);
  const boardId = await createBoardFromTemplate(admin.id, `Robust ${suffix}`, null, template.id, { attachmentFields: ["finance_request", "annex_a", "annex_b", "student_card", "receipts"] });
  const statuses = await db.select().from(s.boardStatuses).where(eq(s.boardStatuses.boardId, boardId));
  const status = (name: string) => statuses.find((row) => row.name === name)!.id;
  const [location] = await db.insert(s.locations).values({ name: `Robust ${suffix}`, module: "finance", enabled: true, targetBoardId: boardId, targetStatusId: status("Eingegangen") }).returning();
  const { declarationVersion } = await getApplicationSettings();
  const freshCard = async (id: number) => (await db.select().from(s.cards).where(eq(s.cards.id, id)))[0];
  const prepare = async (title: string) => {
    const token = await createDraft(studentCard(title));
    await saveDraft(token, (await loadDraft(token))!.revision, data(title), location.id);
    const state = await draftState(token);
    assert.deepEqual(state.issues, []);
    return { token, input: { revision: state.draft.revision, dataHash: state.hash, declarationVersion, accepted: true }, cardPath: state.draft.studentCardPath! };
  };
  // Folgearbeit (PDF) wird nur gesammelt: Der Status-Link darf nicht auf sie warten.
  const later: (() => Promise<void>)[] = [];
  const submit = (entry: Awaited<ReturnType<typeof prepare>>) => submitDraft(entry.token, entry.input, (work) => { later.push(work); });
  try {
    // --- Verlorene Antwort: dieselbe Einreichung führt zum selben Antrag ---------------
    const first = await prepare("Spieleabend");
    const submitted = await submit(first);
    assert.equal(later.length, 1, "the PDF is created after the response");
    assert.equal((await currentVersion(submitted.cardId))!.pdfState, "pending");
    assert.deepEqual(await submit(first), submitted, "a repeated submission returns the same status link");
    assert.equal(later.length, 1);
    assert.equal((await db.select().from(s.cards).where(eq(s.cards.boardId, boardId))).length, 1);
    assert.deepEqual(await submittedApplication(first.token), submitted);
    assert.equal(await submittedApplication(randomUUID().replace(/-/g, "")), null);
    assert.equal(await loadDraft(first.token), null);
    await assert.rejects(requireDraft(first.token), /bereits eingereicht/);
    await assert.rejects(saveDraft(first.token, first.input.revision, data("Anders"), location.id), /bereits eingereicht/);
    await assert.rejects(replaceDraftStudentCard(first.token, 0, studentCard("neu"), { data: data("Anders"), locationId: location.id }), /bereits eingereicht/);
    const [marker] = await db.select().from(s.applicationDrafts).where(eq(s.applicationDrafts.tokenHash, hashDraftToken(first.token)));
    assert.deepEqual(marker.data, { submitted: true }, "no personal data stays in the draft");
    assert.deepEqual([marker.studentCardPath, marker.studentCardName, marker.studentCardSha256], [null, null, null]);
    assert.ok(!JSON.stringify(marker).includes(submitted.statusToken), "the status token is not stored a second time");
    // Zwei gleichzeitige Einreichungen desselben Entwurfs ergeben einen Antrag.
    const twice = await prepare("Doppelt");
    const [one, two] = await Promise.all([submit(twice), submit(twice)]);
    assert.deepEqual(one, two);
    // Gelöschter Antrag: der Entwurfslink gibt keinen Status-Link mehr heraus.
    await moveToTrash(admin, "card", one.cardId, "LÖSCHEN");
    assert.equal(await submittedApplication(twice.token), null);

    // --- Speichern nach verlorener Antwort ---------------------------------------------
    const lost = await createDraft(studentCard("verloren"));
    const revision = (await loadDraft(lost))!.revision;
    const saved = await saveDraft(lost, revision, data("Verloren"), location.id);
    assert.equal((await saveDraft(lost, revision, data("Verloren"), location.id)).revision, saved.revision);
    await assert.rejects(saveDraft(lost, revision, data("Anderer Stand"), location.id), /anderen Fenster/);

    // --- Ausweis ersetzen: neue Revision, keine verwaisten Dateien ---------------------
    const before = (await loadDraft(lost))!, shown = { data: data("Verloren"), locationId: location.id };
    const uploads = await Promise.allSettled(["a", "b", "c"].map((name) => replaceDraftStudentCard(lost, before.revision, studentCard(name), shown)));
    const revisions = uploads.flatMap((upload) => upload.status === "fulfilled" ? [upload.value] : []);
    assert.deepEqual(revisions, [before.revision + 1], "only one of three uploads from the same state wins");
    for (const upload of uploads) if (upload.status === "rejected") assert.match(String(upload.reason), /anderen Fenster/);
    // Veraltetes Fenster: kein Ausweis und keine neue Revision, mit der es fremde Angaben überschreiben könnte.
    await assert.rejects(replaceDraftStudentCard(lost, before.revision - 1, studentCard("alt"), shown), /anderen Fenster/);
    // Verlorene Antwort: dieselbe Datei erneut ergibt dieselbe Revision.
    const winner = ["a", "b", "c"][uploads.findIndex((upload) => upload.status === "fulfilled")];
    assert.equal(await replaceDraftStudentCard(lost, before.revision, studentCard(winner), shown), revisions[0]);
    // Dieselbe Datei aus einem Fenster, das inzwischen geänderte Angaben noch nicht kennt, ist keine Wiederholung.
    await assert.rejects(replaceDraftStudentCard(lost, before.revision, studentCard(winner), { data: data("Älterer Stand"), locationId: location.id }), /anderen Fenster/);
    const replaced = (await loadDraft(lost))!;
    assert.equal(existsSync(absPath(before.studentCardPath!)), false);
    assert.equal(existsSync(absPath(replaced.studentCardPath!)), true);
    assert.ok((await saveDraft(lost, Math.max(...revisions), data("Danach"), location.id)).revision > replaced.revision, "autosave continues with the returned revision");

    // --- Unbestätigte Sperrspalte: eine Quittung dreht die Entscheidung nicht zurück ---
    await db.update(s.cards).set({ statusId: status("Abgelehnt") }).where(eq(s.cards.id, submitted.cardId));
    assert.equal((await freshCard(submitted.cardId)).publicStatusId, status("Eingegangen"));
    assert.deepEqual(await submitPublicWorkflow(submitted.cardId, "receipt"), { boardId, target: null });
    assert.equal((await freshCard(submitted.cardId)).statusId, status("Abgelehnt"));
    await db.update(s.cards).set({ statusId: status("Eingegangen") }).where(eq(s.cards.id, submitted.cardId));
    assert.equal((await submitPublicWorkflow(submitted.cardId, "receipt")).target, status("Quittungen"));
    await db.update(s.cards).set({ statusId: status("Eingegangen") }).where(eq(s.cards.id, submitted.cardId));

    // --- Dauerhaft scheiternde PDF-Aufträge halten neue nicht auf ----------------------
    const jobs = () => db.select().from(s.applicationPdfJobs).orderBy(asc(s.applicationPdfJobs.createdAt), asc(s.applicationPdfJobs.versionId));
    const [stuck, waiting] = await jobs();
    // Der zweite Antrag liegt im Papierkorb: Sein Auftrag ruht bis zur Wiederherstellung.
    await db.update(s.applicationPdfJobs).set({ lastAttemptAt: new Date() }).where(eq(s.applicationPdfJobs.versionId, stuck.versionId));
    assert.equal(await retryApplicationPdfs(), 0);
    assert.equal((await jobs())[1].attempts, 0, "a job of a trashed card rests");
    const [trashed] = await db.select().from(s.trashEntries).where(and(eq(s.trashEntries.kind, "card"), eq(s.trashEntries.entityId, one.cardId), eq(s.trashEntries.state, "trashed")));
    await restoreBoardCard(admin, boardId, trashed.id, "WIEDERHERSTELLEN");
    await db.update(s.applicationPdfJobs).set({ attempts: 9, lastAttemptAt: new Date(Date.now() - 3_600_000) }).where(eq(s.applicationPdfJobs.versionId, stuck.versionId));
    assert.equal(await retryApplicationPdfs(1), 0);
    const attempts = async () => (await jobs()).map((job) => [job.versionId, job.attempts]);
    assert.deepEqual(await attempts(), [[stuck.versionId, 9], [waiting.versionId, 1]], "the untried job comes first");
    assert.equal(await retryApplicationPdfs(1), 0);
    assert.deepEqual(await attempts(), [[stuck.versionId, 10], [waiting.versionId, 1]]);

    // --- Verklemmung beim Rückzug --------------------------------------------------------
    assert.equal(isDeadlock(Object.assign(new Error("x"), { code: "40P01" })), true);
    assert.equal(isDeadlock(new Error("Failed query", { cause: Object.assign(new Error("x"), { code: "40P01" }) })), true);
    assert.equal(isDeadlock(Object.assign(new Error("x"), { code: "23505" })), false);
    assert.equal(isDeadlock(null), false);
    // Die Sitzungsplanung sperrt erst die Sitzung und dann die Karte, der Rückzug umgekehrt.
    const withdrawn = await submit(await prepare("Rückzug"));
    const [area] = await db.insert(s.meetingAreas).values({ name: `Robust ${suffix}`, ownerId: admin.id }).returning();
    const [meeting] = await db.insert(s.meetings).values({ areaId: area.id, ownerId: admin.id, title: "Sitzung" }).returning();
    const [root] = await db.insert(s.meetingTopics).values({ meetingId: meeting.id, title: "Finanzanträge", isFinanceTopic: true, state: "scheduled" }).returning();
    const [topic] = await db.insert(s.meetingTopics).values({ meetingId: meeting.id, parentId: root.id, title: "Finanzantrag", isFinanceItem: true, financeCardId: withdrawn.cardId, state: "scheduled" }).returning();
    const planner = new Client({ connectionString: process.env.DATABASE_URL });
    await planner.connect();
    try {
      await planner.query("begin");
      await planner.query("select id from meetings where id = $1 for update", [meeting.id]);
      const withdrawing = withdrawApplication(withdrawn.statusToken, { reason: "Termin entfällt", accepted: true });
      // Warten, bis der Rückzug die Karte hält und an der Sitzung hängt; er bemerkt die Verklemmung dann zuerst.
      for (let tries = 0; tries < 200; tries++) {
        // Nicht über `planner`: Innerhalb einer Transaktion bleibt pg_stat_activity auf dem ersten Stand stehen.
        const { rows } = await pool.query("select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and pid <> pg_backend_pid()");
        if (rows.length) break;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      await planner.query("select id from cards where id = $1 for update", [withdrawn.cardId]);
      await planner.query("commit");
      await withdrawing;
    } finally { await planner.end(); }
    assert.ok((await freshCard(withdrawn.cardId)).withdrawnAt);
    assert.equal((await db.select().from(s.meetingTopics).where(eq(s.meetingTopics.id, topic.id)))[0].state, "withdrawn");

    // --- Abgeschlossenes Haushaltsjahr ---------------------------------------------------
    const open = await prepare("Zu spät");
    const version = (await currentVersion(submitted.cardId))!;
    const replacementToken = await createDraftFromCard(submitted.cardId, "replacement", draftFromVersion(version, await versionItems(version.id)), location.id);
    assert.ok((await listPortalLocations()).some((row) => row.id === location.id));
    await db.update(s.boards).set({ closedAt: new Date() }).where(eq(s.boards.id, boardId));
    assert.ok(!(await listPortalLocations()).some((row) => row.id === location.id), "closed boards are not offered");
    await assert.rejects(submit(open), /vervollständigen|nimmt gerade keine Anträge an/);
    assert.ok(await loadDraft(open.token), "the draft stays available");
    assert.ok(await loadDraft(replacementToken));
    const card = await freshCard(submitted.cardId);
    const [closed] = await db.select().from(s.boards).where(eq(s.boards.id, boardId));
    const amendment = await amendmentGateTx(db, card, closed), withdrawal = await withdrawalGate(card);
    assert.ok(!amendment.allowed && /abgeschlossen/.test(amendment.reason));
    assert.ok(!withdrawal.allowed && /abgeschlossen/.test(withdrawal.reason));
    await assert.rejects(withdrawApplication(submitted.statusToken, { reason: "", accepted: true }), /abgeschlossen/);
  } finally {
    await db.update(s.locations).set({ enabled: false }).where(eq(s.locations.id, location.id));
    await db.delete(s.applicationDrafts).where(inArray(s.applicationDrafts.clientHash, ["local"]));
  }
}));
