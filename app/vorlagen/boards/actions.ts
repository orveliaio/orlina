// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

"use server";

import { reportErrorMessage } from "@/lib/reports/errors";
import { moveToTrash } from "@/lib/trash";
import { activeRows } from "@/lib/trash-visibility";
import { and as trashAnd } from "drizzle-orm";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { and, asc, eq, max } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/lib/db";
import { boardTemplates, boardTemplateStatuses } from "@/lib/db/schema";
import { requireTemplateManager } from "@/lib/auth";
import { isUniqueViolation } from "@/lib/db-errors";
import { parseDbId } from "@/lib/ids";
import { sanitizeMultiLine, sanitizeSingleLine } from "@/lib/text";

export type State = { error?: string; success?: string };

// Der Name bleibt während der Aufbewahrung im Papierkorb belegt.
const NAME_TAKEN = "Es gibt bereits ein Template mit diesem Namen (auch im Papierkorb). Bitte einen anderen Namen wählen.";

const nameSchema = z.object({
  name: z.preprocess(sanitizeSingleLine, z.string().min(1, "Name erforderlich.").max(120, "Der Name darf höchstens 120 Zeichen haben.")),
  description: z.string().max(300, "Die Beschreibung darf höchstens 300 Zeichen haben.").optional().transform((value) => value && sanitizeMultiLine(value)),
});

function rev(templateId: number) {
  revalidatePath("/vorlagen/boards");
  revalidatePath(`/vorlagen/boards/${templateId}`);
}

export async function createTemplateAction(
  _prev: State,
  formData: FormData,
): Promise<State> {
  await requireTemplateManager();
  const parsed = nameSchema.safeParse({
    name: formData.get("name"),
    description: formData.get("description") || undefined,
  });
  if (!parsed.success) {
    return { error: parsed.error.issues[0]?.message ?? "Ungültig." };
  }
  let id: number;
  try {
    const [tpl] = await db
      .insert(boardTemplates)
      .values({ name: parsed.data.name, description: parsed.data.description ?? null })
      .returning({ id: boardTemplates.id });
    id = tpl.id;
  } catch (error) {
    if (isUniqueViolation(error)) return { error: NAME_TAKEN };
    throw error;
  }
  redirect(`/vorlagen/boards/${id}`);
}

export async function renameTemplateAction(
  templateId: number,
  _prev: State,
  formData: FormData,
): Promise<State> {
  await requireTemplateManager();
  if (parseDbId(templateId) == null) return { error: "Vorlage nicht gefunden." };
  const parsed = nameSchema.safeParse({
    name: formData.get("name"),
    description: formData.get("description") || undefined,
  });
  if (!parsed.success) {
    return { error: parsed.error.issues[0]?.message ?? "Ungültig." };
  }
  try {
    const updated = await db
      .update(boardTemplates)
      .set({ name: parsed.data.name, description: parsed.data.description ?? null })
      .where(trashAnd(activeRows.boardTemplates, eq(boardTemplates.id, templateId)))
      .returning({ id: boardTemplates.id });
    if (!updated.length) return { error: "Vorlage nicht gefunden." };
  } catch (error) {
    if (isUniqueViolation(error)) return { error: NAME_TAKEN };
    throw error;
  }
  rev(templateId);
  return { success: "Gespeichert." };
}

export async function deleteTemplateAction(templateId: number, confirmation?: unknown,entityName?:unknown): Promise<{ error?: string } | void> {
  const user=await requireTemplateManager();
  try { await moveToTrash(user, "board_template", templateId, confirmation,{entityName}); }
  catch(error) { return {error:reportErrorMessage(error, "Verschieben in den Papierkorb fehlgeschlagen.", "vorlagen/boards")}; }
  revalidatePath("/vorlagen/boards"); revalidatePath("/intern", "layout"); revalidatePath("/");
}

export async function addTemplateStatusAction(
  templateId: number,
  formData: FormData,
): Promise<void> {
  await requireTemplateManager();
  if (parseDbId(templateId) == null) return;
  const name = sanitizeSingleLine(formData.get("name")).slice(0, 120);
  if (!name) return;
  const [tpl] = await db.select({ id: boardTemplates.id }).from(boardTemplates).where(trashAnd(activeRows.boardTemplates, eq(boardTemplates.id, templateId))).limit(1);
  if (!tpl) return;
  const [row] = await db
    .select({ m: max(boardTemplateStatuses.position) })
    .from(boardTemplateStatuses)
    .where(trashAnd(activeRows.boardTemplateStatuses, eq(boardTemplateStatuses.templateId, templateId)));
  await db
    .insert(boardTemplateStatuses)
    .values({ templateId, name, position: (row?.m ?? -1) + 1 });
  rev(templateId);
}

