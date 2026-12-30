// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

"use server";
import { deleteConfirmationError } from "@/lib/confirmation";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { requireUser } from "@/lib/auth";
import { isSessionExpired } from "@/lib/auth/session-expired";
import {
  canEditInventoryBoard,
  getInventoryBoardById,
} from "@/lib/inventory";
import {
  getAvailableItemQuantity,
  getInventoryItemById,
} from "@/lib/inventory-items";
import { parseDbId } from "@/lib/ids";
import { CardMoveError, moveCard } from "@/lib/card-move";
import { isCalendarDate, isCalendarDateTime, LOAN_TEXT_LIMITS } from "@/lib/inventory-input";
import { sanitizeMultiLine, sanitizeSingleLine } from "@/lib/text";
import {
  addLoanItem,
  approveLoan,
  createDefect,
  createLoan,
  deleteDefect,
  deleteLoan,
  getDefectById,
  getLoanById,
  LoanCapacityError,
  rejectLoan,
  removeLoanItem,
  returnLoan,
  setDefectResolved,
  setLoanBorrowerNote,
} from "@/lib/inventory-loans";
import type { InventoryItem } from "@/lib/db/schema";

async function assertItemAccess(itemId: number): Promise<{
  userId: number;
  item: InventoryItem;
}> {
  const user = await requireUser();
  const item = await getInventoryItemById(itemId);
  if (!item) throw new Error("Kein Zugriff.");
  const board = await getInventoryBoardById(item.boardId);
  if (!board || !(await canEditInventoryBoard(user, board))) {
    throw new Error("Kein Zugriff.");
  }
  return { userId: user.id, item };
}

function revItem(item: InventoryItem) {
  revalidatePath(`/intern/inventar/item/${item.id}`);
  revalidatePath(`/intern/inventar/${item.boardId}`);
}

function text(fd: FormData, k: string, max: number, clean = sanitizeSingleLine): string | null {
  return clean(fd.get(k)).slice(0, max) || null;
}

// --- Entleihvorgänge ----------------------------------------------------

export type LoanActionState = { error?: string; ok?: boolean };

export async function createLoanAction(_prev: LoanActionState, fd: FormData): Promise<LoanActionState> {
  const itemId = Number(fd.get("itemId"));
  const { userId, item } = await assertItemAccess(itemId);
  const borrower = text(fd, "borrower", LOAN_TEXT_LIMITS.borrower);
  if (!borrower) return { error: "Bitte gib an, wer den Gegenstand ausleiht." };
  // Datum (YYYY-MM-DD) oder Datum + Uhrzeit; beides darf leer bleiben.
  const [startDate, endDate] = ["startDate", "endDate"].map((key) => String(fd.get(key) ?? "").trim());
  if ([startDate, endDate].some((value) => value && !isCalendarDate(value) && !isCalendarDateTime(value))) {
    return { error: "Bitte wähle einen gültigen Zeitraum." };
  }
  if (startDate && endDate && endDate <= startDate) return { error: "Das Ende der Ausleihe muss nach dem Beginn liegen." };
  // Mengen-Gegenstand: gewünschte Anzahl (1..verfügbar). Einzel-Item bleibt 1.
  let quantity = 1;
  if (item.quantity > 1) {
    const raw = String(fd.get("quantity") ?? "").trim();
    if (!/^\d+$/.test(raw) || Number(raw) < 1) return { error: "Bitte gib eine gültige Stückzahl an." };
    quantity = Number(raw);
  }
  const available = await getAvailableItemQuantity(itemId);
  if (quantity > available) {
    return { error: available > 0 ? `Aktuell sind nur ${available} Stück verfügbar.` : "Dieser Gegenstand ist aktuell nicht verfügbar." };
  }
  try {
    await createLoan([{ itemId, quantity }], userId, {
      borrower,
      borrowerEmail: null,
      purpose: text(fd, "purpose", LOAN_TEXT_LIMITS.purpose),
      startDate: startDate || null,
      endDate: endDate || null,
      notes: text(fd, "notes", 2000, sanitizeMultiLine),
    });
  } catch (e) {
    // Die Menge wurde zwischen Vorprüfung und Anlage vergeben.
    if (!(e instanceof LoanCapacityError)) throw e;
    revItem(item);
    return { error: "Die gewünschte Menge wurde gerade vergeben. Bitte prüfe den aktuellen Bestand." };
  }
  revItem(item);
  return { ok: true };
}

/** Spalte der verknüpften Karte ändern; sie bestimmt den Stand des Vorgangs. */
export async function setLoanColumnAction(loanId: number, statusId: number): Promise<{ error?: string }> {
  const denied = "Vorgang nicht verfügbar oder kein Zugriff.";
  const user = await requireUser();
  const loan = await getLoanById(loanId);
  if (!loan?.cardId || parseDbId(statusId) == null) return { error: denied };
  const cardId = loan.cardId;
  let item;
  try {
    ({ item } = await assertItemAccess(loan.itemId));
  } catch (e) {
    if (isSessionExpired(e)) throw e;
    return { error: denied };
  }
  let moved;
  try {
    moved = await moveCard(user, cardId, statusId);
  } catch (e) {
    if (isSessionExpired(e)) throw e;
    if (e instanceof LoanCapacityError || e instanceof CardMoveError) return { error: e.message };
    console.error("[inventory] Spaltenwechsel fehlgeschlagen:", e instanceof Error ? e.message : "unbekannt");
  }
  if (!moved) return { error: "Die Spalte konnte nicht geändert werden. Bitte lade die Seite neu." };
  revItem(item);
  revalidatePath(`/intern/inventar/loan/${loan.id}`);
  revalidatePath(`/intern/board/${moved.boardId}`);
  return {};
}

