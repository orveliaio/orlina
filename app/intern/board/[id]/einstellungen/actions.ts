// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

"use server";

import { reportErrorMessage } from "@/lib/reports/errors";
import { applicationRoleIssues, loadRoleStatuses, receiptsActive } from "@/lib/application-board-roles";
import { triggerViolationMessage } from "@/lib/db-errors";
import { deleteConfirmationError } from "@/lib/confirmation";
import { moveToTrash } from "@/lib/trash";
import { activeRows } from "@/lib/trash-visibility";
import { and as trashAnd } from "drizzle-orm";

import { getLocationRequiredFieldKeys, lockLocationBoard } from "@/lib/location-board-fields";
import { parseAccessLevel } from "@/lib/access-level";
import { setBoardTriggerSources } from "@/lib/board-triggers";
import { isBoardTriggerAvailable } from "@/lib/board-trigger-policy";
import { SETTINGS_CONFLICT, settingsConflict, type BoardSettingsSection } from "@/lib/board-settings-revision";
import { isTriggerKind, setTriggerAssignmentConfig } from "@/lib/trigger-assignments";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { and, asc, eq, isNull, max, ne, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/lib/db";
import { accounts, boardAccess, boardAccounts, boardOfficeRoles, boardOfficeStatuses, boardArchive, boardCardFields, boardInstructionForms, boardNumbering, boards, boardStatuses, cards, groups, users } from "@/lib/db/schema";
import { canAccessBoard, canConfigureBoardSettings, canManageBoard, requireBoardManage, requireBoardSettingsAccess } from "@/lib/authz";
import { isForeignKeyViolation } from "@/lib/db-errors";

import { ARCHIVE_FOLDER_FIELD_KEYS, CARD_FIELD_KEYS, ATTACHMENT_FIELD_KEYS, LEGACY_FINANCE_FIELD_KEYS, DEFAULT_ARCHIVE_FOLDER_SEPARATOR, PDF_MIME } from "@/lib/constants";
import { decryptSecret, encryptSecret } from "@/lib/crypto";
import { parseDbId } from "@/lib/ids";
import { yearAccountIds } from "@/lib/fiscal-years";
import { testConnection } from "@/lib/nextcloud";
import { isSafeExternalUrl, isSafeNextcloudFolder, sameOrigin } from "@/lib/url-guard";
import { deleteStoredFile, displayFileName, saveNamedBuffer, validateUpload } from "@/lib/attachments";
import { isUsableInstructionTemplatePdf } from "@/lib/instruction-form";
import { sanitizeMultiLine, sanitizeSingleLine } from "@/lib/text";

export type State = { error?: string; success?: string };

function rev(boardId: number) {
  revalidatePath(`/intern/board/${boardId}/einstellungen`);
  revalidatePath(`/intern/board/${boardId}`);
}

/** Weist einen veralteten Stand ab und schickt den neuen gleich mit, damit das offene Formular ihn übernimmt. */
async function changedMeanwhile(boardId: number, section: BoardSettingsSection, data: FormData): Promise<State | null> {
  const conflict = await settingsConflict(boardId, section, data);
  if (conflict) rev(boardId);
  return conflict;
}

// --- Board umbenennen ---------------------------------------------------
const nameSchema = z.object({
  name: z.preprocess(sanitizeSingleLine, z.string().min(1, "Name erforderlich.").max(120, "Der Name darf höchstens 120 Zeichen haben.")),
  description: z.string().max(500, "Die Beschreibung darf höchstens 500 Zeichen haben.").optional().transform((value) => value && sanitizeMultiLine(value)),
});

export async function renameBoardAction(
  boardId: number,
  _prev: State,
  formData: FormData,
): Promise<State> {
  const { board } = await requireBoardManage(boardId);
  if (board.inventoryBoardId != null) return { error: "Leihboards werden über das Inventar verwaltet." };
  const parsed = nameSchema.safeParse({
    name: formData.get("name"),
    description: formData.get("description") || undefined,
  });
  if (!parsed.success) {
    return { error: parsed.error.issues[0]?.message ?? "Ungültig." };
  }
  await db
    .update(boards)
    .set({ name: parsed.data.name, description: parsed.data.description ?? null })
    .where(eq(boards.id, boardId));
  rev(boardId);
  return { success: "Gespeichert." };
}

// --- Stati --------------------------------------------------------------
export async function addStatusAction(
  boardId: number,
  formData: FormData,
): Promise<void> {
  await requireBoardSettingsAccess(boardId);
  // Länge kappen wie beim Board-Namen (nameSchema: 120) — sonst ließe sich ein
  // beliebig großer Spaltenname speichern, der überall mitgerendert wird.
  const name = sanitizeSingleLine(formData.get("name")).slice(0, 120);
  if (!name) return;
  const [row] = await db
    .select({ m: max(boardStatuses.position) })
    .from(boardStatuses)
    .where(trashAnd(activeRows.boardStatuses, eq(boardStatuses.boardId, boardId)));
  const maxPos = row?.m ?? -1;
  await db.insert(boardStatuses).values({ boardId, name, position: maxPos + 1 });
  rev(boardId);
}

export async function renameStatusAction(
  boardId: number,
  statusId: number,
  _prev: State,
  formData: FormData,
): Promise<State> {
  await requireBoardSettingsAccess(boardId);
  // Manipulierte RPC-Argumente dürfen keinen pg-Fehler/500 auslösen.
  if (parseDbId(statusId) == null) return { error: "Ungültige Spalte." };
  const name = sanitizeSingleLine(formData.get("name")).slice(0, 120);
  if (!name) return { error: "Name erforderlich." };
  await db
    .update(boardStatuses)
    .set({ name })
    .where(and(eq(boardStatuses.id, statusId), eq(boardStatuses.boardId, boardId)));
  rev(boardId);
  return { success: "Gespeichert." };
}

export async function moveStatusAction(
  boardId: number,
  statusId: number,
  dir: "up" | "down",
): Promise<void> {
  await requireBoardSettingsAccess(boardId);
  const list = await db
    .select()
    .from(boardStatuses)
    .where(trashAnd(activeRows.boardStatuses, eq(boardStatuses.boardId, boardId)))
    .orderBy(asc(boardStatuses.position));
  const idx = list.findIndex((s) => s.id === statusId);
  if (idx === -1) return;
  const swapIdx = dir === "up" ? idx - 1 : idx + 1;
  if (swapIdx < 0 || swapIdx >= list.length) return;
  const a = list[idx];
  const b = list[swapIdx];
  await db.transaction(async (tx) => {
    await tx
      .update(boardStatuses)
      .set({ position: b.position })
      .where(eq(boardStatuses.id, a.id));
    await tx
      .update(boardStatuses)
      .set({ position: a.position })
      .where(eq(boardStatuses.id, b.id));
  });
  rev(boardId);
}

/** Komplette neue Reihenfolge der Spalten setzen (Drag&Drop). */
export async function reorderStatusesAction(
  boardId: number,
  orderedIds: number[],
): Promise<void> {
  await requireBoardSettingsAccess(boardId);
  const rows = await db
    .select({ id: boardStatuses.id })
    .from(boardStatuses)
    .where(trashAnd(activeRows.boardStatuses, eq(boardStatuses.boardId, boardId)));
  const valid = new Set(rows.map((r) => r.id));
  // Vom Client: nur eine Liste bekannter Spalten, jede höchstens einmal.
  const ordered = [...new Set(Array.isArray(orderedIds) ? orderedIds.filter((id) => valid.has(id)) : [])];
  for (const r of rows) if (!ordered.includes(r.id)) ordered.push(r.id);
  await db.transaction(async (tx) => {
    for (let i = 0; i < ordered.length; i++) {
      await tx
        .update(boardStatuses)
        .set({ position: i })
        .where(
          and(eq(boardStatuses.id, ordered[i]), eq(boardStatuses.boardId, boardId)),
        );
    }
  });
  rev(boardId);
}

export async function deleteStatusAction(
  boardId: number,
  statusId: number,
): Promise<State> {
  await requireBoardSettingsAccess(boardId);
  if (parseDbId(statusId) == null) return { error: "Ungültige Spalte." };
  try {
    // Zählen und Löschen unter einem Advisory-Lock je Board („BS" = Board
    // Statuses): Zwei parallele Löschungen der letzten beiden (leeren) Spalten
    // sahen sonst beide count=2 und ließen das Board mit NULL Spalten zurück —
    // unter READ COMMITTED verhindert das auch ein einzelnes bedingtes DELETE
    // nicht zuverlässig (die Transaktionen löschen verschiedene Zeilen und
    // blockieren einander nicht). Gleiches Muster wie im Leihmodul.
    const deleted = await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(${0x4253}, ${boardId})`);
      const [row] = await tx
        .select({ c: sql<number>`count(*)` })
        .from(boardStatuses)
        .where(trashAnd(activeRows.boardStatuses, eq(boardStatuses.boardId, boardId)));
      if (Number(row?.c ?? 0) <= 1) return null;
      return tx
        .delete(boardStatuses)
        .where(
          and(eq(boardStatuses.id, statusId), eq(boardStatuses.boardId, boardId)),
        )
        .returning({ id: boardStatuses.id });
    });
    if (deleted == null) {
      return { error: "Das Board braucht mindestens eine Spalte." };
    }
    if (!deleted.length) {
      // Spalte existierte nicht (mehr) — nichts zu löschen.
      return { error: "Spalte nicht gefunden." };
    }
  } catch (err) {
    // foreign_key_violation: Karten, Standort oder Feedback-Bereich referenzieren
    // die Spalte. WICHTIG: über isForeignKeyViolation prüfen — Drizzle hängt den
    // pg-Fehler nur an `cause`, ein direkter `err.code`-Vergleich war toter Code
    // und ließ den Verwalter mit einem 500er statt dieser Meldung zurück.
    if (isForeignKeyViolation(err)) {
      return {
        error:
          "Spalte enthält Karten (auch archivierte oder Karten im Papierkorb) oder ist Ziel eines Standorts bzw. eines Feedback-Bereichs. Bitte zuerst leeren bzw. Routing umstellen.",
      };
    }
    const roleMessage = triggerViolationMessage(err);
    if (roleMessage) return { error: roleMessage };
    throw err;
  }
  rev(boardId);
  return { success: "Spalte gelöscht." };
}

export async function setArchiveTriggerAction(
  boardId: number,
  _prev: State,
  formData: FormData,
): Promise<State> {
  await requireBoardSettingsAccess(boardId);
  const conflict = await changedMeanwhile(boardId, "archiveTrigger", formData);
  if (conflict) return conflict;
  const result = await setBoardTriggerSources(boardId, "archive", formData.getAll("statusIds"));
  rev(boardId);
  if (result.error) return result;
  return { success: "Archiv-Trigger gespeichert." };
}

/** Compatibility response for settings forms opened before date triggers were removed. */
export async function setInstructionTriggerAction(
  boardId: number,
  _prev: State,
  _formData: FormData,
): Promise<State> {
  await requireBoardSettingsAccess(boardId);
  return { error: "Datums-Trigger sind nicht mehr verfügbar." };
}

/** Compatibility response for settings forms opened before date triggers were removed. */
export async function setTransferTriggerAction(
  boardId: number,
  _prev: State,
  _formData: FormData,
): Promise<State> {
  await requireBoardSettingsAccess(boardId);
  return { error: "Datums-Trigger sind nicht mehr verfügbar." };
}

/** Zuweisungs-Aktionen eines Triggers: alle entfernen und/oder zusätzlich zuweisen. */
export async function setTriggerAssignmentAction(
  boardId: number,
  trigger: string,
  _prev: State,
  formData: FormData,
): Promise<State> {
  await requireBoardSettingsAccess(boardId);
  if (!isTriggerKind(trigger)) return { error: "Unbekannter Trigger." };
  const conflict = await changedMeanwhile(boardId, `trigger:${trigger}`, formData);
  if (conflict) return conflict;
  const result = await setTriggerAssignmentConfig(
    boardId,
    trigger,
    formData.get("clearAssignees") === "on",
    formData.getAll("userIds"),
  );
  rev(boardId);
  return result;
}

// --- Öffentliches Einreichen (Gates) -----------------------------------
/** Prüft, ob die Status-ID zum Board gehört; sonst null. */
async function validBoardStatus(
  boardId: number,
  raw: FormDataEntryValue | null,
): Promise<number | null> {
  const statusId = parseDbId(raw);
  if (statusId == null) return null;
  const [s] = await db
    .select({ id: boardStatuses.id })
    .from(boardStatuses)
    .where(trashAnd(activeRows.boardStatuses, and(eq(boardStatuses.id, statusId), eq(boardStatuses.boardId, boardId))))
    .limit(1);
  return s ? statusId : null;
}

/** Gate 1 „Nachreichung": Spalte, ab der öffentlich eingereicht werden kann. */
export async function setResubmitStatusAction(
  boardId: number,
  _prev: State,
  formData: FormData,
): Promise<State> {
  const { board } = await requireBoardSettingsAccess(boardId);
  const id = await validBoardStatus(boardId, formData.get("statusId"));
  if (board.isApplicationBoard && id != null) {
    const issue = applicationRoleIssues({ ...board, resubmitStatusId: id }, await loadRoleStatuses(boardId), { settings: true }).find((text) => text.includes("Nachreichungs"));
    if (issue) return { error: issue };
  }
  await db.update(boards).set({ resubmitStatusId: id }).where(eq(boards.id, boardId));
  rev(boardId);
  return { success: "Gespeichert." };
}

/** Gate 2 „Quittung": Spalte, ab der öffentlich eingereicht werden kann. */
export async function setReceiptFromStatusAction(
  boardId: number,
  _prev: State,
  formData: FormData,
): Promise<State> {
  await requireBoardSettingsAccess(boardId);
  const conflict = await changedMeanwhile(boardId, "receiptTrigger", formData);
  if (conflict) return conflict;
  const result = await setBoardTriggerSources(boardId, "receipt", formData.getAll("statusIds"));
  if (result.error) return result;
  rev(boardId);
  return { success: "Gespeichert." };
}

/** Gate 2 „Quittung": Zielspalte, in die die Karte nach Einreichen springt. */
export async function setReceiptToStatusAction(
  boardId: number,
  _prev: State,
  formData: FormData,
): Promise<State> {
  const { board } = await requireBoardSettingsAccess(boardId);
  const id = await validBoardStatus(boardId, formData.get("statusId"));
  if (board.isApplicationBoard) {
    if (id != null && id === board.withdrawnStatusId) return { error: "Die Spalte „Zurückgezogen“ kann keine Quittungsspalte sein." };
    if (receiptsActive(board) && id == null) return { error: "Auf Antragsboards muss eine Quittungs-Zielspalte festgelegt sein." };
  }
  await db
    .update(boards)
    .set({ receiptToStatusId: id })
    .where(eq(boards.id, boardId));
  rev(boardId);
  return { success: "Gespeichert." };
}

// --- Done-Spalte (Erledigt-Archiv) -------------------------------------
export async function setDoneColumnAction(
  boardId: number,
  _prev: State,
  formData: FormData,
): Promise<State> {
  const { board } = await requireBoardSettingsAccess(boardId);
  if (!isBoardTriggerAvailable(board, "done")) return { error: "Die Done-Spalte ist auf Antragsboards nicht verfügbar." };
  const conflict = await changedMeanwhile(boardId, "done", formData);
  if (conflict) return conflict;
  const enabled = formData.get("enabled") === "on";

  if (!enabled) {
    await db.transaction(async (tx) => {
      await tx
        .update(boards)
        .set({ doneStatusId: null, doneSweepTime: null })
        .where(eq(boards.id, boardId));
      // Bereits weggeräumte Karten behalten ihren Erledigt-Zeitpunkt: Die Statistik zählt sie weiter als erledigt.
      await tx
        .update(cards)
        .set({ doneSince: null })
        .where(and(activeRows.cards, eq(cards.boardId, boardId), isNull(cards.archivedAt)));
    });
    rev(boardId);
    return { success: "Done-Spalte deaktiviert." };
  }

  const statusId = await validBoardStatus(boardId, formData.get("statusId"));
  if (!statusId) return { error: "Bitte eine gültige Spalte als Done-Spalte wählen." };

  const timeRaw = String(formData.get("time") ?? "").trim();
  const m = /^(\d{1,2}):(\d{2})$/.exec(timeRaw);
  const h = m ? Number(m[1]) : NaN;
  const min = m ? Number(m[2]) : NaN;
  if (!m || h > 23 || min > 59) {
    return { error: "Bitte eine gültige Uhrzeit (HH:MM) angeben." };
  }
  const time = `${String(h).padStart(2, "0")}:${String(min).padStart(2, "0")}`;

  await db.transaction(async (tx) => {
    await tx
      .update(boards)
      .set({ doneStatusId: statusId, doneSweepTime: time })
      .where(eq(boards.id, boardId));
    // Karten in der Done-Spalte (ohne done_since) bekommen ihren Startzeitpunkt;
    // Karten außerhalb verlieren ihn, bereits weggeräumte behalten ihn (Statistik).
    await tx
      .update(cards)
      .set({ doneSince: new Date() })
      .where(
        and(
          activeRows.cards,
          eq(cards.boardId, boardId),
          eq(cards.statusId, statusId),
          isNull(cards.doneSince),
          isNull(cards.archivedAt),
        ),
      );
    await tx
      .update(cards)
      .set({ doneSince: null })
      .where(and(activeRows.cards, eq(cards.boardId, boardId), ne(cards.statusId, statusId), isNull(cards.archivedAt)));
  });
  rev(boardId);
  return { success: "Done-Spalte gespeichert." };
}

export async function setDefaultAccountAction(
  boardId: number,
  _prev: State,
  formData: FormData,
): Promise<State> {
  const { board } = await requireBoardSettingsAccess(boardId);
  const raw = formData.get("accountId");
  const rawStr = typeof raw === "string" ? raw.trim() : "";
  const accountId = rawStr ? parseDbId(rawStr) : null;
  if (rawStr && accountId == null) return { error: "Konto nicht gefunden." };
  if (accountId != null) {
    const [acc] = await db
      .select({ id: accounts.id })
      .from(accounts)
      .where(trashAnd(activeRows.accounts, eq(accounts.id, accountId)))
      .limit(1);
    if (!acc) return { error: "Konto nicht gefunden." };
    const yearAccounts = await yearAccountIds(board);
    if (yearAccounts && !yearAccounts.includes(accountId)) {
      return { error: "Bitte nur ein Konto des Haushaltsjahres dieses Boards auswählen." };
    }
    const allowedRows = await db
      .select({ accountId: boardAccounts.accountId })
      .from(boardAccounts)
      .where(eq(boardAccounts.boardId, boardId));
    if (allowedRows.length > 0 && !allowedRows.some((r) => r.accountId === accountId)) {
      return { error: "Das Standardkonto muss zu den ausgewählten Konten gehören." };
    }
  }
  await db
    .update(boards)
    .set({ defaultAccountId: accountId })
    .where(eq(boards.id, boardId));
  rev(boardId);
  return { success: "Standardkonto gespeichert." };
}

// --- Freigaben ----------------------------------------------------------
export async function addAccessUserAction(
  boardId: number,
  formData: FormData,
): Promise<void> {
  const { user } = await requireBoardSettingsAccess(boardId);
  const accessLevel = parseAccessLevel(formData.get("accessLevel"));
  if (!accessLevel) return;
  const userId = Number(formData.get("userId"));
  if (!Number.isSafeInteger(userId) || userId < 1 || userId > 2147483647) return;
  const saved = await db.transaction(async (tx) => {
    const [liveUser] = await tx.select().from(users).where(eq(users.id, user.id)).for("share");
    const [liveBoard] = await tx.select().from(boards).where(trashAnd(activeRows.boards, eq(boards.id, boardId))).for("share");
    if (!liveUser?.isActive || !liveBoard || liveBoard.closedAt || liveBoard.inventoryBoardId != null || !(await canConfigureBoardSettings(liveUser, liveBoard))) return false;
    const exists = await tx
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.id, userId), eq(users.isActive, true), eq(users.isSystem, false)))
      .limit(1);
    if (!exists.length) return false;
    await tx.insert(boardAccess).values({ boardId, userId, accessLevel }).onConflictDoUpdate({ target: [boardAccess.boardId, boardAccess.userId], set: { accessLevel } });
    return true;
  });
  if (saved) rev(boardId);
}

export async function addAccessGroupAction(
  boardId: number,
  formData: FormData,
): Promise<void> {
  const { user } = await requireBoardSettingsAccess(boardId);
  const accessLevel = parseAccessLevel(formData.get("accessLevel"));
  if (!accessLevel) return;
  const groupId = Number(formData.get("groupId"));
  if (!Number.isSafeInteger(groupId) || groupId < 1 || groupId > 2147483647) return;
  const saved = await db.transaction(async (tx) => {
    const [liveUser] = await tx.select().from(users).where(eq(users.id, user.id)).for("share");
    const [liveBoard] = await tx.select().from(boards).where(trashAnd(activeRows.boards, eq(boards.id, boardId))).for("share");
    if (!liveUser?.isActive || !liveBoard || liveBoard.closedAt || liveBoard.inventoryBoardId != null || !(await canConfigureBoardSettings(liveUser, liveBoard))) return false;
    const exists = await tx
      .select({ id: groups.id })
      .from(groups)
      .where(trashAnd(activeRows.groups, eq(groups.id, groupId)))
      .limit(1);
    if (!exists.length) return false;
    await tx.insert(boardAccess).values({ boardId, groupId, accessLevel }).onConflictDoUpdate({ target: [boardAccess.boardId, boardAccess.groupId], set: { accessLevel } });
    return true;
  });
  if (saved) rev(boardId);
}

export async function removeAccessAction(
  boardId: number,
  accessId: number,
): Promise<void> {
  const { user } = await requireBoardSettingsAccess(boardId);
  // Manipulierte RPC-Argumente dürfen keinen pg-Fehler/500 auslösen.
  if (parseDbId(accessId) == null) return;
  const saved = await db.transaction(async (tx) => {
    const [liveUser] = await tx.select().from(users).where(eq(users.id, user.id)).for("share");
    const [liveBoard] = await tx.select().from(boards).where(trashAnd(activeRows.boards, eq(boards.id, boardId))).for("share");
    if (!liveUser?.isActive || !liveBoard || liveBoard.closedAt || liveBoard.inventoryBoardId != null || !(await canConfigureBoardSettings(liveUser, liveBoard))) return false;
    await tx
      .delete(boardAccess)
      .where(and(eq(boardAccess.id, accessId), eq(boardAccess.boardId, boardId)));
    return true;
  });
  if (saved) rev(boardId);
}

// --- Kartenfelder -------------------------------------------------------
export async function setCardFieldsAction(
  boardId: number,
  _prev: State,
  formData: FormData,
): Promise<State> {
  await requireBoardSettingsAccess(boardId);
  // Reihenfolge der editierbaren Felder (CSV der field_keys); Anhang-Slots
  // werden danach einsortiert (ihre Reihenfolge ist nicht relevant).
  const order = String(formData.get("order") ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const positionOf = (key: string) => {
    const i = order.indexOf(key);
    return i >= 0
      ? i
      : order.length + (CARD_FIELD_KEYS as readonly string[]).indexOf(key);
  };
  const result = await db.transaction(async (tx) => {
    await lockLocationBoard(tx, boardId);
    const conflict = await settingsConflict(boardId, "fields", formData, tx);
    if (conflict) return conflict;
    const required = await getLocationRequiredFieldKeys(boardId, tx);
    if (required.some((key) => !(ATTACHMENT_FIELD_KEYS as readonly string[]).includes(key) && formData.get(`field_${key}`) !== "on")) {
      return { error: "Pflichtfelder können nicht deaktiviert werden: Auf Antragsboards füllt der eingereichte Antrag sie aus; sonst bleiben sie aktiv, solange das Board einem Standort, einer Umfrage oder einem Inventar zugeordnet ist." };
    }
    const [currentBoard] = await tx.select().from(boards).where(trashAnd(activeRows.boards, eq(boards.id,boardId)));
    for (const key of CARD_FIELD_KEYS) {
      if ((ATTACHMENT_FIELD_KEYS as readonly string[]).includes(key) && key !== "other_pdfs") continue;
      if (!currentBoard.legacyFinanceFields && LEGACY_FINANCE_FIELD_KEYS.includes(key)) continue;
      const visible = formData.get(`field_${key}`) === "on";
      const position = positionOf(key);
      await tx
        .insert(boardCardFields)
        .values({ boardId, fieldKey: key, visible, position })
        .onConflictDoUpdate({
          target: [boardCardFields.boardId, boardCardFields.fieldKey],
          set: { visible, position },
        });
    }
  });
  if (result?.error) {
    if (result.error === SETTINGS_CONFLICT) rev(boardId);
    return result;
  }
  rev(boardId);
  return { success: "Kartenfelder gespeichert." };
}

// --- Antragsnummer ------------------------------------------------------
export async function setBoardNumberingAction(
  boardId: number,
  _prev: State,
  formData: FormData,
): Promise<State> {
  await requireBoardSettingsAccess(boardId);
  const enabled = formData.get("enabled") === "on";
  const prefix = sanitizeSingleLine(formData.get("prefix")).slice(0, 30);
  const year = sanitizeSingleLine(formData.get("year")).slice(0, 20);
  const code = sanitizeSingleLine(formData.get("code")).slice(0, 30);
  const separator = sanitizeSingleLine(formData.get("separator") ?? "_").slice(0, 5);

  const padRaw = String(formData.get("padding") ?? "").trim();
  const padding = padRaw === "" ? 0 : Math.max(0, Math.min(10, Number(padRaw) || 0));

  // Ohne `next` bleibt der Zähler, wie er ist: Während das Formular offen war, können Nummern vergeben worden sein.
  const nextRaw = formData.has("next") ? String(formData.get("next")).trim() : null;
  // Obergrenze = int4-Maximum (Spalte ist integer) → kein Overflow-500.
  if (nextRaw !== null && (!/^\d+$/.test(nextRaw) || Number(nextRaw) > 2_147_483_647)) {
    return {
      error: "Bitte eine gültige Startnummer angeben (ganze Zahl 0–2147483647).",
    };
  }
  const values = { enabled, prefix, year, code, separator, padding, ...(nextRaw === null ? {} : { next: Number(nextRaw) }) };

  await db
    .insert(boardNumbering)
    .values({ boardId, ...values })
    .onConflictDoUpdate({ target: boardNumbering.boardId, set: values });
  rev(boardId);
  return { success: "Antragsnummer-Einstellungen gespeichert." };
}

// --- Anweisungsformular -------------------------------------------------
export async function setInstructionFormAction(
  boardId: number,
  _prev: State,
  formData: FormData,
): Promise<State> {
  const { user } = await requireBoardManage(boardId);
  const enabled = formData.get("enabled") === "on";
  const candidate = formData.get("template");
  const file = candidate instanceof File && candidate.size > 0 ? candidate : null;

  if (!file) {
    const result = await db.transaction(async (tx) => {
      const [lockedBoard] = await tx
        .select({ id: boards.id })
        .from(boards)
        .where(trashAnd(activeRows.boards, eq(boards.id, boardId)))
        .for("update");
      if (!lockedBoard) return "board-missing" as const;
      const [current] = await tx
        .select({ boardId: boardInstructionForms.boardId })
        .from(boardInstructionForms)
        .where(eq(boardInstructionForms.boardId, boardId))
        .limit(1);
      if (enabled && !current) return "template-missing" as const;
      if (current) {
        await tx
          .update(boardInstructionForms)
          .set({ enabled })
          .where(eq(boardInstructionForms.boardId, boardId));
      }
      return "ok" as const;
    });
    if (result === "board-missing") {
      return { error: "Das Board existiert nicht mehr." };
    }
    if (result === "template-missing") {
      return { error: "Bitte zuerst eine PDF-Vorlage hochladen." };
    }
    rev(boardId);
    return {
      success: enabled
        ? "Anweisungsformular aktiviert."
        : "Anweisungsformular deaktiviert.",
    };
  }

  const validationError = validateUpload(file, PDF_MIME);
  if (validationError) return { error: validationError };

  const bytes = Buffer.from(await file.arrayBuffer());
  if (!(await isUsableInstructionTemplatePdf(bytes))) {
    return {
      error:
        "Die ausgewählte Datei ist kein unverschlüsseltes, lesbares PDF-Dokument mit mindestens einer Seite.",
    };
  }

  const saved = await saveNamedBuffer(
    `board-instruction-forms/${boardId}`,
    displayFileName(file.name),
    bytes,
    "application/pdf",
  );
  let oldPath: string | null = null;
  try {
    oldPath = await db.transaction(async (tx) => {
      const [lockedBoard] = await tx
        .select({ id: boards.id })
        .from(boards)
        .where(trashAnd(activeRows.boards, eq(boards.id, boardId)))
        .for("update");
      if (!lockedBoard) throw new Error("board-missing");
      const [current] = await tx
        .select({ path: boardInstructionForms.path })
        .from(boardInstructionForms)
        .where(eq(boardInstructionForms.boardId, boardId))
        .limit(1);
      await tx
        .insert(boardInstructionForms)
        .values({
          boardId,
          enabled,
          filename: saved.filename,
          path: saved.relPath,
          size: saved.size,
          uploadedAt: new Date(),
          uploadedBy: user.id,
        })
        .onConflictDoUpdate({
          target: boardInstructionForms.boardId,
          set: {
            enabled,
            filename: saved.filename,
            path: saved.relPath,
            size: saved.size,
            uploadedAt: new Date(),
            uploadedBy: user.id,
          },
        });
      return current?.path ?? null;
    });
  } catch {
    await deleteStoredFile(saved.relPath);
    return { error: "Die Vorlage konnte nicht gespeichert werden." };
  }

  if (oldPath && oldPath !== saved.relPath) {
    await deleteStoredFile(oldPath);
  }
  rev(boardId);
  return {
    success: enabled
      ? "PDF-Vorlage gespeichert und Anweisungsformular aktiviert."
      : "PDF-Vorlage gespeichert.",
  };
}

export async function deleteInstructionFormAction(
  boardId: number,confirmation?:unknown,templateName?:unknown,
): Promise<State> {
  const { user } = await requireBoardManage(boardId);
  const invalid=deleteConfirmationError(confirmation);if(invalid)return invalid;
  try{
  const oldPath = await db.transaction(async (tx) => {
    const [liveUser] = await tx.select().from(users).where(eq(users.id, user.id)).for("share");
    const [lockedBoard] = await tx
      .select()
      .from(boards)
      .where(trashAnd(activeRows.boards, eq(boards.id, boardId)))
      .for("update");
    if (!lockedBoard) return null;
    if (!liveUser || !(await canManageBoard(liveUser, lockedBoard))) {
      throw new Error("Keine Berechtigung zum Entfernen der Vorlage.");
    }
    const [current] = await tx
      .select({ path: boardInstructionForms.path,filename:boardInstructionForms.filename })
      .from(boardInstructionForms)
      .where(eq(boardInstructionForms.boardId, boardId))
      .limit(1);
    if (!current) return null;
    if(typeof templateName!=="string"||templateName!==current.filename)throw new Error("Bitte den aktuellen Namen der PDF-Vorlage exakt eingeben.");
    await tx
      .delete(boardInstructionForms)
      .where(eq(boardInstructionForms.boardId, boardId));
    return current.path;
  });
  if (!oldPath) return {};
  await deleteStoredFile(oldPath);
  rev(boardId);
  return { success: "PDF-Vorlage entfernt; die Funktion ist deaktiviert." };
  }catch(error){return {error:reportErrorMessage(error, "Vorlage konnte nicht entfernt werden.", "intern/board/einstellungen")};}
}

// --- Eigentum & Löschen -------------------------------------------------

export async function setArchiveConfigAction(
  boardId: number,
  _prev: State,
  formData: FormData,
): Promise<State> {
  await requireBoardSettingsAccess(boardId);
  const conflict = await changedMeanwhile(boardId, "archive", formData);
  if (conflict) return conflict;
  const enabled = formData.get("enabled") === "on";
  const ncUrl = String(formData.get("ncUrl") ?? "").trim() || null;
  if (ncUrl && (/[\u0000-\u001f\u007f]/.test(ncUrl) || !isSafeExternalUrl(ncUrl) || new URL(ncUrl).protocol !== "https:")) {
    return {
      error:
        "Nextcloud-URL muss eine öffentliche https://-Adresse sein (keine internen/privaten Hosts).",
    };
  }
  const ncUsername = String(formData.get("ncUsername") ?? "").trim() || null;
  const targetFolder = String(formData.get("targetFolder") ?? "").trim() || null;
  const newPassword = String(formData.get("ncPassword") ?? "");
  if ([ncUsername, targetFolder, newPassword].some((v) => v && /[\u0000-\u001f\u007f]/.test(v))) {
    return { error: "Ungültige Steuerzeichen in den Nextcloud-Angaben." };
  }
  if (targetFolder && !isSafeNextcloudFolder(targetFolder)) {
    return { error: "Zielordner darf keine ungültigen Pfadsegmente (., .., \\, ?, #) enthalten." };
  }

  const [existing] = await db
    .select()
    .from(boardArchive)
    .where(eq(boardArchive.boardId, boardId))
    .limit(1);
  if (!newPassword && existing?.ncPasswordEnc && (!sameOrigin(ncUrl, existing.ncUrl) || (ncUsername != null && ncUsername !== existing.ncUsername))) {
    return { error: "Bei einer anderen Nextcloud-Adresse oder einem anderen Benutzer bitte das App-Passwort erneut eingeben." };
  }
  const ncPasswordEnc = newPassword
    ? encryptSecret(newPassword)
    : (existing?.ncPasswordEnc ?? null);

  if (enabled && (!ncUrl || !ncUsername || !targetFolder || !ncPasswordEnc)) {
    return {
      error:
        "Zum Aktivieren bitte URL, Benutzer, Passwort und Zielordner angeben.",
    };
  }

  // Ordnername-Konfiguration: CSV der Felder in der gewählten Reihenfolge
  // (aus dem sortierbaren Feld) + Trennzeichen (leer → Leerzeichen).
  const allowed = new Set<string>(ARCHIVE_FOLDER_FIELD_KEYS);
  const seen = new Set<string>();
  const folderFieldKeys: string[] = [];
  for (const k of String(formData.get("folderFields") ?? "").split(",")) {
    const key = k.trim();
    if (allowed.has(key) && !seen.has(key)) {
      seen.add(key);
      folderFieldKeys.push(key);
    }
  }
  const folderFields = folderFieldKeys.length ? folderFieldKeys.join(",") : "title";
  let folderSeparator = String(formData.get("folderSeparator") ?? "").slice(0, 5);
  if (folderSeparator === "") folderSeparator = DEFAULT_ARCHIVE_FOLDER_SEPARATOR;

  await db
    .insert(boardArchive)
    .values({
      boardId,
      enabled,
      ncUrl,
      ncUsername,
      ncPasswordEnc,
      targetFolder,
      folderFields,
      folderSeparator,
    })
    .onConflictDoUpdate({
      target: boardArchive.boardId,
      set: {
        enabled,
        ncUrl,
        ncUsername,
        ncPasswordEnc,
        targetFolder,
        folderFields,
        folderSeparator,
      },
    });
  rev(boardId);
  return { success: "Archiv-Einstellungen gespeichert." };
}

export async function testArchiveAction(
  boardId: number,
  _prev: State,
  _formData: FormData,
): Promise<State> {
  await requireBoardSettingsAccess(boardId);
  const [cfg] = await db
    .select()
    .from(boardArchive)
    .where(eq(boardArchive.boardId, boardId))
    .limit(1);
  if (!cfg?.ncUrl || !cfg.ncUsername || !cfg.ncPasswordEnc || !cfg.targetFolder) {
    return { error: "Bitte zuerst Verbindung speichern." };
  }
  // Entschlüsselung kann bei Key-Rotation/korruptem Chiffrat werfen — abfangen,
  // sonst 500 statt freundlicher Meldung.
  let password: string;
  try {
    password = decryptSecret(cfg.ncPasswordEnc);
  } catch {
    return {
      error:
        "Gespeichertes Passwort konnte nicht entschlüsselt werden. Bitte erneut setzen.",
    };
  }
  const res = await testConnection(
    { url: cfg.ncUrl, username: cfg.ncUsername, password },
    cfg.targetFolder,
  );
  return res.ok
    ? { success: "Verbindung OK — Zielordner erreichbar." }
    : { error: "Verbindung fehlgeschlagen. Bitte URL, Zugangsdaten und Zielordner prüfen." };
}

export async function deleteBoardAction(
  boardId: number,
  _prev: State,
  formData: FormData,
): Promise<State> {
  return deleteBoardConfirmedAction(boardId, formData.get("confirmation"), formData.get("boardName"));
}

/** Wie deleteBoardAction, aber ohne Form-Argumente (für In-App-Bestätigung). */
export async function deleteBoardConfirmedAction(
  boardId: number,
  confirmation?: unknown,
  boardName?: unknown,
): Promise<State> {
  const {user,board} = await requireBoardManage(boardId);
  if(board.isApplicationBoard)return {error:"Antragsboards können ausschließlich im Admin-Panel gelöscht werden."};
  try { await moveToTrash(user, "board", boardId, confirmation, { boardName }); }
  catch(error) { return {error:reportErrorMessage(error, "Verschieben in den Papierkorb fehlgeschlagen.", "intern/board/einstellungen")}; }
  revalidatePath("/intern", "layout"); redirect("/intern");
}

export async function updateAccessLevelAction(boardId: number, accessId: number, formData: FormData): Promise<void> {
  const { user } = await requireBoardSettingsAccess(boardId);
  const accessLevel = parseAccessLevel(formData.get("accessLevel"));
  if (!accessLevel || parseDbId(accessId) == null) return;
  const saved = await db.transaction(async (tx) => {
    const [liveUser] = await tx.select().from(users).where(eq(users.id, user.id)).for("share");
    const [liveBoard] = await tx.select().from(boards).where(trashAnd(activeRows.boards, eq(boards.id, boardId))).for("share");
    if (!liveUser?.isActive || !liveBoard || liveBoard.closedAt || liveBoard.inventoryBoardId != null || !(await canConfigureBoardSettings(liveUser, liveBoard))) return false;
    await tx.update(boardAccess).set({ accessLevel }).where(and(eq(boardAccess.id, accessId), eq(boardAccess.boardId, boardId)));
    return true;
  });
  if (saved) rev(boardId);
}

export async function saveOfficeRoleAction(boardId: number, _previous: { error?: string; success?: string }, formData: FormData): Promise<{ error?: string; success?: string }> {
  const { board } = await requireBoardManage(boardId);
  const conflict = await changedMeanwhile(boardId, "office", formData);
  if (conflict) return conflict;
  const enabled = formData.get("enabled") === "on";
  const userId = Number(formData.get("userId"));
  const sourceIds = [...new Set(formData.getAll("sourceStatusIds").map(Number))];
  const targetIds = [...new Set(formData.getAll("targetStatusIds").map(Number))];
  if (enabled) {
    if (!Number.isSafeInteger(userId) || userId < 1 || userId > 2147483647) return { error: "Bitte eine Person mit Board-Zugriff auswählen." };
    const [person] = await db.select().from(users).where(and(eq(users.id, userId), eq(users.isActive, true))).limit(1);
    if (!person || !(await canAccessBoard(person, board))) return { error: "Die Person benötigt bereits mindestens lesenden Zugriff auf dieses Board." };
    const statuses = await db.select({ id: boardStatuses.id }).from(boardStatuses).where(trashAnd(activeRows.boardStatuses, eq(boardStatuses.boardId, boardId)));
    const valid = new Set(statuses.map(status => status.id));
    if (!sourceIds.length || !targetIds.length || [...sourceIds, ...targetIds].some(id => !Number.isSafeInteger(id) || !valid.has(id))) { rev(boardId); return { error: "Bitte mindestens eine gültige Ausgangsspalte und Zielspalte dieses Boards auswählen." }; }
  }
  await db.transaction(async tx => {
    await tx.insert(boardOfficeRoles).values({ boardId, enabled, userId: enabled ? userId : null }).onConflictDoUpdate({ target: boardOfficeRoles.boardId, set: { enabled, userId: enabled ? userId : null } });
    await tx.delete(boardOfficeStatuses).where(eq(boardOfficeStatuses.boardId, boardId));
    if (enabled) await tx.insert(boardOfficeStatuses).values([...sourceIds.map(statusId => ({ boardId, statusId, direction: "source" as const })), ...targetIds.map(statusId => ({ boardId, statusId, direction: "target" as const }))]);
  });
  rev(boardId);
  return { success: "Bürokraft-Einstellung gespeichert." };
}