export async function renameTemplateStatusAction(
  templateId: number,
  statusId: number,
  _prev: State,
  formData: FormData,
): Promise<State> {
  await requireTemplateManager();
  if (parseDbId(templateId) == null || parseDbId(statusId) == null) return { error: "Ungültige Spalte." };
  const name = sanitizeSingleLine(formData.get("name")).slice(0, 120);
  if (!name) return { error: "Name erforderlich." };
  const [tpl] = await db.select({ id: boardTemplates.id }).from(boardTemplates).where(trashAnd(activeRows.boardTemplates, eq(boardTemplates.id, templateId))).limit(1);
  if (!tpl) return { error: "Vorlage nicht gefunden." };
  const updated = await db
    .update(boardTemplateStatuses)
    .set({ name })
    .where(
      and(
        eq(boardTemplateStatuses.id, statusId),
        eq(boardTemplateStatuses.templateId, templateId),
      ),
    )
    .returning({ id: boardTemplateStatuses.id });
  if (!updated.length) return { error: "Spalte nicht gefunden." };
  rev(templateId);
  return { success: "Gespeichert." };
}

/** Komplette neue Reihenfolge der Spalten setzen (Drag&Drop). */
export async function reorderTemplateStatusesAction(
  templateId: number,
  orderedIds: number[],
): Promise<void> {
  await requireTemplateManager();
  if (parseDbId(templateId) == null) return;
  const [tpl] = await db.select({ id: boardTemplates.id }).from(boardTemplates).where(trashAnd(activeRows.boardTemplates, eq(boardTemplates.id, templateId))).limit(1);
  if (!tpl) return;
  const rows = await db
    .select({ id: boardTemplateStatuses.id })
    .from(boardTemplateStatuses)
    .where(trashAnd(activeRows.boardTemplateStatuses, eq(boardTemplateStatuses.templateId, templateId)));
  const valid = new Set(rows.map((r) => r.id));
  // Vom Client: nur eine Liste bekannter Spalten, jede höchstens einmal.
  const ordered = [...new Set(Array.isArray(orderedIds) ? orderedIds.filter((id) => valid.has(id)) : [])];
  for (const r of rows) if (!ordered.includes(r.id)) ordered.push(r.id);
  await db.transaction(async (tx) => {
    for (let i = 0; i < ordered.length; i++) {
      await tx
        .update(boardTemplateStatuses)
        .set({ position: i })
        .where(
          and(
            eq(boardTemplateStatuses.id, ordered[i]),
            eq(boardTemplateStatuses.templateId, templateId),
          ),
        );
    }
  });
  rev(templateId);
}

export async function deleteTemplateStatusAction(
  templateId: number,
  statusId: number,
): Promise<void> {
  await requireTemplateManager();
  if (parseDbId(templateId) == null || parseDbId(statusId) == null) return;
  const [tpl] = await db.select({ id: boardTemplates.id }).from(boardTemplates).where(trashAnd(activeRows.boardTemplates, eq(boardTemplates.id, templateId))).limit(1);
  if (!tpl) return;
  await db
    .delete(boardTemplateStatuses)
    .where(
      and(
        eq(boardTemplateStatuses.id, statusId),
        eq(boardTemplateStatuses.templateId, templateId),
      ),
    );
  rev(templateId);
}

