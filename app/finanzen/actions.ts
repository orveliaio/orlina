// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

"use server";

import { reportErrorMessage } from "@/lib/reports/errors";
import { moveToTrash } from "@/lib/trash";
import { activeRows } from "@/lib/trash-visibility";
import { and as trashAnd } from "drizzle-orm";


import { parseAccessLevel } from "@/lib/access-level";

import { revalidatePath } from "next/cache";
import { and, eq, inArray, max } from "drizzle-orm";
import { db } from "@/lib/db";
import { accounts, boardStatuses, financeBoards, financeBoardAccess, financeBoardAccounts, financeBoardExpenseAccounts, financeBoardSources, financePlanItems, groups, users } from "@/lib/db/schema";
import { requireAdmin, requireUser } from "@/lib/auth";
import { isSessionExpired } from "@/lib/auth/session-expired";
import { savePersonalOrder } from "@/lib/board-order";
import { canAccessBoard, getBoardById } from "@/lib/authz";
import { getAccessibleFinanceBoards, requireFinanceManage, requireFinanceWrite, resolveSourceBoards } from "@/lib/finance";
import { parseEuroToCents } from "@/lib/money";
import { parseDbId } from "@/lib/ids";
import { sanitizeSingleLine } from "@/lib/text";
import { canCarryYearEndReserve, davonSum, davonSumWithinLimit, parseYearEndReserveInput } from "@/lib/finance-plan";

export type State = { error?: string; success?: string };

function rev(id: number) {
  revalidatePath(`/finanzen/${id}/plan`);
  revalidatePath(`/finanzen/${id}`);
  revalidatePath(`/finanzen/${id}/einstellungen`);
}

/** Drizzle-Transaktionstyp (für Helfer, die innerhalb einer TX arbeiten). */


/** Persönliche Reihenfolge der Finanzübersichten speichern (nur zugängliche). */
export async function reorderFinanceBoardsAction(
  orderedIds: number[],
): Promise<void> {
  const user = await requireUser();
  const visible = (await getAccessibleFinanceBoards(user)).map((board) => board.id);
  await savePersonalOrder("finance_board", user.id, orderedIds, visible);
  revalidatePath("/finanzen");
}


export async function renameFinanceBoardAction(
  id: number,
  _prev: State,
  formData: FormData,
): Promise<State> {
  await requireFinanceManage(id);
  const name = sanitizeSingleLine(formData.get("name"));
  if (!name) return { error: "Name erforderlich." };
  const description =
    String(formData.get("description") ?? "").trim().slice(0, 500) || null;
  try {
    await db.transaction(async (tx) => {
      await lockOpenFinanceBoard(tx, id);
      await tx
        .update(financeBoards)
        .set({ name: name.slice(0, 120), description })
        .where(eq(financeBoards.id, id));
    });
  } catch (error) {
    if (error instanceof PlanItemError) return { error: error.message };
    throw error;
  }
  rev(id);
  return { success: "Gespeichert." };
}

export async function deleteFinanceBoardAdminAction(id: number, confirmation?: unknown, financeName?: unknown): Promise<{ error?: string } | void> {
  const user=await requireAdmin();
  try { await moveToTrash(user, "finance", id, confirmation, { financeName }); }
  catch(error) { return {error:reportErrorMessage(error, "Verschieben in den Papierkorb fehlgeschlagen.", "finanzen")}; }
  revalidatePath("/admin/finanzboards"); revalidatePath("/finanzen", "layout");
}

const LEGACY_FINANCE_ONLY = "Diese Finanzübersicht ist fest mit einem Konto und Haushaltsjahr verbunden.";

/** Betroffenes Konto hinzufügen (n:m) — mehrere Konten je Finanzboard möglich. */
export async function addFinanceAccountAction(
  id: number,
  formData: FormData,
): Promise<void> {
  const { fb } = await requireFinanceManage(id);
  if (!fb.legacySources) return;
  const accountId = parseDbId(formData.get("accountId"));
  if (accountId == null) return;
  let saved = false;
  try {
    await db.transaction(async (tx) => {
      await lockOpenFinanceBoard(tx, id, true);
      const [acc] = await tx
        .select({ id: accounts.id })
        .from(accounts)
        .where(trashAnd(activeRows.accounts, eq(accounts.id, accountId)))
        .limit(1);
      if (!acc) return;
      await tx
        .insert(financeBoardAccounts)
        .values({ financeBoardId: id, accountId })
        .onConflictDoNothing();
      saved = true;
    });
  } catch (error) {
    if (error instanceof PlanItemError) return;
    throw error;
  }
  if (saved) rev(id);
}

