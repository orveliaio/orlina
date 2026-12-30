// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

"use server";
import { deleteConfirmationError } from "@/lib/confirmation";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { requireUser } from "@/lib/auth";
import { isSessionExpired } from "@/lib/auth/session-expired";
import {
  canEditInventoryBoard,
  getInventoryBoardById,
} from "@/lib/inventory";
import { getVisibleInventoryFieldKeys } from "@/lib/inventory-fields";
import {
  addInventoryOption,
  createInventoryItem,
  deleteInventoryItem,
  getInventoryItemById,
  OPTION_KINDS,
  updateInventoryItem,
  type ItemInput,
  type ItemPatch,
  type OptionKind,
} from "@/lib/inventory-items";
import { addInventoryAttachment } from "@/lib/inventory-attachments";
import { AUSWEIS_MIME } from "@/lib/constants";
import { validateUpload } from "@/lib/attachments";
import { formatCents, MAX_AMOUNT_CENTS, parseEuroToCents } from "@/lib/money";
import { parseDbId } from "@/lib/ids";
import { isCalendarDate } from "@/lib/inventory-input";
import { sanitizeMultiLine, sanitizeSingleLine } from "@/lib/text";

/** `skipped`: beim Anlegen nicht gespeicherte Kaufbelege mit Grund. */
export type ItemActionState = { error?: string; ok?: boolean; skipped?: string[] };

const MAX_QUANTITY = 1_000_000;
const MAX_RECEIPTS = 10;

function parseText(raw: FormDataEntryValue | null, clean = sanitizeSingleLine): string | null {
  return clean(raw).slice(0, 2000) || null;
}

/**
 * Aus dem Formular nur die am Board sichtbaren Felder übernehmen. Unlesbare
 * Angaben ergeben einen Fehlertext: Still geleert gingen gespeicherte Werte verloren.
 */
function readFields(formData: FormData, visible: Set<string>): ItemPatch | { error: string } {
  const out: ItemPatch = {};
  const value = (key: string) => String(formData.get(key) ?? "").trim();
  // Stückzahl ist immer verfügbar (nicht feld-gated).
  if (formData.has("quantity")) {
    out.quantity = /^\d{1,7}$/.test(value("quantity")) ? Number(value("quantity")) : 0;
    if (out.quantity < 1 || out.quantity > MAX_QUANTITY) return { error: `Bitte eine Stückzahl von 1 bis ${MAX_QUANTITY.toLocaleString("de-DE")} angeben.` };
  }
  if (visible.has("group"))
    out.groupName = parseText(formData.get("groupName"));
  if (visible.has("number")) out.number = parseText(formData.get("number"));
  if (visible.has("serial_number"))
    out.serialNumber = parseText(formData.get("serialNumber"));
  if (visible.has("condition")) {
    const cond = String(formData.get("condition") ?? "active");
    out.condition = ["active", "defect", "lost"].includes(cond)
      ? cond
      : "active";
    out.conditionNote = parseText(formData.get("conditionNote"));
  }
  if (visible.has("lendable")) out.lendable = formData.get("lendable") === "1";
  // Ob Standort und Kategorien zu diesem Inventar gehören, prüft das Speichern.
  if (visible.has("location")) out.locationId = parseDbId(formData.get("locationId"));
  if (visible.has("price")) {
    out.price = parseEuroToCents(value("price"));
    if (out.price == null && value("price")) return { error: `Bitte einen gültigen Einzelpreis angeben, z. B. 49,99 (höchstens ${formatCents(MAX_AMOUNT_CENTS)}).` };
  }
  if (visible.has("purchase_date")) {
    out.purchaseDate = value("purchaseDate") || null;
    if (out.purchaseDate && !isCalendarDate(out.purchaseDate)) return { error: "Bitte ein gültiges Kaufdatum wählen." };
  }
  if (visible.has("vendor")) out.vendor = parseText(formData.get("vendor"));
  if (visible.has("notes")) out.notes = parseText(formData.get("notes"), sanitizeMultiLine);
  if (visible.has("category"))
    out.categoryIds = formData.getAll("categoryIds").map(parseDbId).filter((id): id is number => id != null);
  return out;
}

async function requireAccess(boardId: number) {
  const user = await requireUser();
  const board = await getInventoryBoardById(boardId);
  if (!board || !(await canEditInventoryBoard(user, board))) {
    throw new Error("Kein Zugriff.");
  }
  return { user, board };
}

