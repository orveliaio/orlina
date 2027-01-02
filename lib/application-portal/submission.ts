// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

// Verbindliche Einreichung eines Entwurfs (docs/ANTRAGSPORTAL_PLAN.md, Phasen 5 und 8):
// neuer Antrag, neue Fassung (Änderung) oder neuer Antrag mit Rückzug des alten
// (Neu stellen). Dateien werden vor der Transaktion geschrieben, das PDF nach dem Commit.
import { counted } from "@/lib/plural";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { and, asc, eq, inArray, max, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import {
  applicationDrafts, applicationFormModules, applicationItems, cardBudgetPlans, type ApplicationItem, applicationPdfJobs, applicationReplacements, applicationVersions, attachments, boards, cardActivity, cards, locations,
  type ApplicationDraft, type Board, type Card,
} from "@/lib/db/schema";
import { absPath, deleteStoredFile, saveAntragBuffer, slotFileName } from "@/lib/attachments";
import { assignCardNumberTx } from "@/lib/numbering";
import { generateToken, isTokenConflict } from "@/lib/token";
import { queueConfirmation } from "@/lib/email";
import { activeRows } from "@/lib/trash-visibility";
import { stageAttachmentTrash } from "@/lib/attachment-trash";
import { cardFileFields, knownFileSha, logFileEvent, prehashStoredFiles, PUBLIC_ACTOR } from "@/lib/file-audit";
import { applyTriggerAssignments } from "@/lib/trigger-assignments";
import { amendmentStatusIds, applicationRoleIssues, boardRoleIssues, loadRoleStatuses } from "@/lib/application-board-roles";
import { DraftError, closeDraftTx, removeDraftStudentCard, requireDraft, submittedApplication } from "@/lib/application-portal/drafts";
import { MAX_VERSIONS, blockingIssues, declarationParagraphs, normalizeDraft, sanitizeDraftForSubmission, totals, withoutHiddenOffers, type DraftData } from "@/lib/application-portal/model";
import { getApplicationSettings, listPortalLocations, type PortalLocation } from "@/lib/application-portal/settings";
import { processApplicationPdf } from "@/lib/application-portal/jobs";
import { renderApplicationPdf } from "@/lib/application-portal/pdf";
import { getReceiptBranding } from "@/lib/receipt-branding";
import { publicBaseUrl } from "@/lib/public-api";
import { currentVersion, versionItems } from "@/lib/application-portal/versions";
import { carryOverAllocations } from "@/lib/application-portal/item-plan";
import { carryOverReceiptItemsTx } from "@/lib/application-portal/receipt-items";
import { isDeadlock, withdrawCardTx } from "@/lib/application-portal/withdrawal";
import { cardPlanYear, closedAccountYear } from "@/lib/finance-accounts";
import { logUnexpected } from "@/lib/reports/errors";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
export class SubmissionError extends Error {}

/** Fingerabdruck des Entwurfsstands: Vorschau und Einreichung müssen übereinstimmen. */
export function draftDataHash(data: DraftData, locationId: number | null, studentCardSha: string | null): string {
  return createHash("sha256").update(JSON.stringify({ v: 1, locationId, studentCardSha, data: normalizeDraft(data) })).digest("hex");
}

export type DraftState = {
  draft: ApplicationDraft;
  data: DraftData;
  location: PortalLocation | null;
  locations: PortalLocation[];
  issues: ReturnType<typeof blockingIssues>;
  thresholdCents: number;
  hash: string;
};

/** Entwurf samt Standort und Prüfung laden (Assistent, Vorschau, Einreichung). */
export async function draftState(token: string): Promise<DraftState> {
  const draft = await requireDraft(token);
  const data = normalizeDraft(draft.data);
  let locations = await listPortalLocations();
  // Eine neue Fassung bleibt beim Gremium (Board) des Antrags: Nur dessen Standorte sind
  // wählbar, sonst trüge das gesiegelte PDF Standort und Briefkopf eines fremden Gremiums.
  if (draft.mode === "amendment" && draft.sourceCardId != null) {
    const [source] = await db.select({ boardId: cards.boardId }).from(cards).where(and(activeRows.cards, eq(cards.id, draft.sourceCardId)));
    locations = source ? locations.filter((row) => row.boardId === source.boardId) : [];
  }
  const location = locations.find((row) => row.id === draft.locationId) ?? null;
  const thresholdCents = location?.thresholdCents ?? 3000;
  const issues = blockingIssues(data, { hasStudentCard: !!draft.studentCardPath, locationValid: !!location, thresholdCents });
  return { draft, data, location, locations, issues, thresholdCents, hash: draftDataHash(data, draft.locationId, draft.studentCardSha256) };
}

/** Vorschau des Antrags-PDFs (Wasserzeichen „Entwurf“), nur bei vollständigem Entwurf. */
export async function previewDraftPdf(token: string): Promise<Uint8Array> {
  const state = await draftState(token);
  const data = withoutHiddenOffers(sanitizeDraftForSubmission(state.data), state.thresholdCents);
  const sanitizedIssues = blockingIssues(data, { hasStudentCard: !!state.draft.studentCardPath, locationValid: !!state.location, thresholdCents: state.thresholdCents });
  if (state.issues.length || sanitizedIssues.length) throw new SubmissionError("Bitte zuerst alle Angaben vervollständigen.");
  const settings = await getApplicationSettings();
  const hasReceipts = data.items.some((item) => !item.invoice);
  // Eine Änderung trägt schon in der Vorschau Antragsnummer und Fassung des eingereichten PDFs.
  const amended = state.draft.mode === "amendment" ? state.draft.sourceCardId : null;
  const [card] = amended != null ? await db.select({ number: cards.number }).from(cards).where(and(activeRows.cards, eq(cards.id, amended))) : [];
  const previous = amended != null ? await currentVersion(amended) : undefined;
  return renderApplicationPdf({
    preview: true, number: card?.number ?? null, version: (previous?.version ?? 0) + 1, submittedAt: null, locationName: state.location?.name ?? "",
    applicant: data.applicant, event: data.event,
    items: pdfItems(data), payee: hasReceipts ? data.payee : null,
    declaration: declarationParagraphs(settings.declarationText, hasReceipts), declarationVersion: settings.declarationVersion,
    studentCard: state.draft.studentCardName && state.draft.studentCardSha256 ? { name: state.draft.studentCardName, sha256: state.draft.studentCardSha256 } : null,
    sealFingerprint: null, verifyUrl: `${publicBaseUrl()}/antragssiegel`,
    supersedes: previous ? { version: previous.version, submittedAt: previous.submittedAt, sha256: previous.pdfSha256 } : null,
    branding: await getReceiptBranding(state.location ? { kind: "location", id: state.location.id } : undefined),
  });
}

function pdfItems(data: DraftData) {
  return data.items.map((item, position) => ({
    position, annex: item.invoice ? "A" as const : "B" as const, label: item.label.trim(), productName: item.invoice && item.productName.trim() ? item.productName.trim() : null,
    requestedCents: item.amountCents ?? 0, productUrl: item.invoice ? item.productUrl : null,
    offers: item.invoice ? item.offers.filter((offer) => offer.url && offer.priceCents != null).map((offer) => ({ url: offer.url, priceCents: offer.priceCents! })) : [],
    offerReason: item.invoice && item.offerReason.trim() ? item.offerReason.trim() : null,
  }));
}

function payloadFor(data: DraftData, location: PortalLocation, draft: ApplicationDraft) {
  const hasReceipts = data.items.some((item) => !item.invoice);
  return {
    locationId: location.id, locationName: location.name,
    applicant: { name: data.applicant.name.trim(), email: data.applicant.email.trim() },
    event: { ...data.event, title: data.event.title.trim(), place: data.event.place.trim(), description: data.event.description.trim() },
    payee: hasReceipts ? { holder: data.payee.holder.trim(), iban: data.payee.iban, bank: data.payee.bank.trim(), reason: data.payee.reason.trim() } : null,
    studentCard: draft.studentCardName && draft.studentCardSha256 ? { name: draft.studentCardName, sha256: draft.studentCardSha256 } : null,
  };
}

async function insertVersionTx(tx: Tx, cardId: number, version: number, data: DraftData, location: PortalLocation, draft: ApplicationDraft, settings: { declarationText: string; declarationVersion: number }, hash: string) {
  const [row] = await tx.insert(applicationVersions).values({
    cardId, version, payload: payloadFor(data, location, draft), declarationText: settings.declarationText, declarationVersion: settings.declarationVersion,
    clientHash: draft.clientHash, dataHash: hash,
  }).returning({ id: applicationVersions.id });
  const items = pdfItems(data);
  await tx.insert(applicationItems).values(items.map((item) => ({ cardId, versionId: row.id, position: item.position, annex: item.annex, label: item.label, productName: item.productName, requestedCents: item.requestedCents, productUrl: item.productUrl, offers: item.offers, offerReason: item.offerReason })));
  await tx.insert(applicationPdfJobs).values({ versionId: row.id, cardId });
  return row.id;
}

/**
 * Haushaltstitel je Position auf die neue Fassung übertragen (gleiche Anlage, Bezeichnung
 * und Produktname); nicht zuordenbare Positionszeilen entfallen. Neue Revision, damit
 * offene Entwürfe der alten Positionen nicht mehr gespeichert werden können.
 */
async function carryOverItemPlanTx(tx: Tx, cardId: number, oldItems: ApplicationItem[], newItems: ApplicationItem[]) {
  const [plan] = await tx.select().from(cardBudgetPlans).where(eq(cardBudgetPlans.cardId, cardId));
  if (!plan || !plan.allocations.some((row) => row.itemId != null)) return;
  const accountIds = [...new Set(plan.allocations.filter((row) => row.itemId != null && row.accountId != null).map((row) => row.accountId!))];
  if (accountIds.length) {
    const planYear = await cardPlanYear(cardId, tx);
    if (await closedAccountYear(accountIds, planYear, tx)) {
      throw new SubmissionError(`Das Haushaltsjahr ${planYear} ist für mindestens ein eingeplantes Konto bereits abgeschlossen. Änderungen sind nicht mehr möglich.`);
    }
  }
  const next = carryOverAllocations(plan.allocations, oldItems, newItems);
  await tx.update(cardBudgetPlans).set({ allocations: next, revision: plan.revision + 1 }).where(eq(cardBudgetPlans.cardId, cardId));
  const carried = next.filter((row) => row.itemId != null).length, dropped = plan.allocations.filter((row) => row.itemId != null).length - carried;
  await tx.insert(cardActivity).values({ cardId, userId: null, type: "budget_plan", detail: `Haushaltstitel-Einplanung an neue Fassung angepasst: ${counted(carried, "Position", "Positionen")} übernommen${dropped ? `, ${dropped} entfallen (Position nicht mehr enthalten oder geändert)` : ""}.` });
}

type Prepared = { studentCard: Awaited<ReturnType<typeof saveAntragBuffer>> | null };

async function createCardTx(tx: Tx, cardId: number, token: string, data: DraftData, location: PortalLocation, routing: { board: Board; statusId: number }, prepared: Prepared, draft: ApplicationDraft, settings: { declarationText: string; declarationVersion: number }, hash: string, detail: string) {
  const [position] = await tx.select({ value: max(cards.position) }).from(cards).where(and(activeRows.cards, eq(cards.boardId, routing.board.id), eq(cards.statusId, routing.statusId)));
  await tx.insert(cards).values({
    id: cardId, boardId: routing.board.id, statusId: routing.statusId, locationId: location.id, title: data.event.title.trim(), applicant: data.applicant.name.trim(),
    submitterEmail: data.applicant.email.trim(), requestedAmount: totals(data).total, eventDate: data.event.date || null, token, position: (position?.value ?? -1) + 1,
  });
  await tx.insert(cardActivity).values({ cardId, userId: null, type: "created", detail });
  const number = await assignCardNumberTx(tx, routing.board.id, cardId);
  if (prepared.studentCard) {
    const [file] = await tx.insert(attachments).values({ cardId, kind: "student_card", filename: slotFileName("student_card", prepared.studentCard.filename, number), path: prepared.studentCard.relPath, mime: prepared.studentCard.mime, size: prepared.studentCard.size }).returning();
    await logFileEvent(tx, { ...cardFileFields(file), action: "upload", actor: PUBLIC_ACTOR, boardId: routing.board.id, sha256: prepared.studentCard.sha256, details: { source: "portal", originalFilename: prepared.studentCard.filename } });
  }
  const versionId = await insertVersionTx(tx, cardId, 1, data, location, draft, settings, hash);
  const [card] = await tx.select({ createdAt: cards.createdAt }).from(cards).where(eq(cards.id, cardId));
  await queueConfirmation(tx, "application", routing.board.id, data.applicant.email.trim(), { receiptScope: { kind: "location", id: location.id }, title: data.event.title.trim(), applicant: data.applicant.name.trim(), number, statusLink: token, receivedAt: card.createdAt.toISOString() });
  return { versionId, number };
}

async function copyDraftStudentCard(draft: ApplicationDraft, cardId: number) {
  if (!draft.studentCardPath || !draft.studentCardName || !draft.studentCardMime) return null;
  const bytes = await readFile(absPath(draft.studentCardPath));
  return saveAntragBuffer(cardId, draft.studentCardName, bytes, draft.studentCardMime);
}

export type SubmitInput = { revision: number; dataHash: string; declarationVersion: number; accepted: boolean };

/** Folgearbeit nach dem Commit; ein Fehler darf die gespeicherte Einreichung nicht als gescheitert erscheinen lassen. */
async function followUp(work: () => Promise<unknown>) {
  try { await work(); } catch (error) { logUnexpected("application-portal/after-submit", error); }
}

/**
 * Verbindliche Einreichung. Liefert den Status-Token des (neuen bzw. geänderten) Antrags,
 * auch bei einer Wiederholung nach verlorener Antwort. `afterCommit` führt die Folgearbeit
 * (PDF, Trigger, Aufräumen) aus: im Request erst nach der Antwort, sonst sofort.
 */
export async function submitDraft(token: string, input: SubmitInput, afterCommit: (work: () => Promise<void>) => void | Promise<void> = (work) => work()): Promise<{ statusToken: string; cardId: number }> {
  const submitted = await submittedApplication(token);
  if (submitted) return submitted;
  const state = await draftState(token);
  const { draft, location } = state;
  const data = withoutHiddenOffers(sanitizeDraftForSubmission(state.data), state.thresholdCents);
  const sanitizedIssues = blockingIssues(data, { hasStudentCard: !!draft.studentCardPath, locationValid: !!location, thresholdCents: state.thresholdCents });
  if (!input.accepted) throw new SubmissionError("Bitte bestätige die Richtigkeit deiner Angaben.");
  if (draft.revision !== input.revision || state.hash !== input.dataHash) throw new SubmissionError("Deine Angaben haben sich seit der Prüfung geändert. Bitte prüfe den Antrag erneut.");
  if (state.issues.length || sanitizedIssues.length || !location || !data.event.title || !data.applicant.name) throw new SubmissionError("Bitte zuerst alle Angaben vervollständigen.");
  const settings = await getApplicationSettings();
  if (settings.declarationVersion !== input.declarationVersion) throw new SubmissionError("Der Erklärungstext wurde inzwischen aktualisiert. Bitte lies ihn erneut und bestätige ihn.");
  let result: Awaited<ReturnType<typeof submitNew | typeof submitAmendment>>;
  try { result = draft.mode === "amendment" ? await submitAmendment(draft, data, location, settings, state.hash) : await submitNew(draft, data, location, settings, state.hash); }
  catch (error) {
    // Eine gleichzeitige Einreichung desselben Entwurfs war schneller: gleicher Antrag, gleicher Status-Link.
    const parallel = await submittedApplication(token);
    if (parallel) return parallel;
    throw error;
  }
  const { cardId, statusToken, versionId, resubmitted } = result;
  await afterCommit(async () => {
    await followUp(() => removeDraftStudentCard(draft));
    if (resubmitted) await followUp(() => applyTriggerAssignments(cardId, ["resubmit"]));
    await followUp(() => processApplicationPdf(versionId));
  });
  return { statusToken, cardId };
}

/**
 * Hält den Modulstand bis zum Commit fest. Der Modulwechsel sperrt dieselbe Zeile: Ohne diese Sperre konnte eine
 * gerade laufende Einreichung noch durchgehen, nachdem das Modul bereits deaktiviert war. Wie im bisherigen
 * Formular (`submitPublicApplication`) vor Board, Standort und Karte.
 */
async function lockApplicationModule(tx: Parameters<Parameters<typeof db.transaction>[0]>[0]) {
  await tx.select({ id: applicationFormModules.id }).from(applicationFormModules).where(eq(applicationFormModules.id, 1)).for("share");
}

async function submitNew(draft: ApplicationDraft, data: DraftData, location: PortalLocation, settings: { declarationText: string; declarationVersion: number }, hash: string) {
  const reserved = await db.execute(sql`SELECT nextval(pg_get_serial_sequence('cards','id'))::integer AS id`);
  const cardId = Number(reserved.rows[0].id);
  const prepared: Prepared = { studentCard: await copyDraftStudentCard(draft, cardId) };
  try {
    for (let attempt = 0; ; attempt++) {
      const statusToken = generateToken();
      try {
        const outcome = await db.transaction(async (tx) => {
          const [fresh] = await tx.select({ id: applicationDrafts.id }).from(applicationDrafts).where(and(eq(applicationDrafts.id, draft.id), eq(applicationDrafts.revision, draft.revision))).for("update");
          if (!fresh) throw new SubmissionError("Dieser Entwurf wurde inzwischen geändert oder bereits eingereicht.");
          await lockApplicationModule(tx);
          // Konsistente Sperrreihenfolge: boards (aufsteigend) → locations → cards (wie Admin-Routing & public-application-submission).
          let oldBoardId: number | null = null;
          if (draft.mode === "replacement") {
            if (draft.sourceCardId == null) throw new SubmissionError("Der ursprüngliche Antrag ist nicht verfügbar.");
            const [oldMeta] = await tx.select({ boardId: cards.boardId }).from(cards).where(and(activeRows.cards, eq(cards.id, draft.sourceCardId)));
            if (!oldMeta) throw new SubmissionError("Der ursprüngliche Antrag ist nicht mehr verfügbar.");
            oldBoardId = oldMeta.boardId;
          }
          const [peekRoute] = await tx.select({ boardId: locations.targetBoardId }).from(locations).where(and(activeRows.locations, eq(locations.id, location.id)));
          const lockBoardIds = [...new Set([oldBoardId, peekRoute?.boardId].filter((id): id is number => id != null))].sort((a, b) => a - b);
          const lockedBoards = new Map((lockBoardIds.length ? await tx.select().from(boards).where(and(activeRows.boards, inArray(boards.id, lockBoardIds))).orderBy(asc(boards.id)).for("share") : []).map((b) => [b.id, b]));
          const [route] = await tx.select({ boardId: locations.targetBoardId, statusId: locations.targetStatusId, enabled: locations.enabled }).from(locations).where(and(activeRows.locations, eq(locations.id, location.id))).for("share");
          const targetBoard = route?.boardId != null ? lockedBoards.get(route.boardId) : undefined;
          const current = (await listPortalLocations(tx)).find((row) => row.id === location.id);
          if (!route?.enabled || route.boardId !== peekRoute?.boardId || !route.statusId || !targetBoard || targetBoard.closedAt || !current || current.boardId !== targetBoard.id) {
            throw new SubmissionError("Der gewählte Standort nimmt gerade keine Anträge an. Bitte wähle einen anderen Standort.");
          }
          const routing = { board: targetBoard, statusId: route.statusId };
          let replaced: Card | null = null;
          if (draft.mode === "replacement") {
            const [old] = await tx.select().from(cards).where(and(activeRows.cards, eq(cards.id, draft.sourceCardId!))).for("update");
            if (!old) throw new SubmissionError("Der ursprüngliche Antrag ist nicht mehr verfügbar.");
            if (old.boardId !== oldBoardId) throw new SubmissionError("Dein ursprünglicher Antrag wird gerade bearbeitet. Bitte versuche es erneut.");
            if (old.lockedAt) throw new SubmissionError("Dein ursprünglicher Antrag wurde inzwischen entschieden und kann nicht mehr zurückgezogen werden. Bitte wende dich an das Gremium. Dein Entwurf bleibt erhalten.");
            if (old.withdrawnAt) throw new SubmissionError("Dein ursprünglicher Antrag wurde bereits zurückgezogen. Dein Entwurf bleibt erhalten.");
            const oldBoard = lockedBoards.get(old.boardId);
            if (!oldBoard?.isApplicationBoard) throw new SubmissionError("Der ursprüngliche Antrag kann nicht über das Portal zurückgezogen werden.");
            if (oldBoard.closedAt) throw new SubmissionError("Das Haushaltsjahr deines ursprünglichen Antrags ist abgeschlossen; er kann nicht mehr zurückgezogen werden. Bitte wende dich an das Gremium. Dein Entwurf bleibt erhalten.");
            if ((await boardRoleIssues(oldBoard, tx)).length) throw new SubmissionError("Dein ursprünglicher Antrag kann derzeit nicht zurückgezogen werden. Bitte wende dich an das Gremium. Dein Entwurf bleibt erhalten.");
            replaced = old;
          }
          const { versionId, number } = await createCardTx(tx, cardId, statusToken, data, location, routing, prepared, draft, settings, hash, replaced ? `Antrag über das Antragsportal eingereicht (ersetzt Antrag ${replaced.number ?? `#${replaced.id}`})` : "Antrag über das Antragsportal eingereicht");
          if (replaced) {
            await withdrawCardTx(tx, replaced, { reason: `Ersetzt durch Antrag ${number ?? `#${cardId}`}`, source: "replacement" });
            await tx.insert(applicationReplacements).values({ oldCardId: replaced.id, newCardId: cardId });
          }
          await closeDraftTx(tx, draft.id, cardId);
          return { versionId, replacedCardId: replaced?.id ?? null };
        });
        return { statusToken, cardId, versionId: outcome.versionId, replacedCardId: outcome.replacedCardId, resubmitted: false };
      } catch (error) {
        if ((isTokenConflict(error) || isDeadlock(error)) && attempt < 3) continue;
        throw error;
      }
    }
  } catch (error) {
    if (prepared.studentCard) await deleteStoredFile(prepared.studentCard.relPath);
    throw error;
  }
}

async function submitAmendment(draft: ApplicationDraft, data: DraftData, location: PortalLocation, settings: { declarationText: string; declarationVersion: number }, hash: string) {
  if (draft.sourceCardId == null) throw new SubmissionError("Der Antrag ist nicht verfügbar.");
  const cardId = draft.sourceCardId;
  const [existingCard] = await db.select().from(attachments).where(and(eq(attachments.cardId, cardId), eq(attachments.kind, "student_card")));
  const existingSha = existingCard ? await readFile(absPath(existingCard.path)).then((bytes) => createHash("sha256").update(bytes).digest("hex")).catch(() => null) : null;
  const replaceStudentCard = !!draft.studentCardSha256 && draft.studentCardSha256 !== existingSha;
  // Prüfsumme des abzulösenden Antrags-PDF außerhalb der Sperren (Protokoll, sonst Platte).
  const preVersion = await currentVersion(cardId);
  const [prePdf] = preVersion?.pdfAttachmentId != null ? await db.select({ id: attachments.id, path: attachments.path }).from(attachments).where(eq(attachments.id, preVersion.pdfAttachmentId)) : [];
  const hashes = await prehashStoredFiles(prePdf ? [{ fileTable: "attachments", fileId: prePdf.id, path: prePdf.path }] : []);
  const prepared: Prepared = { studentCard: replaceStudentCard ? await copyDraftStudentCard(draft, cardId) : null };
  try {
    const outcome = await db.transaction(async (tx) => {
      const [fresh] = await tx.select({ id: applicationDrafts.id }).from(applicationDrafts).where(and(eq(applicationDrafts.id, draft.id), eq(applicationDrafts.revision, draft.revision))).for("update");
      if (!fresh) throw new SubmissionError("Dieser Entwurf wurde inzwischen geändert oder bereits eingereicht.");
      await lockApplicationModule(tx);
      await tx.execute(sql`SELECT pg_advisory_xact_lock(${0x41504c}, ${cardId})`);
      // Erst das Board, dann Standort und Karte sperren (wie in submitNew).
      const [identity] = await tx.select({ boardId: cards.boardId }).from(cards).where(and(activeRows.cards, eq(cards.id, cardId)));
      const [board] = identity ? await tx.select().from(boards).where(and(activeRows.boards, eq(boards.id, identity.boardId))).for("share") : [];
      const [route] = await tx.select({ boardId: locations.targetBoardId, enabled: locations.enabled }).from(locations).where(and(activeRows.locations, eq(locations.id, location.id))).for("share");
      const [card] = await tx.select().from(cards).where(and(activeRows.cards, eq(cards.id, cardId))).for("update");
      if (!card || !board) throw new SubmissionError("Der Antrag ist nicht mehr verfügbar.");
      if (card.boardId !== board.id) throw new SubmissionError("Dein Antrag wird gerade bearbeitet. Bitte lade die Seite neu und versuche es erneut.");
      const gate = await amendmentGateTx(tx, card, board);
      if (!gate.allowed) throw new SubmissionError(gate.reason);
      const liveLocation = (await listPortalLocations(tx)).find((row) => row.id === location.id);
      if (!route?.enabled || route.boardId !== card.boardId || !liveLocation || liveLocation.boardId !== card.boardId) {
        throw new SubmissionError("Der gewählte Standort nimmt für dieses Gremium gerade keine Änderungen an. Bitte wähle einen gültigen Standort.");
      }
      const current = await currentVersion(cardId, tx);
      if (!current) throw new SubmissionError("Für diesen Antrag gibt es keine Fassung aus dem Antragsportal.");
      const now = new Date();
      await tx.update(applicationVersions).set({ supersededAt: now }).where(eq(applicationVersions.id, current.id));
      if (current.pdfAttachmentId != null) {
        const [reclassified] = await tx.update(attachments).set({ kind: "previous_version" }).where(and(eq(attachments.id, current.pdfAttachmentId), eq(attachments.kind, "finance_request"))).returning();
        if (reclassified) await logFileEvent(tx, { ...cardFileFields(reclassified), action: "reclassify", actor: PUBLIC_ACTOR, boardId: card.boardId,
          sha256: await knownFileSha(tx, "attachments", reclassified.id, reclassified.path, hashes), details: { source: "portal", kindBefore: "finance_request", kindAfter: "previous_version", version: current.version } });
      }
      const oldItems = await versionItems(current.id, tx);
      const versionId = await insertVersionTx(tx, cardId, current.version + 1, data, location, draft, settings, hash);
      const newItems = await versionItems(versionId, tx);
      await carryOverItemPlanTx(tx, cardId, oldItems, newItems);
      await carryOverReceiptItemsTx(tx, cardId, oldItems, newItems);
      const inResubmit = board.resubmitStatusId === card.statusId;
      await tx.update(cards).set({ locationId: location.id, title: data.event.title.trim(), applicant: data.applicant.name.trim(), submitterEmail: data.applicant.email.trim(), requestedAmount: totals(data).total, eventDate: data.event.date || null, amendedAt: now, amendmentSeenAt: null, updatedAt: now, ...(inResubmit ? { resubmittedAt: now } : {}) }).where(eq(cards.id, cardId));
      if (prepared.studentCard) {
        // Aktuellen Studierendenausweis erst unter Kartensperre ermitteln (kann seit Vorprüfung intern ergänzt/ersetzt worden sein).
        const [liveCard] = await tx.select().from(attachments).where(and(activeRows.attachments, eq(attachments.cardId, cardId), eq(attachments.kind, "student_card"))).for("update");
        const before = liveCard ? { fileId: liveCard.id, filename: liveCard.filename, size: liveCard.size, mime: liveCard.mime, sha256: liveCard.id === existingCard?.id ? existingSha : await knownFileSha(tx, "attachments", liveCard.id, liveCard.path) } : null;
        const trashEntryId = liveCard ? await stageAttachmentTrash(tx, cardId, liveCard.id, null, { audit: false }) : null;
        const [file] = await tx.insert(attachments).values({ cardId, kind: "student_card", filename: slotFileName("student_card", prepared.studentCard.filename, card.number), path: prepared.studentCard.relPath, mime: prepared.studentCard.mime, size: prepared.studentCard.size }).returning();
        await logFileEvent(tx, { ...cardFileFields(file), action: before ? "replace" : "upload", actor: PUBLIC_ACTOR, boardId: card.boardId, sha256: prepared.studentCard.sha256,
          details: { source: "portal", originalFilename: prepared.studentCard.filename, ...(before ? { before: { ...before, trashEntryId } } : {}) } });
      }
      await tx.insert(cardActivity).values({ cardId, userId: null, type: "amendment", detail: `Neue Fassung ${current.version + 1} über den Status-Link eingereicht` });
      await closeDraftTx(tx, draft.id, cardId);
      return { versionId, statusToken: card.token, resubmitted: inResubmit };
    });
    return { ...outcome, cardId, replacedCardId: null as number | null };
  } catch (error) {
    if (prepared.studentCard) await deleteStoredFile(prepared.studentCard.relPath);
    throw error;
  }
}

/** Darf für diese Karte eine neue Fassung eingereicht werden? */
export async function amendmentGateTx(tx: Pick<typeof db, "select">, card: Pick<Card, "id" | "boardId" | "statusId" | "lockedAt" | "withdrawnAt" | "deletedAt">, board: Board | undefined): Promise<{ allowed: true } | { allowed: false; reason: string }> {
  if (!board || !board.isApplicationBoard) return { allowed: false, reason: "Für diesen Antrag ist keine Änderung möglich." };
  if (board.closedAt) return { allowed: false, reason: "Das Haushaltsjahr deines Antrags ist abgeschlossen. Änderungen sind nicht mehr möglich." };
  if (card.lockedAt) return { allowed: false, reason: "Über deinen Antrag wurde bereits entschieden. Änderungen sind nicht mehr möglich." };
  if (card.withdrawnAt) return { allowed: false, reason: "Dein Antrag wurde zurückgezogen." };
  const statuses = await loadRoleStatuses(board.id, tx);
  if (applicationRoleIssues(board, statuses).length) return { allowed: false, reason: "Änderungen sind für diesen Antrag derzeit nicht möglich." };
  if (!amendmentStatusIds(board, statuses).includes(card.statusId)) return { allowed: false, reason: "Dein Antrag wird bereits vom Gremium bearbeitet. Du kannst ihn nur noch zurückziehen und einen neuen Antrag stellen." };
  const [count] = await tx.select({ value: sql<number>`count(*)::int` }).from(applicationVersions).where(eq(applicationVersions.cardId, card.id));
  if ((count?.value ?? 0) >= MAX_VERSIONS) return { allowed: false, reason: `Ein Antrag kann höchstens ${MAX_VERSIONS} Fassungen haben. Bitte zieh ihn zurück und stelle einen neuen Antrag.` };
  return { allowed: true };
}

/**
 * Wie `amendmentGateTx`, zusätzlich mit erreichbarem Ziel: Eine neue Fassung braucht einen Standort des bisherigen
 * Boards. Fehlt er (Jahreswechsel, Standort oder Formular abgeschaltet), endete der Entwurf in einer Sackgasse.
 */
export async function amendmentGate(card: Parameters<typeof amendmentGateTx>[1], board: Board | undefined, available?: PortalLocation[]): ReturnType<typeof amendmentGateTx> {
  const gate = await amendmentGateTx(db, card, board);
  if (!gate.allowed || (available ?? await listPortalLocations()).some((row) => row.boardId === card.boardId)) return gate;
  return { allowed: false, reason: "Das Gremium nimmt für diesen Antrag gerade keine neuen Fassungen über das Antragsportal an. Bitte wende dich an das Gremium." };
}

export { DraftError };