export async function removeFinanceAccountAction(
  id: number,
  accountId: number,
): Promise<void> {
  const { fb } = await requireFinanceManage(id);
  if (!fb.legacySources || parseDbId(accountId) == null) return;
  try {
    await db.transaction(async (tx) => {
      await lockOpenFinanceBoard(tx, id, true);
      await tx
        .delete(financeBoardAccounts)
        .where(
          and(
            eq(financeBoardAccounts.financeBoardId, id),
            eq(financeBoardAccounts.accountId, accountId),
          ),
        );
      // Aus Antragsübersicht entfernt → auch aus dem Ausgaben-Override entfernen
      // (Override ist stets eine Teilmenge der betroffenen Konten).
      await tx
        .delete(financeBoardExpenseAccounts)
        .where(
          and(
            eq(financeBoardExpenseAccounts.financeBoardId, id),
            eq(financeBoardExpenseAccounts.accountId, accountId),
          ),
        );
    });
  } catch (error) {
    if (error instanceof PlanItemError) return;
    throw error;
  }
  rev(id);
}

/**
 * Konto für die Ausgaben-Berechnung (Live & Tatsächlich) hinzufügen — nur
 * Konten, die bereits betroffene Konten sind (Teilmenge). Leer = alle.
 */
export async function addFinanceExpenseAccountAction(
  id: number,
  formData: FormData,
): Promise<void> {
  const { fb } = await requireFinanceManage(id);
  if (!fb.legacySources) return;
  const accountId = parseDbId(formData.get("accountId"));
  if (accountId == null) return;
  let saved = false;
  try {
    await db.transaction(async (tx) => {
      await lockOpenFinanceBoard(tx, id, true);
      const [belongs] = await tx
        .select({ accountId: financeBoardAccounts.accountId })
        .from(financeBoardAccounts)
        .where(
          and(
            eq(financeBoardAccounts.financeBoardId, id),
            eq(financeBoardAccounts.accountId, accountId),
          ),
        )
        .limit(1);
      if (!belongs) return;
      await tx
        .insert(financeBoardExpenseAccounts)
        .values({ financeBoardId: id, accountId })
        .onConflictDoNothing();
      saved = true;
    });
  } catch (error) {
    if (error instanceof PlanItemError) return;
    throw error;
  }
  if (saved) rev(id);
}

export async function removeFinanceExpenseAccountAction(
  id: number,
  accountId: number,
): Promise<void> {
  const { fb } = await requireFinanceManage(id);
  if (!fb.legacySources || parseDbId(accountId) == null) return;
  try {
    await db.transaction(async (tx) => {
      await lockOpenFinanceBoard(tx, id, true);
      await tx
        .delete(financeBoardExpenseAccounts)
        .where(
          and(
            eq(financeBoardExpenseAccounts.financeBoardId, id),
            eq(financeBoardExpenseAccounts.accountId, accountId),
          ),
        );
    });
  } catch (error) {
    if (error instanceof PlanItemError) return;
    throw error;
  }
  rev(id);
}