export async function createInventoryItemAction(
  _prev: ItemActionState,
  formData: FormData,
): Promise<ItemActionState> {
  const boardId = Number(formData.get("boardId"));
  let user;
  try {
    ({ user } = await requireAccess(boardId));
  } catch (e) {
    if (isSessionExpired(e)) throw e;
    return { error: "Kein Zugriff." };
  }

  const name = parseText(formData.get("name"));
  if (!name) return { error: "Bezeichnung erforderlich." };

  const visible = await getVisibleInventoryFieldKeys(boardId);
  const fields = readFields(formData, visible);
  if ("error" in fields) return { error: fields.error };
  const data: ItemInput = {
    name,
    groupName: fields.groupName ?? null,
    quantity: fields.quantity ?? 1,
    number: fields.number ?? null,
    serialNumber: fields.serialNumber ?? null,
    condition: fields.condition ?? "active",
    conditionNote: fields.conditionNote ?? null,
    lendable: fields.lendable ?? true,
    locationId: fields.locationId ?? null,
    price: fields.price ?? null,
    purchaseDate: fields.purchaseDate ?? null,
    vendor: fields.vendor ?? null,
    notes: fields.notes ?? null,
    categoryIds: fields.categoryIds ?? [],
  };
  const itemId = await createInventoryItem(boardId, user.id, data);

  // Kaufbelege, die direkt beim Anlegen hochgeladen wurden (optional). Der
  // Gegenstand besteht bereits; ausgelassene Dateien werden deshalb gemeldet.
  const receipts = formData
    .getAll("receiptFiles")
    .filter((f): f is File => f instanceof File && f.size > 0);
  const skipped: string[] = [];
  for (const [index, file] of receipts.entries()) {
    let reason = index >= MAX_RECEIPTS ? `Höchstens ${MAX_RECEIPTS} Dateien beim Anlegen.` : validateUpload(file, AUSWEIS_MIME);
    if (!reason) {
      try {
        await addInventoryAttachment(itemId, "receipt", file, user.id);
      } catch {
        reason = "Upload fehlgeschlagen.";
      }
    }
    if (reason) skipped.push(`${sanitizeSingleLine(file.name).slice(0, 200)}: ${reason}`);
  }

  revalidatePath(`/intern/inventar/${boardId}`);
  return skipped.length ? { ok: true, skipped } : { ok: true };
}

export async function updateInventoryItemAction(
  _prev: ItemActionState,
  formData: FormData,
): Promise<ItemActionState> {
  await requireUser();
  const itemId = Number(formData.get("itemId"));
  const item = await getInventoryItemById(itemId);
  if (!item) return { error: "Kein Zugriff." };
  try {
    await requireAccess(item.boardId);
  } catch (e) {
    if (isSessionExpired(e)) throw e;
    return { error: "Kein Zugriff." };
  }

  const name = parseText(formData.get("name"));
  if (!name) return { error: "Bezeichnung erforderlich." };

  const visible = await getVisibleInventoryFieldKeys(item.boardId);
  const patch = readFields(formData, visible);
  if ("error" in patch) return { error: patch.error };
  patch.name = name;
  const { error } = await updateInventoryItem(itemId, patch);
  if (error) return { error };
  revalidatePath(`/intern/inventar/${item.boardId}`);
  return { ok: true };
}

export async function deleteInventoryItemAction(
  _prev: ItemActionState,
  formData: FormData,
): Promise<ItemActionState> {
  await requireUser();
  const invalid=deleteConfirmationError(formData.get("confirmation"));if(invalid)return invalid;
  const itemId = Number(formData.get("itemId"));
  const item = await getInventoryItemById(itemId);
  if (!item) return { error: "Kein Zugriff." };
  let actorId: number;
  try {
    actorId = (await requireAccess(item.boardId)).user.id;
  } catch (e) {
    if (isSessionExpired(e)) throw e;
    return { error: "Kein Zugriff." };
  }
  await deleteInventoryItem(itemId, actorId);
  revalidatePath(`/intern/inventar/${item.boardId}`);
  // Die Seite des Gegenstands gibt es nicht mehr; ohne Weiterleitung erschiene „nicht gefunden“.
  if (formData.has("leaveAfterDelete")) redirect(`/intern/inventar/${item.boardId}`);
  return { ok: true };
}

const optionSchema = z.object({
  boardId: z.coerce.number().int().positive(),
  kind: z.enum(OPTION_KINDS),
  name: z.string().transform(sanitizeSingleLine).pipe(z.string().min(1, "Name erforderlich.").max(80, "Der Name darf höchstens 80 Zeichen haben.")),
});

/**
 * Neue Option (Kategorie/Standort/Entleihstatus) direkt beim Erfassen anlegen.
 * Gibt die Option zurück, damit der Client sie sofort auswählen kann.
 */
export async function addInventoryOptionAction(input: {
  boardId: number;
  kind: OptionKind;
  name: string;
}): Promise<{ id: number; name: string; kind: OptionKind } | { error: string }> {
  const parsed = optionSchema.safeParse(input);
  if (!parsed.success) {
    return { error: parsed.error.issues[0]?.message ?? "Ungültige Eingabe." };
  }
  try {
    await requireAccess(parsed.data.boardId);
  } catch (e) {
    if (isSessionExpired(e)) throw e;
    return { error: "Kein Zugriff." };
  }
  const opt = await addInventoryOption(
    parsed.data.boardId,
    parsed.data.kind,
    parsed.data.name,
  );
  if (!opt) return { error: "Die Auswahl konnte nicht angelegt werden. Bitte versuche es erneut." };
  revalidatePath(`/intern/inventar/${parsed.data.boardId}`);
  return { id: opt.id, name: opt.name, kind: opt.kind as OptionKind };
}