/** Template inkl. Spalten duplizieren (Name „… - copy", bei Bedarf nummeriert). */
export async function duplicateTemplateAction(templateId: number): Promise<void> {
  await requireTemplateManager();
  if (parseDbId(templateId) == null) return;
  const [orig] = await db
    .select()
    .from(boardTemplates)
    .where(trashAnd(activeRows.boardTemplates, eq(boardTemplates.id, templateId)))
    .limit(1);
  if (!orig) return;

  const cols = await db
    .select()
    .from(boardTemplateStatuses)
    .where(trashAnd(activeRows.boardTemplateStatuses, eq(boardTemplateStatuses.templateId, templateId)))
    .orderBy(asc(boardTemplateStatuses.position));

  const copyName = (suffix: string) => orig.name.slice(0, 120 - suffix.length) + suffix;
  let newId: number | undefined;
  for (let attempt = 0; attempt < 5; attempt++) {
    // Eindeutigen Namen finden (boardTemplates.name ist UNIQUE, auch für Vorlagen im Papierkorb).
    const existing = new Set(
      (await db.select({ name: boardTemplates.name }).from(boardTemplates)).map(
        (r) => r.name,
      ),
    );
    let name = copyName(" - copy");
    for (let i = 2; existing.has(name); i++) name = copyName(` - copy ${i}`);
    try {
      await db.transaction(async (tx) => {
        const [tpl] = await tx
          .insert(boardTemplates)
          .values({ name, description: orig.description })
          .returning({ id: boardTemplates.id });
        newId = tpl.id;
        if (cols.length) {
          await tx.insert(boardTemplateStatuses).values(
            cols.map((c) => ({
              templateId: tpl.id,
              name: c.name,
              position: c.position,
              isArchiveTrigger: c.isArchiveTrigger,
              isLockColumn: c.isLockColumn,
              isReceiptTrigger: c.isReceiptTrigger,
              allowsAmendment: c.allowsAmendment,
              role: c.role,
            })),
          );
        }
      });
      break;
    } catch (error) {
      if (isUniqueViolation(error) && attempt < 4) continue;
      throw error;
    }
  }
  revalidatePath("/vorlagen/boards");
  if (newId) redirect(`/vorlagen/boards/${newId}`);
}

/**
 * Spaltenrollen einer Vorlage für Antragsboards (Migration 0121). Sie werden beim
 * Erstellen eines Antragsboards vorbelegt und dort noch einmal bestätigt.
 */
export async function saveTemplateRolesAction(templateId: number, _previous: { error?: string; success?: string }, form: FormData): Promise<{ error?: string; success?: string }> {
  await requireTemplateManager();
  if (parseDbId(templateId) == null) return { error: "Vorlage nicht gefunden." };
  const result = await db.transaction(async (tx) => {
    const [tpl] = await tx.select({ id: boardTemplates.id }).from(boardTemplates)
      .where(trashAnd(activeRows.boardTemplates, eq(boardTemplates.id, templateId))).for("update");
    if (!tpl) return { error: "Vorlage nicht gefunden." };
    const columns = await tx.select({ id: boardTemplateStatuses.id }).from(boardTemplateStatuses)
      .where(trashAnd(activeRows.boardTemplateStatuses, eq(boardTemplateStatuses.templateId, templateId)));
    const known = new Set(columns.map((column) => column.id));
    const pick = (key: string) => { const value = Number(form.get(key)); return known.has(value) ? value : null; };
    const list = (key: string) => [...new Set(form.getAll(key).map(Number))].filter((id) => known.has(id));
    const roles = { rejected: pick("rejected"), withdrawn: pick("withdrawn"), expired: pick("expired"), completed: pick("completed"), receipt_target: pick("receipt_target"), resubmit: pick("resubmit") };
    const singles = Object.values(roles).filter((id): id is number => id != null);
    if (new Set(singles).size !== singles.length) return { error: "Jede Spalte kann höchstens eine dieser Rollen haben." };
    await tx.update(boardTemplateStatuses).set({ role: null, isLockColumn: false, isReceiptTrigger: false, allowsAmendment: false }).where(eq(boardTemplateStatuses.templateId, templateId));
    for (const [role, id] of Object.entries(roles)) if (id != null) await tx.update(boardTemplateStatuses).set({ role: role as (typeof boardTemplateStatuses.$inferSelect)["role"] }).where(eq(boardTemplateStatuses.id, id));
    for (const id of list("lock")) await tx.update(boardTemplateStatuses).set({ isLockColumn: true }).where(eq(boardTemplateStatuses.id, id));
    for (const id of list("receipt")) await tx.update(boardTemplateStatuses).set({ isReceiptTrigger: true }).where(eq(boardTemplateStatuses.id, id));
    for (const id of list("amendment")) await tx.update(boardTemplateStatuses).set({ allowsAmendment: true }).where(eq(boardTemplateStatuses.id, id));
    return null;
  });
  if (result?.error) return result;
  rev(templateId);
  return { success: "Spaltenrollen gespeichert." };
}