export async function addFinanceSourceAction(
  id: number,
  _prev: State,
  formData: FormData,
): Promise<State> {
  const { user, fb } = await requireFinanceManage(id);
  if (!fb.legacySources) return { error: LEGACY_FINANCE_ONLY };
  const boardId = parseDbId(formData.get("boardId"));
  if (boardId == null) return { error: "Bitte ein Board auswählen." };
  const board = await getBoardById(boardId);
  if (!board || !(await canAccessBoard(user, board))) return { error: "Das Board ist nicht verfügbar." }; // nur eigene Boards
  const rawAcc = String(formData.get("accountId") ?? "").trim();
  const accountId = rawAcc ? parseDbId(rawAcc) : null;
  if (rawAcc && accountId == null) return { error: "Das Konto ist nicht verfügbar." };
  try {
    await db.transaction(async (tx) => {
      const liveFb = await lockOpenFinanceBoard(tx, id, true);
      if (liveFb.cashbookId && (!board.isApplicationBoard || !accountId)) {
        throw new PlanItemError("Bitte ein Antragsboard und ein zugehöriges Konto auswählen.");
      }
      if (accountId && !(await tx.select({ id: accounts.id }).from(accounts).where(trashAnd(activeRows.accounts, eq(accounts.id, accountId)))).length) {
        throw new PlanItemError("Das Konto ist nicht verfügbar.");
      }
      await tx
        .insert(financeBoardSources)
        .values({ financeBoardId: id, boardId, accountId })
        .onConflictDoNothing();
    });
  } catch (error) {
    if (error instanceof PlanItemError) return { error: error.message };
    throw error;
  }
  rev(id);
  return { success: "Quell-Board hinzugefügt." };
}

export async function removeFinanceSourceAction(
  id: number,
  boardId: number,
): Promise<void> {
  const { fb } = await requireFinanceManage(id);
  if (!fb.legacySources || parseDbId(boardId) == null) return;
  try {
    await db.transaction(async (tx) => {
      await lockOpenFinanceBoard(tx, id, true);
      await tx
        .delete(financeBoardSources)
        .where(
          and(
            eq(financeBoardSources.financeBoardId, id),
            eq(financeBoardSources.boardId, boardId),
          ),
        );
    });
  } catch (error) {
    if (error instanceof PlanItemError) return;
    throw error;
  }
  rev(id);
}

export async function setFinanceSourceExpiredStatusAction(
  id: number,
  boardId: number,
  _prev: State,
  formData: FormData,
): Promise<State> {
  const { fb } = await requireFinanceManage(id);
  if (!fb.legacySources) return { error: LEGACY_FINANCE_ONLY };
  if (parseDbId(boardId) == null) return { error: "Das Quell-Board ist nicht verfügbar." };
  const raw = formData.get("expiredStatusId");
  if (typeof raw !== "string") return { error: "Ungültige Spalte." };
  const statusId = raw === "" ? null : Number(raw);
  if (
    statusId !== null &&
    (!Number.isSafeInteger(statusId) || statusId < 1 || statusId > 2_147_483_647)
  ) {
    return { error: "Ungültige Spalte." };
  }
  const { accessible } = await resolveSourceBoards(fb);
  if (!accessible.some((source) => source.id === boardId)) {
    return { error: "Das Quell-Board ist nicht verfügbar." };
  }
  try {
    await db.transaction(async (tx) => {
      await lockOpenFinanceBoard(tx, id, true);
      if (statusId !== null) {
        const [status] = await tx
          .select({ id: boardStatuses.id })
          .from(boardStatuses)
          .where(trashAnd(activeRows.boardStatuses, and(eq(boardStatuses.id, statusId), eq(boardStatuses.boardId, boardId))));
        if (!status) throw new PlanItemError("Die Spalte gehört nicht zu diesem Quell-Board.");
      }
      await tx
        .update(financeBoardSources)
        .set({ expiredStatusId: statusId })
        .where(
          and(eq(financeBoardSources.financeBoardId, id), eq(financeBoardSources.boardId, boardId)),
        );
    });
  } catch (error) {
    if (error instanceof PlanItemError) return { error: error.message };
    throw error;
  }
  rev(id);
  return { success: "Verfallen-Spalte gespeichert." };
}

// --- Freigaben ----------------------------------------------------------
export async function addFinanceAccessUserAction(
  id: number,
  formData: FormData,
): Promise<void> {
  await requireFinanceManage(id);
  const accessLevel = parseAccessLevel(formData.get("accessLevel"));
  if (!accessLevel) return;
  const userId = Number(formData.get("userId"));
  if (!Number.isSafeInteger(userId) || userId < 1 || userId > 2147483647) return;
  let saved = false;
  try {
    await db.transaction(async (tx) => {
      await lockOpenFinanceBoard(tx, id);
      const [u] = await tx
        .select({ id: users.id })
        .from(users)
        .where(and(eq(users.id, userId), eq(users.isActive, true), eq(users.isSystem, false)))
        .limit(1);
      if (!u) return;
      await tx.insert(financeBoardAccess).values({ financeBoardId: id, userId, accessLevel }).onConflictDoUpdate({ target: [financeBoardAccess.financeBoardId, financeBoardAccess.userId], set: { accessLevel } });
      saved = true;
    });
  } catch (error) {
    if (error instanceof PlanItemError) return;
    throw error;
  }
  if (saved) rev(id);
}

