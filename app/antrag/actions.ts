// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
"use server";

// Server Actions des Antragsportals (docs/ANTRAGSPORTAL_PLAN.md). Alle Aktionen
// sind öffentlich; Zugriff auf einen Entwurf gibt ausschließlich sein Entwurfslink,
// Zugriff auf einen Antrag ausschließlich sein Status-Link.
import { redirect } from "next/navigation";
import { after } from "next/server";
import { and, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { boards, cards } from "@/lib/db/schema";
import { activeRows } from "@/lib/trash-visibility";
import { checkFormTiming, FORM_GUARD_EXPIRED_MESSAGE, isHoneypotFilled, makeFormGuard } from "@/lib/antispam";
import { allowFormRequest } from "@/lib/rate-limit";
import { parseDbId } from "@/lib/ids";
import { publicBaseUrl } from "@/lib/public-api";
import { resolveApplicationCardId } from "@/lib/public-status";
import { createDraft, createDraftFromCard, draftTokenFromInput, DraftError, loadDraft, replaceDraftStudentCard, saveDraft, submittedApplication } from "@/lib/application-portal/drafts";
import { amendmentGate, draftState, submitDraft, SubmissionError, type SubmitInput } from "@/lib/application-portal/submission";
import { withdrawApplication, withdrawalGate, WithdrawalError } from "@/lib/application-portal/withdrawal";
import { currentVersion, draftFromVersion, versionItems, versionPayload } from "@/lib/application-portal/versions";
import { listPortalLocations } from "@/lib/application-portal/settings";
import { logUnexpected } from "@/lib/reports/errors";
import { stepIssues, type StepKey } from "@/lib/application-portal/model";

type State = { error?: string; guard?: { ts: string; sig: string } };
const message = (error: unknown, fallback: string) => {
  if (error instanceof DraftError || error instanceof SubmissionError || error instanceof WithdrawalError) return error.message;
  logUnexpected("antragsportal", error);
  return fallback;
};

/** Schritt 1: Studierendenausweis hochladen; erst danach entsteht der Entwurf. */
export async function createDraftAction(_previous: State, form: FormData): Promise<State> {
  if (!(await allowFormRequest("application-draft"))) return { error: "Zu viele Anfragen. Bitte versuche es in einer Minute erneut." };
  if (!(await listPortalLocations()).length) return { error: "Derzeit werden über das Antragsportal keine neuen Anträge angenommen." };
  const timing = await checkFormTiming(form.get("ts"), form.get("sig"));
  if (isHoneypotFilled(form.get("website")) || timing === "too_fast") return { error: "Bitte versuche es erneut." , guard: await makeFormGuard() };
  if (timing === "invalid") return { error: FORM_GUARD_EXPIRED_MESSAGE, guard: await makeFormGuard() };
  const file = form.get("student_card");
  if (!(file instanceof File) || !file.size) return { error: "Bitte wähle deinen Studierendenausweis aus (PDF, PNG oder JPG)." };
  let token: string;
  try { token = await createDraft(file); }
  catch (error) { return { error: message(error, "Der Entwurf konnte nicht angelegt werden.") }; }
  redirect(`/antrag/entwurf/${token}?neu=1`);
}

/** Entwurf über den eingefügten Entwurfslink fortsetzen. */
export async function continueDraftAction(_previous: State, form: FormData): Promise<State> {
  if (!(await allowFormRequest("application-draft-continue"))) return { error: "Zu viele Anfragen. Bitte versuche es in einer Minute erneut." };
  const token = draftTokenFromInput(String(form.get("link") ?? ""));
  if (!token || !((await loadDraft(token)) || (await submittedApplication(token)))) return { error: "Zu diesem Link gibt es keinen Entwurf. Entwürfe werden 30 Tage nach der letzten Änderung gelöscht." };
  redirect(`/antrag/entwurf/${token}`);
}

export type SaveResult = { revision?: number; error?: string; issues?: Record<StepKey, string[]>; hash?: string };

/** Automatisches Speichern des Entwurfs. */
export async function saveDraftAction(token: string, revision: number, data: unknown, locationId: number | null): Promise<SaveResult> {
  if (!(await allowFormRequest("application-draft-save", { limit: 240, windowMs: 60_000 }))) return { error: "Zu viele Speichervorgänge. Bitte kurz warten." };
  try {
    const saved = await saveDraft(token, revision, data, parseDbId(locationId));
    const state = await draftState(token);
    return { revision: saved.revision, hash: state.hash, issues: stepIssues(state.data, { hasStudentCard: !!state.draft.studentCardPath, locationValid: !!state.location, thresholdCents: state.location?.thresholdCents ?? 3000 }) };
  } catch (error) { return { error: message(error, "Der Entwurf konnte nicht gespeichert werden.") }; }
}

export async function replaceStudentCardAction(token: string, expectedRevision: number, shown: { data: unknown; locationId: number | null }, _previous: State, form: FormData): Promise<State & { success?: string; revision?: number; hash?: string }> {
  if (!(await allowFormRequest("application-draft-upload"))) return { error: "Zu viele Anfragen. Bitte versuche es in einer Minute erneut." };
  const file = form.get("student_card");
  if (!(file instanceof File) || !file.size) return { error: "Bitte wähle eine Datei aus." };
  try {
    const revision = await replaceDraftStudentCard(token, expectedRevision, file, { data: shown?.data, locationId: parseDbId(shown?.locationId) });
    return { success: "Studierendenausweis ersetzt.", revision, hash: (await draftState(token)).hash };
  }
  catch (error) { return { error: message(error, "Die Datei konnte nicht gespeichert werden.") }; }
}

/** Verbindliche Einreichung; danach Weiterleitung auf die Statusseite. */
export async function submitDraftAction(token: string, input: SubmitInput): Promise<{ error?: string }> {
  if (!(await allowFormRequest("application-submit"))) return { error: "Zu viele Anfragen. Bitte versuche es in einer Minute erneut." };
  let statusToken: string;
  try { ({ statusToken } = await submitDraft(token, input, (work) => after(work))); }
  catch (error) { return { error: message(error, "Der Antrag konnte nicht eingereicht werden. Bitte versuche es erneut.") }; }
  redirect(`${publicBaseUrl()}/status/${statusToken}?eingereicht=1`);
}

async function portalCard(statusToken: string) {
  const cardId = await resolveApplicationCardId(statusToken);
  if (!cardId) return null;
  const [card] = await db.select().from(cards).where(and(activeRows.cards, eq(cards.id, cardId)));
  if (!card) return null;
  const version = await currentVersion(card.id);
  return version ? { card, version } : null;
}

/** Status-Link: vorausgefüllten Entwurf für eine neue Fassung anlegen. */
export async function startAmendmentAction(statusToken: string): Promise<{ error?: string }> {
  if (!(await allowFormRequest("application-draft"))) return { error: "Zu viele Anfragen. Bitte versuche es in einer Minute erneut." };
  const found = await portalCard(statusToken);
  if (!found) return { error: "Für diesen Antrag ist keine Änderung über das Antragsportal möglich." };
  const [board] = await db.select().from(boards).where(and(activeRows.boards, eq(boards.id, found.card.boardId)));
  const allLocations = await listPortalLocations();
  const gate = await amendmentGate(found.card, board, allLocations);
  if (!gate.allowed) return { error: gate.reason };
  const boardLocations = allLocations.filter((row) => row.boardId === found.card.boardId);
  const savedLocationId = versionPayload(found.version).locationId;
  const initialLocationId = boardLocations.some((row) => row.id === savedLocationId)
    ? savedLocationId
    : boardLocations.length === 1 ? boardLocations[0].id : null;
  let token: string;
  try { token = await createDraftFromCard(found.card.id, "amendment", draftFromVersion(found.version, await versionItems(found.version.id)), initialLocationId); }
  catch (error) { return { error: message(error, "Der Entwurf konnte nicht angelegt werden.") }; }
  redirect(`/antrag/entwurf/${token}?neu=1`);
}

/** Status-Link: „Zurückziehen und neuen Antrag mit diesen Daten anlegen“. */
export async function startReplacementAction(statusToken: string): Promise<{ error?: string }> {
  if (!(await allowFormRequest("application-draft"))) return { error: "Zu viele Anfragen. Bitte versuche es in einer Minute erneut." };
  const found = await portalCard(statusToken);
  if (!found) return { error: "Für diesen Antrag ist das nicht möglich." };
  const gate = await withdrawalGate(found.card);
  if (!gate.allowed) return { error: gate.reason };
  const availableLocations = await listPortalLocations();
  if (!availableLocations.length) return { error: "Derzeit werden über das Antragsportal keine neuen Anträge angenommen." };
  const savedLocationId = versionPayload(found.version).locationId;
  const initialLocationId = availableLocations.some((row) => row.id === savedLocationId)
    ? savedLocationId
    : availableLocations.length === 1 ? availableLocations[0].id : null;
  let token: string;
  try { token = await createDraftFromCard(found.card.id, "replacement", draftFromVersion(found.version, await versionItems(found.version.id)), initialLocationId); }
  catch (error) { return { error: message(error, "Der Entwurf konnte nicht angelegt werden.") }; }
  redirect(`/antrag/entwurf/${token}?neu=1`);
}

/** Status-Link: Antrag zurückziehen. */
export async function withdrawAction(statusToken: string, _previous: { error?: string; success?: string }, form: FormData): Promise<{ error?: string; success?: string }> {
  if (!(await allowFormRequest("application-withdraw"))) return { error: "Zu viele Anfragen. Bitte versuche es in einer Minute erneut." };
  try { await withdrawApplication(statusToken, { reason: form.get("reason"), accepted: form.get("accepted") === "on" }); }
  catch (error) { return { error: message(error, "Der Antrag konnte nicht zurückgezogen werden.") }; }
  redirect(`/status/${statusToken}`);
}
