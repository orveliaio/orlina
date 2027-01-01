// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

// Entwürfe des Antragsassistenten (docs/ANTRAGSPORTAL_PLAN.md, Phase 4). Ein Entwurf
// ist nur über seinen Entwurfslink erreichbar; gespeichert wird ausschließlich der
// Hash des Tokens. Jede Änderung verlängert die Aufbewahrung auf 30 Tage.
import { createHash, randomUUID } from "node:crypto";
import { readdir, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { and, eq, gt, gte, isNotNull, lte, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { applicationDrafts, attachments, cards, locations, type ApplicationDraft, type ApplicationDraftMode } from "@/lib/db/schema";
import { AUSWEIS_MIME, MAX_UPLOAD_BYTES } from "@/lib/constants";
import { absPath, diskFileName, displayFileName, resolveMime, validateUpload, writeStoredFile } from "@/lib/attachments";
import { clientIpHmac } from "@/lib/client-ip";
import { deriveKey } from "@/lib/crypto";
import { generateToken } from "@/lib/token";
import { activeRows } from "@/lib/trash-visibility";
import { DRAFT_RETENTION_DAYS, MAX_DRAFTS_PER_DAY, emptyDraft, normalizeDraft, type DraftData } from "@/lib/application-portal/model";
import { MAX_DB_ID } from "@/lib/ids";

export class DraftError extends Error {}

const CLIENT_KEY = deriveKey("application-draft-client");
export const hashDraftToken = (token: string) => createHash("sha256").update(`draft:${token}`).digest("hex");
/** Pseudonyme Client-Kennung (HMAC der IP). Außerhalb eines Requests (Hintergrundjobs, Tests) „local“. */
export async function draftClientHash(): Promise<string> {
  try { return await clientIpHmac(CLIENT_KEY); } catch { return "local"; }
}
const expiry = (from = new Date()) => new Date(from.getTime() + DRAFT_RETENTION_DAYS * 24 * 60 * 60 * 1000);
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{20,64}$/;

/** Token aus einem eingefügten Entwurfslink oder dem reinen Token. */
export function draftTokenFromInput(input: string): string | null {
  const value = input.trim();
  const match = value.match(/\/antrag\/entwurf\/([A-Za-z0-9_-]+)/);
  const token = match ? match[1] : value;
  return TOKEN_PATTERN.test(token) ? token : null;
}

async function saveDraftFile(bytes: Buffer, name: string): Promise<string> {
  const rel = join("drafts", randomUUID(), `${randomUUID()}-${diskFileName(name)}`);
  await writeStoredFile(rel, bytes);
  return rel;
}

const DRAFT_REL_PATTERN = /^drafts\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(?!\.\.?$)[^/\\]+$/i;

async function removeDraftFile(rel: string | null) {
  if (!rel) return;
  const match = DRAFT_REL_PATTERN.exec(rel);
  if (!match) return;
  await rm(absPath(join("drafts", match[1])), { recursive: true, force: true }).catch(() => undefined);
}

type PreparedCard = { path: string; name: string; mime: string; size: number; sha256: string };
async function prepareStudentCard(file: File): Promise<PreparedCard> {
  const error = validateUpload(file, AUSWEIS_MIME);
  if (error) throw new DraftError(error);
  if (file.size > MAX_UPLOAD_BYTES) throw new DraftError("Die Datei ist zu groß.");
  const bytes = Buffer.from(await file.arrayBuffer());
  const path = await saveDraftFile(bytes, file.name);
  return { path, name: displayFileName(file.name), mime: resolveMime(file), size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
}

const DRAFT_LIMIT_LOCK_NS = 0x41445246;
const DRAFT_LIMIT_MESSAGE = "Von deinem Netzwerk wurden heute bereits sehr viele Entwürfe angelegt. Bitte versuche es morgen erneut oder setze einen vorhandenen Entwurf fort.";

function draftLimitLockKey(clientHash: string): number {
  const digest = createHash("sha256").update(clientHash).digest();
  return digest.readInt32BE(0);
}

async function draftLimitReached(clientHash: string, reader: Pick<typeof db, "select"> = db): Promise<boolean> {
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const [count] = await reader.select({ value: sql<number>`count(*)::int` }).from(applicationDrafts).where(and(eq(applicationDrafts.clientHash, clientHash), gte(applicationDrafts.createdAt, since), notSubmitted));
  return (count?.value ?? 0) >= MAX_DRAFTS_PER_DAY;
}

async function insertDraft(input: { mode: ApplicationDraftMode; sourceCardId: number | null; locationId: number | null; data: DraftData; card: PreparedCard | null; clientHash?: string }): Promise<string> {
  const clientHash = input.clientHash ?? await draftClientHash();
  const token = generateToken();
  try {
    await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(${DRAFT_LIMIT_LOCK_NS}, ${draftLimitLockKey(clientHash)})`);
      if (await draftLimitReached(clientHash, tx)) throw new DraftError(DRAFT_LIMIT_MESSAGE);
      await tx.insert(applicationDrafts).values({
        tokenHash: hashDraftToken(token), mode: input.mode, sourceCardId: input.sourceCardId, locationId: input.locationId, data: input.data,
        studentCardPath: input.card?.path ?? null, studentCardName: input.card?.name ?? null, studentCardMime: input.card?.mime ?? null,
        studentCardSize: input.card?.size ?? null, studentCardSha256: input.card?.sha256 ?? null, clientHash, expiresAt: expiry(),
      });
    });
  } catch (error) { await removeDraftFile(input.card?.path ?? null); throw error; }
  return token;
}

/** Neuer Entwurf: entsteht erst mit dem hochgeladenen Studierendenausweis. */
export async function createDraft(file: File): Promise<string> {
  const clientHash = await draftClientHash();
  if (await draftLimitReached(clientHash)) throw new DraftError(DRAFT_LIMIT_MESSAGE);
  const card = await prepareStudentCard(file);
  return insertDraft({ mode: "new", sourceCardId: null, locationId: null, data: emptyDraft(), card, clientHash });
}

/**
 * Mit der Einreichung wird die Entwurfszeile zum Verweis auf den Antrag: ohne Angaben,
 * ohne Ausweis und ohne Status-Token. Geht die Antwort der Einreichung verloren, führt
 * der Entwurfslink so weiterhin zur Statusseite. Aufbewahrung wie bei Entwürfen.
 */
const SUBMITTED = { submitted: true } as const;
const notSubmitted = sql`${applicationDrafts.data}->>'submitted' is null`;
export async function closeDraftTx(tx: Pick<typeof db, "update">, draftId: number, cardId: number): Promise<void> {
  await tx.update(applicationDrafts).set({
    mode: "amendment", sourceCardId: cardId, locationId: null, data: SUBMITTED, studentCardPath: null, studentCardName: null, studentCardMime: null, studentCardSize: null, studentCardSha256: null,
    revision: sql`${applicationDrafts.revision} + 1`, updatedAt: new Date(), expiresAt: expiry(),
  }).where(eq(applicationDrafts.id, draftId));
}

/** Status-Token des Antrags, der aus diesem Entwurf bereits eingereicht wurde. */
export async function submittedApplication(token: string): Promise<{ statusToken: string; cardId: number } | null> {
  if (!TOKEN_PATTERN.test(token)) return null;
  const [row] = await db.select({ statusToken: cards.token, cardId: cards.id }).from(applicationDrafts).innerJoin(cards, and(activeRows.cards, eq(cards.id, applicationDrafts.sourceCardId)))
    .where(and(eq(applicationDrafts.tokenHash, hashDraftToken(token)), gt(applicationDrafts.expiresAt, new Date()), sql`${applicationDrafts.data}->>'submitted' = 'true'`));
  return row ?? null;
}

export async function loadDraft(token: string): Promise<ApplicationDraft | null> {
  if (!TOKEN_PATTERN.test(token)) return null;
  const [draft] = await db.select().from(applicationDrafts).where(and(eq(applicationDrafts.tokenHash, hashDraftToken(token)), notSubmitted));
  if (!draft || draft.expiresAt.getTime() <= Date.now()) return null;
  return draft;
}

export async function requireDraft(token: string): Promise<ApplicationDraft> {
  const draft = await loadDraft(token);
  if (draft) return draft;
  if (await submittedApplication(token)) throw new DraftError("Dieser Antrag wurde bereits eingereicht. Lade die Seite neu, um zur Statusseite zu gelangen.");
  throw new DraftError("Dieser Entwurf existiert nicht mehr. Entwürfe werden 30 Tage nach der letzten Änderung gelöscht.");
}

const OTHER_WINDOW = "Der Entwurf wurde inzwischen in einem anderen Fenster geändert. Bitte lade die Seite neu.";

function normalizeInput(raw: unknown): DraftData {
  const data = normalizeDraft(raw);
  if (!data.holderTouched) data.payee.holder = data.applicant.name;
  return data;
}

/** Speichert Entwurfsdaten; die Revision verhindert, dass sich zwei Tabs überschreiben. */
export async function saveDraft(token: string, revision: number, raw: unknown, locationId: number | null): Promise<{ revision: number; data: DraftData }> {
  if (!Number.isSafeInteger(revision) || revision < 0 || revision > MAX_DB_ID) throw new DraftError(OTHER_WINDOW);
  const draft = await requireDraft(token);
  let validLocationId: number | null = null;
  if (locationId != null) {
    if (!Number.isSafeInteger(locationId) || locationId < 1 || locationId > MAX_DB_ID) throw new DraftError("Der gewählte Standort ist nicht verfügbar.");
    const [loc] = await db.select({ id: locations.id }).from(locations).where(and(activeRows.locations, eq(locations.id, locationId), eq(locations.module, "finance"), eq(locations.enabled, true)));
    if (!loc) throw new DraftError("Der gewählte Standort ist nicht verfügbar.");
    validLocationId = loc.id;
  }
  const data = normalizeInput(raw);
  const [row] = await db.update(applicationDrafts).set({ data, locationId: validLocationId, revision: sql`${applicationDrafts.revision} + 1`, updatedAt: new Date(), expiresAt: expiry() })
    .where(and(eq(applicationDrafts.id, draft.id), eq(applicationDrafts.revision, revision))).returning({ revision: applicationDrafts.revision });
  if (row) return { revision: row.revision, data };
  // Ging nur die Antwort des letzten Speicherns verloren, ist genau dieser Stand schon gespeichert.
  const current = await requireDraft(token);
  if (current.revision === revision + 1 && current.locationId === validLocationId && JSON.stringify(normalizeDraft(current.data)) === JSON.stringify(data)) return { revision: current.revision, data };
  throw new DraftError(OTHER_WINDOW);
}

/**
 * Ersetzt den Ausweis und liefert die neue Revision, mit der der Assistent weiterspeichert. Die erwartete Revision
 * wird wie beim Speichern geprüft: Sonst überschriebe ein veraltetes Fenster danach die Angaben eines anderen.
 * `shown` sind die Angaben, die das Fenster gerade zeigt.
 */
export async function replaceDraftStudentCard(token: string, revision: number, file: File, shown: { data: unknown; locationId: number | null }): Promise<number> {
  if (!Number.isSafeInteger(revision) || revision < 0 || revision > MAX_DB_ID) throw new DraftError(OTHER_WINDOW);
  const draft = await requireDraft(token);
  const card = await prepareStudentCard(file);
  let replaced: { oldPath: string | null; revision: number } | "conflict" | null;
  try {
    replaced = await db.transaction(async (tx) => {
      const [fresh] = await tx.select({ path: applicationDrafts.studentCardPath, sha256: applicationDrafts.studentCardSha256, revision: applicationDrafts.revision, data: applicationDrafts.data, locationId: applicationDrafts.locationId }).from(applicationDrafts).where(and(eq(applicationDrafts.id, draft.id), notSubmitted)).for("update");
      if (!fresh) return null;
      // Ging nur die Antwort des letzten Uploads verloren, liegt genau diese Datei bei unveränderten Angaben schon am Entwurf.
      const repeated = fresh.revision === revision + 1 && fresh.sha256 === card.sha256 && fresh.locationId === shown.locationId && JSON.stringify(normalizeDraft(fresh.data)) === JSON.stringify(normalizeInput(shown.data));
      if (repeated) return { oldPath: card.path, revision: fresh.revision };
      if (fresh.revision !== revision) return "conflict";
      const [row] = await tx.update(applicationDrafts).set({ studentCardPath: card.path, studentCardName: card.name, studentCardMime: card.mime, studentCardSize: card.size, studentCardSha256: card.sha256, revision: sql`${applicationDrafts.revision} + 1`, updatedAt: new Date(), expiresAt: expiry() })
        .where(eq(applicationDrafts.id, draft.id)).returning({ revision: applicationDrafts.revision });
      return { oldPath: fresh.path, revision: row.revision };
    });
  } catch (error) { await removeDraftFile(card.path); throw error; }
  if (!replaced) { await removeDraftFile(card.path); throw new DraftError("Der Entwurf existiert nicht mehr."); }
  if (replaced === "conflict") { await removeDraftFile(card.path); throw new DraftError(OTHER_WINDOW); }
  await removeDraftFile(replaced.oldPath);
  return replaced.revision;
}

export async function draftStudentCardBytes(draft: ApplicationDraft): Promise<Buffer | null> {
  if (!draft.studentCardPath) return null;
  try { return await readFile(absPath(draft.studentCardPath)); } catch { return null; }
}

/** Ausweisdatei eines eingereichten Entwurfs entfernen; der Antrag hat seine eigene Kopie. */
export const removeDraftStudentCard = (draft: Pick<ApplicationDraft, "studentCardPath">) => removeDraftFile(draft.studentCardPath);

/** Täglicher Wartungslauf: abgelaufene Entwürfe samt Ausweisdatei endgültig löschen. */
export async function purgeExpiredDrafts(now = new Date()): Promise<number> {
  const rows = await db.delete(applicationDrafts).where(lte(applicationDrafts.expiresAt, now)).returning({ path: applicationDrafts.studentCardPath });
  for (const row of rows) await removeDraftFile(row.path);
  await removeOrphanedDraftFiles(now);
  return rows.length;
}

/**
 * Ausweiskopien ohne Entwurf: Endet der Server zwischen Datenbank und Dateisystem (z. B. direkt nach
 * dem Einreichen), bliebe die Kopie sonst dauerhaft liegen. Der Tag Abstand schont laufende Uploads.
 */
async function removeOrphanedDraftFiles(now: Date): Promise<void> {
  const root = absPath("drafts");
  const folders = await readdir(root).catch(() => [] as string[]);
  if (!folders.length) return;
  const used = new Set((await db.select({ path: applicationDrafts.studentCardPath }).from(applicationDrafts).where(isNotNull(applicationDrafts.studentCardPath))).map((row) => row.path!.split("/")[1]));
  for (const folder of folders) {
    if (used.has(folder)) continue;
    const info = await stat(join(root, folder)).catch(() => null);
    if (info && now.getTime() - info.mtimeMs > 24 * 60 * 60 * 1000) await rm(join(root, folder), { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * Vorausgefüllter Entwurf aus der aktuellen Fassung eines Antrags: als neue Fassung
 * (Änderung) oder als komplett neuer Antrag (Zurückziehen und neu stellen).
 * Der Studierendenausweis wird als eigene Kopie übernommen.
 */
export async function createDraftFromCard(cardId: number, mode: "amendment" | "replacement", data: DraftData, locationId: number | null): Promise<string> {
  const clientHash = await draftClientHash();
  if (await draftLimitReached(clientHash)) throw new DraftError(DRAFT_LIMIT_MESSAGE);
  const [card] = await db.select({ id: cards.id, boardId: cards.boardId }).from(cards).where(and(activeRows.cards, eq(cards.id, cardId)));
  if (!card) throw new DraftError("Antrag nicht gefunden.");
  let validLocationId: number | null = null;
  if (locationId != null && Number.isSafeInteger(locationId) && locationId >= 1 && locationId <= MAX_DB_ID) {
    const [loc] = await db
      .select({ id: locations.id, boardId: locations.targetBoardId })
      .from(locations)
      .where(and(activeRows.locations, eq(locations.id, locationId), eq(locations.module, "finance"), eq(locations.enabled, true)));
    if (loc && (mode !== "amendment" || loc.boardId === card.boardId)) {
      validLocationId = loc.id;
    }
  }
  const [studentCard] = await db.select().from(attachments).where(and(eq(attachments.cardId, cardId), eq(attachments.kind, "student_card")));
  let prepared: PreparedCard | null = null;
  if (studentCard) {
    const bytes = await readFile(absPath(studentCard.path));
    const rel = await saveDraftFile(bytes, studentCard.filename);
    prepared = { path: rel, name: studentCard.filename, mime: studentCard.mime, size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
  }
  return insertDraft({ mode, sourceCardId: cardId, locationId: validLocationId, data: { ...data, invoiceChosen: true, receiptConfirmed: true }, card: prepared, clientHash });
}