export async function addFinanceAccessGroupAction(
  id: number,
  formData: FormData,
): Promise<void> {
  await requireFinanceManage(id);
  const accessLevel = parseAccessLevel(formData.get("accessLevel"));
  if (!accessLevel) return;
  const groupId = Number(formData.get("groupId"));
  if (!Number.isSafeInteger(groupId) || groupId < 1 || groupId > 2147483647) return;
  let saved = false;
  try {
    await db.transaction(async (tx) => {
      await lockOpenFinanceBoard(tx, id);
      const [g] = await tx
        .select({ id: groups.id })
        .from(groups)
        .where(trashAnd(activeRows.groups, eq(groups.id, groupId)))
        .limit(1);
      if (!g) return;
      await tx.insert(financeBoardAccess).values({ financeBoardId: id, groupId, accessLevel }).onConflictDoUpdate({ target: [financeBoardAccess.financeBoardId, financeBoardAccess.groupId], set: { accessLevel } });
      saved = true;
    });
  } catch (error) {
    if (error instanceof PlanItemError) return;
    throw error;
  }
  if (saved) rev(id);
}

export async function removeFinanceAccessAction(
  id: number,
  accessId: number,
): Promise<void> {
  await requireFinanceManage(id);
  if (parseDbId(accessId) == null) return;
  try {
    await db.transaction(async (tx) => {
      await lockOpenFinanceBoard(tx, id);
      await tx
        .delete(financeBoardAccess)
        .where(
          and(
            eq(financeBoardAccess.id, accessId),
            eq(financeBoardAccess.financeBoardId, id),
          ),
        );
    });
  } catch (error) {
    if (error instanceof PlanItemError) return;
    throw error;
  }
  rev(id);
}

// --- Haushaltsplan ------------------------------------------------------
export async function addPlanItemAction(
  id: number,
  parentId: number | null,
  kind: "income" | "expense" = "expense",
): Promise<void> {
  await requireFinanceWrite(id);
  if (parentId != null && parseDbId(parentId) == null) return;
  // davon-Positionen erben die Art (Einnahme/Ausgabe) ihres Haushaltstitels und
  // erhalten nie eine eigene Titelnummer.
  let inserted = false;
  try {
    await db.transaction(async (tx) => {
      await lockOpenFinanceBoard(tx, id);
      let effectiveKind: "income" | "expense" = kind === "income" ? "income" : "expense";
      if (parentId) {
        const [p] = await tx
          .select({
            kind: financePlanItems.kind,
            boardId: financePlanItems.financeBoardId,
            parentId: financePlanItems.parentId,
          })
          .from(financePlanItems)
          .where(trashAnd(activeRows.financePlanItems, eq(financePlanItems.id, parentId)))
          .for("share");
        // Haushaltstitel muss zu DIESEM Finanzboard gehören (keine board-übergreifende
        // Verknüpfung über manipuliertes parentId) und selbst ein Titel sein (eine Ebene).
        if (!p || p.boardId !== id || p.parentId != null) return;
        effectiveKind = p.kind;
      }
      const [row] = await tx
        .select({ m: max(financePlanItems.position) })
        .from(financePlanItems)
        .where(trashAnd(activeRows.financePlanItems, eq(financePlanItems.financeBoardId, id)));
      await tx.insert(financePlanItems).values({
        financeBoardId: id,
        parentId: parentId ?? null,
        kind: effectiveKind,
        position: (row?.m ?? -1) + 1,
      });
      inserted = true;
    });
  } catch (error) {
    if (error instanceof PlanItemError) return;
    throw error;
  }
  if (inserted) rev(id);
}