export async function returnLoanAction(fd: FormData): Promise<void> {
  await requireUser();
  const loan = await getLoanById(Number(fd.get("loanId")));
  if (!loan) return;
  let item;
  try { ({ item } = await assertItemAccess(loan.itemId)); }
  catch (e) { if (isSessionExpired(e)) throw e; return; }
  await returnLoan(loan.id);
  revItem(item);
}

export async function deleteLoanAction(fd: FormData): Promise<{error?:string}|void> {
  return deleteLoanConfirmedAction(Number(fd.get("loanId")),fd.get("confirmation"));
}
export async function deleteLoanConfirmedAction(loanId:number,confirmation?:unknown):Promise<{error?:string}|void>{
  const denied="Vorgang nicht verfügbar oder kein Zugriff.";
  await requireUser();
  const invalid=deleteConfirmationError(confirmation);if(invalid)return invalid;
  const loan=await getLoanById(loanId);if(!loan)return {error:denied};
  let item,userId;
  try{({item,userId}=await assertItemAccess(loan.itemId));}catch(e){if(isSessionExpired(e))throw e;return {error:denied};}
  await deleteLoan(loan.id,userId);revItem(item);redirect(`/intern/inventar/item/${item.id}`);
}

export async function approveLoanAction(_prev: LoanActionState, fd: FormData): Promise<LoanActionState> {
  const denied = "Vorgang nicht verfügbar oder kein Zugriff.";
  await requireUser();
  const loan = await getLoanById(Number(fd.get("loanId")));
  if (!loan) return { error: denied };
  let item;
  try {
    ({ item } = await assertItemAccess(loan.itemId));
  } catch (e) {
    if (isSessionExpired(e)) throw e;
    return { error: denied };
  }
  const { error } = await approveLoan(loan.id);
  revItem(item);
  revalidatePath(`/intern/inventar/loan/${loan.id}`);
  return error ? { error } : { ok: true };
}

export async function rejectLoanAction(fd: FormData): Promise<void> {
  await requireUser();
  const loan = await getLoanById(Number(fd.get("loanId")));
  if (!loan) return;
  let item;
  try { ({ item } = await assertItemAccess(loan.itemId)); }
  catch (e) { if (isSessionExpired(e)) throw e; return; }
  await rejectLoan(loan.id);
  revItem(item);
}

export type BorrowerNoteState = { ok?: boolean; error?: string };

export async function setLoanBorrowerNoteAction(
  _prev: BorrowerNoteState,
  fd: FormData,
): Promise<BorrowerNoteState> {
  const denied = "Vorgang nicht verfügbar oder kein Zugriff.";
  await requireUser();
  const loan = await getLoanById(Number(fd.get("loanId")));
  if (!loan) return { error: denied };
  try {
    const { item } = await assertItemAccess(loan.itemId);
    const note = text(fd, "borrowerNote", 3000, sanitizeMultiLine);
    await setLoanBorrowerNote(loan.id, note);
    revItem(item);
    revalidatePath(`/intern/inventar/loan/${loan.id}`);
  } catch (e) {
    if (isSessionExpired(e)) throw e;
    return { error: denied };
  }
  return { ok: true };
}

/** Ein weiteres Stück derselben Gruppe dem Vorgang zuordnen (bestätigte Menge). */
export async function addLoanItemAction(fd: FormData): Promise<void> {
  await requireUser();
  const loan = await getLoanById(Number(fd.get("loanId")));
  if (!loan) return;
  let item;
  try { ({ item } = await assertItemAccess(loan.itemId)); }
  catch (e) { if (isSessionExpired(e)) throw e; return; }
  const itemId = parseDbId(fd.get("itemId"));
  if (itemId != null) await addLoanItem(loan.id, itemId);
  revItem(item);
  revalidatePath(`/intern/inventar/loan/${loan.id}`);
}

/** Ein zugeordnetes Stück aus dem Vorgang entfernen (mind. 1 bleibt). */
export async function removeLoanItemAction(fd: FormData): Promise<void> {
  await requireUser();
  const loan = await getLoanById(Number(fd.get("loanId")));
  if (!loan) return;
  let item;
  try { ({ item } = await assertItemAccess(loan.itemId)); }
  catch (e) { if (isSessionExpired(e)) throw e; return; }
  const itemId = parseDbId(fd.get("itemId"));
  if (itemId != null) await removeLoanItem(loan.id, itemId);
  revItem(item);
  revalidatePath(`/intern/inventar/loan/${loan.id}`);
}

// --- Mängel -------------------------------------------------------------

export async function createDefectAction(fd: FormData): Promise<void> {
  const itemId = Number(fd.get("itemId"));
  const { userId, item } = await assertItemAccess(itemId);
  const description = text(fd, "description", 1000);
  if (!description) return;
  await createDefect(itemId, userId, description);
  revItem(item);
}

export async function toggleDefectAction(fd: FormData): Promise<void> {
  await requireUser();
  const defect = await getDefectById(Number(fd.get("defectId")));
  if (!defect) return;
  let item;
  try { ({ item } = await assertItemAccess(defect.itemId)); }
  catch (e) { if (isSessionExpired(e)) throw e; return; }
  await setDefectResolved(defect.id, !defect.resolvedAt);
  revItem(item);
}

export async function deleteDefectAction(fd: FormData): Promise<void> {
  await requireUser();
  const defect = await getDefectById(Number(fd.get("defectId")));
  if (!defect) return;
  let item;
  try { ({ item } = await assertItemAccess(defect.itemId)); }
  catch (e) { if (isSessionExpired(e)) throw e; return; }
  await deleteDefect(defect.id);
  revItem(item);
}