async function planItemBoardId(itemId: number): Promise<number | null> {
  const [it] = await db
    .select({ fb: financePlanItems.financeBoardId })
    .from(financePlanItems)
    .where(trashAnd(activeRows.financePlanItems, eq(financePlanItems.id, itemId)))
    .limit(1);
  return it?.fb ?? null;
}

type PlanTx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Serialisiert Änderungen gegen ein paralleles Sperren der Finanzübersicht. */
async function lockOpenFinanceBoard(tx: PlanTx, fbId: number, requireLegacy = false) {
  const [fb] = await tx
    .select({ id: financeBoards.id, closedAt: financeBoards.closedAt, legacySources: financeBoards.legacySources, cashbookId: financeBoards.cashbookId })
    .from(financeBoards)
    .where(trashAnd(activeRows.financeBoards, eq(financeBoards.id, fbId)))
    .for("share");
  if (!fb || fb.closedAt) {
    throw new PlanItemError("Diese Finanzübersicht ist abgeschlossen und kann nicht mehr geändert werden.");
  }
  if (requireLegacy && !fb.legacySources) {
    throw new PlanItemError(LEGACY_FINANCE_ONLY);
  }
  return fb;
}

/** Summe der davon-Beträge eines Haushaltstitels (innerhalb der Transaktion gelesen). */
async function planDavonSum(tx: PlanTx, titleId: number): Promise<number | null> {
  const children = await tx
    .select({ plannedAmount: financePlanItems.plannedAmount })
    .from(financePlanItems)
    .where(trashAnd(activeRows.financePlanItems, eq(financePlanItems.parentId, titleId)));
  return davonSum(children);
}

/**
 * Hält den gespeicherten Ansatz eines Haushaltstitels synchron mit der Summe
 * seiner davon-Beträge. Ohne davon-Beträge bleibt der zuletzt gespeicherte
 * Ansatz stehen (er ist dann wieder manuell editierbar).
 */
async function syncPlanTitleAmount(tx: PlanTx, titleId: number): Promise<string | null> {
  const sum = await planDavonSum(tx, titleId);
  if (sum == null) return null;
  if (!davonSumWithinLimit(sum)) return "Die Summe der davon-Positionen ist zu groß (max. 20.000.000,00 €).";
  await tx.update(financePlanItems).set({ plannedAmount: sum }).where(eq(financePlanItems.id, titleId));
  return null;
}

class PlanItemError extends Error {}

export async function editPlanItemAction(
  itemId: number,
  _prev: State,
  formData: FormData,
): Promise<State> {
  const denied = "Position nicht verfügbar oder kein Schreibzugriff.";
  await requireUser();
  const validItemId = parseDbId(itemId);
  if (validItemId == null) return { error: denied };
  const fbId = await planItemBoardId(validItemId);
  if (!fbId) return { error: denied };
  try {
    await requireFinanceWrite(fbId);
  } catch (error) {
    if (isSessionExpired(error)) throw error;
    return { error: denied };
  }
  // Der Editor sendet nur geänderte Felder: Ein fehlendes Feld bleibt, wie es (evtl. inzwischen von einer anderen Person) gespeichert ist.
  const title = formData.has("title") ? sanitizeSingleLine(formData.get("title")).slice(0, 200) : undefined;
  const rawAmount = String(formData.get("plannedAmount") ?? "").trim();
  const parsedAmount = parseEuroToCents(rawAmount);
  const invalidAmount = rawAmount !== "" && parsedAmount === null;
  const plannedAmount = formData.has("plannedAmount") ? parsedAmount : undefined;
  try {
    await db.transaction(async (tx) => {
      await lockOpenFinanceBoard(tx, fbId);
      const [item] = await tx
        .select({ id: financePlanItems.id, parentId: financePlanItems.parentId, fb: financePlanItems.financeBoardId })
        .from(financePlanItems)
        .where(trashAnd(activeRows.financePlanItems, eq(financePlanItems.id, validItemId)))
        .limit(1);
      if (!item || item.fb !== fbId) throw new PlanItemError("Position nicht gefunden.");
      // Den Haushaltstitel sperren: serialisiert parallele Änderungen seiner
      // davon-Positionen, damit die gespeicherte Summe stimmt.
      const titleId = item.parentId ?? item.id;
      await tx.select({ id: financePlanItems.id }).from(financePlanItems).where(eq(financePlanItems.id, titleId)).for("update");
      if (item.parentId != null) {
        // davon-Position: nur Bezeichnung + Betrag. Eine gesendete Titelnummer
        // wird ignoriert; eine bisherige (Alt-)Nummer bleibt unverändert gespeichert.
        if (invalidAmount) throw new PlanItemError("Betrag ungültig oder zu groß (max. 20.000.000,00 €).");
        const patch: Partial<typeof financePlanItems.$inferInsert> = {};
        if (title !== undefined) patch.title = title;
        if (plannedAmount !== undefined) patch.plannedAmount = plannedAmount;
        if (Object.keys(patch).length === 0) return;
        await tx.update(financePlanItems).set(patch).where(eq(financePlanItems.id, validItemId));
        const error = await syncPlanTitleAmount(tx, titleId);
        if (error) throw new PlanItemError(error);
        return;
      }
      // Ohne äußere Leerzeichen: Buchungen und Einplanungen speichern die Titelnummer ebenso.
      const haushaltstitel = formData.has("haushaltstitel") ? sanitizeSingleLine(formData.get("haushaltstitel")).slice(0, 60).trim() : undefined;
      const sum = await planDavonSum(tx, item.id);
      if (sum != null) {
        // Ansatz = Summe der davon-Beträge; eine manuelle Eingabe wird ignoriert.
        if (!davonSumWithinLimit(sum)) throw new PlanItemError("Die Summe der davon-Positionen ist zu groß (max. 20.000.000,00 €).");
        await tx.update(financePlanItems).set({ ...(haushaltstitel !== undefined ? { haushaltstitel } : {}), ...(title !== undefined ? { title } : {}), plannedAmount: sum }).where(eq(financePlanItems.id, validItemId));
        return;
      }
      // Nicht-leere, aber ungültige/zu große Eingabe NICHT still als „leer" speichern.
      if (invalidAmount) throw new PlanItemError("Betrag ungültig oder zu groß (max. 20.000.000,00 €).");
      const patch: Partial<typeof financePlanItems.$inferInsert> = {};
      if (haushaltstitel !== undefined) patch.haushaltstitel = haushaltstitel;
      if (title !== undefined) patch.title = title;
      if (plannedAmount !== undefined) patch.plannedAmount = plannedAmount;
      if (Object.keys(patch).length === 0) return;
      await tx.update(financePlanItems).set(patch).where(eq(financePlanItems.id, validItemId));
    });
  } catch (error) {
    if (error instanceof PlanItemError) return { error: error.message };
    throw error;
  }
  rev(fbId);
  return { success: "Gespeichert." };
}

export async function deletePlanItemAction(itemId: number): Promise<void> {
  await requireUser();
  const validItemId = parseDbId(itemId);
  if (validItemId == null) return;
  const fbId = await planItemBoardId(validItemId);
  if (!fbId) return;
  // Fehlenden Zugriff identisch zu fehlender Position behandeln (kein HTTP-200-vs.-404-Existenzorakel).
  try {
    await requireFinanceWrite(fbId);
  } catch (error) {
    if (isSessionExpired(error)) throw error;
    return;
  }
  let deleted = false;
  try {
    await db.transaction(async (tx) => {
      await lockOpenFinanceBoard(tx, fbId);
      const [item] = await tx
        .select({ parentId: financePlanItems.parentId, fb: financePlanItems.financeBoardId })
        .from(financePlanItems)
        .where(trashAnd(activeRows.financePlanItems, eq(financePlanItems.id, validItemId)))
        .limit(1);
      if (!item || item.fb !== fbId) return;
      if (item.parentId != null) await tx.select({ id: financePlanItems.id }).from(financePlanItems).where(eq(financePlanItems.id, item.parentId)).for("update");
      await tx.delete(financePlanItems).where(eq(financePlanItems.id, validItemId));
      // Löschen einer davon-Position aktualisiert den Ansatz ihres Haushaltstitels.
      if (item.parentId != null) await syncPlanTitleAmount(tx, item.parentId);
      deleted = true;
    });
  } catch (error) {
    if (error instanceof PlanItemError) return;
    throw error;
  }
  if (deleted) rev(fbId);
}

// --- Restbetrag zum Jahresende ------------------------------------------

/**
 * Legt den Restbetrag zum Jahresende eines Ausgaben-Haushaltstitels fest oder
 * ändert ihn. `previousItemId` ist der Titel, an dem der Restbetrag bisher hing
 * (Wechsel des Titels in einer Zeile): Er wird in derselben Transaktion geleert.
 * Beide Titelzeilen werden gesperrt (aufsteigend, deadlock-frei), damit parallele
 * Änderungen nicht zwei Zeilen auf denselben Titel legen.
 */
export async function saveYearEndReserveAction(
  fbId: number,
  previousItemId: number | null,
  _prev: State,
  formData: FormData,
): Promise<State> {
  await requireFinanceWrite(fbId);
  const input = parseYearEndReserveInput(formData, previousItemId);
  if ("error" in input) return { error: input.error };
  const { itemId, amount, previous } = input;
  try {
    await db.transaction(async (tx) => {
      await lockOpenFinanceBoard(tx, fbId);
      const ids = [...new Set([itemId, previous].filter((v): v is number => v != null))].sort((a, b) => a - b);
      const rows = await tx
        .select({ id: financePlanItems.id, fb: financePlanItems.financeBoardId, parentId: financePlanItems.parentId, kind: financePlanItems.kind, reserve: financePlanItems.yearEndReserve })
        .from(financePlanItems)
        .where(trashAnd(activeRows.financePlanItems, inArray(financePlanItems.id, ids)))
        .orderBy(financePlanItems.id)
        .for("update");
      const target = rows.find((r) => r.id === itemId);
      if (!target || target.fb !== fbId || !canCarryYearEndReserve(target)) throw new PlanItemError("Bitte einen Ausgaben-Haushaltstitel auswählen.");
      if (target.id !== previous && target.reserve != null) throw new PlanItemError("Für diesen Haushaltstitel ist bereits ein Restbetrag festgelegt.");
      await tx.update(financePlanItems).set({ yearEndReserve: amount }).where(eq(financePlanItems.id, target.id));
      const old = previous != null && previous !== target.id ? rows.find((r) => r.id === previous) : undefined;
      if (old && old.fb === fbId) await tx.update(financePlanItems).set({ yearEndReserve: null }).where(eq(financePlanItems.id, old.id));
    });
  } catch (error) {
    if (error instanceof PlanItemError) return { error: error.message };
    throw error;
  }
  rev(fbId);
  return { success: "Gespeichert." };
}

/** Entfernt den Restbetrag zum Jahresende eines Haushaltstitels (der Titel bleibt). */
export async function removeYearEndReserveAction(fbId: number, itemId: number): Promise<void> {
  await requireFinanceWrite(fbId);
  if (parseDbId(itemId) == null) return;
  let updated = false;
  try {
    await db.transaction(async (tx) => {
      await lockOpenFinanceBoard(tx, fbId);
      await tx
        .update(financePlanItems)
        .set({ yearEndReserve: null })
        .where(trashAnd(activeRows.financePlanItems, and(eq(financePlanItems.id, itemId), eq(financePlanItems.financeBoardId, fbId))));
      updated = true;
    });
  } catch (error) {
    if (error instanceof PlanItemError) return;
    throw error;
  }
  if (updated) rev(fbId);
}

export async function updateFinanceAccessLevelAction(id: number, accessId: number, formData: FormData): Promise<void> {
  await requireFinanceManage(id);
  const accessLevel = parseAccessLevel(formData.get("accessLevel"));
  if (!accessLevel || parseDbId(accessId) == null) return;
  try {
    await db.transaction(async (tx) => {
      await lockOpenFinanceBoard(tx, id);
      await tx.update(financeBoardAccess).set({ accessLevel }).where(and(eq(financeBoardAccess.id, accessId), eq(financeBoardAccess.financeBoardId, id)));
    });
  } catch (error) {
    if (error instanceof PlanItemError) return;
    throw error;
  }
  rev(id);
}
