// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

"use server";

import { reportErrorMessage } from "@/lib/reports/errors";
import { moveToTrash } from "@/lib/trash";
import { activeRows } from "@/lib/trash-visibility";
import { and as trashAnd } from "drizzle-orm";
import { isUniqueViolation } from "@/lib/db-errors";
import { parseDbId } from "@/lib/ids";
import { sanitizeSingleLine } from "@/lib/text";

import { revalidatePath } from "next/cache";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/lib/db";
import { groups, userGroups, users } from "@/lib/db/schema";
import { requireAdmin } from "@/lib/auth";

export type State = { error?: string; success?: string };

const NAME_TAKEN = "Gruppenname bereits vergeben.";

const groupSchema = z.object({
  name: z.preprocess(sanitizeSingleLine, z.string().min(1, "Name erforderlich.").max(60, "Der Name darf höchstens 60 Zeichen haben.")),
  description: z.preprocess(sanitizeSingleLine, z.string().max(300, "Die Beschreibung darf höchstens 300 Zeichen haben.")),
});

export async function createGroupAction(
  _prev: State,
  formData: FormData,
): Promise<State> {
  await requireAdmin();
  const parsed = groupSchema.safeParse({
    name: formData.get("name"),
    description: formData.get("description"),
  });
  if (!parsed.success) {
    return { error: parsed.error.issues[0]?.message ?? "Ungültig." };
  }
  const exists = await db
    .select({ id: groups.id })
    .from(groups)
    .where(eq(groups.name, parsed.data.name))
    .limit(1);
  if (exists.length) return { error: NAME_TAKEN };

  try {
    await db
      .insert(groups)
      .values({ name: parsed.data.name, description: parsed.data.description || null });
  } catch (e) {
    if (isUniqueViolation(e)) return { error: NAME_TAKEN };
    throw e;
  }
  revalidatePath("/admin/groups");
  return { success: `Gruppe „${parsed.data.name}" angelegt.` };
}

export async function renameGroupAction(
  groupId: number,
  _prev: State,
  formData: FormData,
): Promise<State> {
  await requireAdmin();
  if (parseDbId(groupId) == null) return { error: "Gruppe nicht gefunden." };
  const parsed = groupSchema.safeParse({
    name: formData.get("name"),
    description: formData.get("description"),
  });
  if (!parsed.success) {
    return { error: parsed.error.issues[0]?.message ?? "Ungültig." };
  }
  const [clash] = await db
    .select({ id: groups.id })
    .from(groups)
    .where(eq(groups.name, parsed.data.name))
    .limit(1);
  if (clash && clash.id !== groupId) {
    return { error: NAME_TAKEN };
  }
  try {
    const updated = await db
      .update(groups)
      .set({ name: parsed.data.name, description: parsed.data.description || null })
      .where(trashAnd(activeRows.groups, eq(groups.id, groupId)))
      .returning({ id: groups.id });
    if (!updated.length) return { error: "Gruppe nicht gefunden." };
  } catch (e) {
    if (isUniqueViolation(e)) return { error: NAME_TAKEN };
    throw e;
  }
  revalidatePath("/admin/groups");
  revalidatePath(`/admin/groups/${groupId}`);
  return { success: "Gespeichert." };
}

export async function deleteGroupAction(groupId: number, confirmation?: unknown,entityName?:unknown): Promise<{ error?: string } | void> {
  const user=await requireAdmin();
  try { await moveToTrash(user, "group", groupId, confirmation,{entityName}); }
  catch(error) { return {error:reportErrorMessage(error, "Verschieben in den Papierkorb fehlgeschlagen.", "admin/groups")}; }
  revalidatePath("/admin/groups"); revalidatePath("/intern", "layout"); revalidatePath("/");
}

export async function addMemberAction(
  groupId: number,
  formData: FormData,
): Promise<void> {
  await requireAdmin();
  const userId = parseDbId(formData.get("userId"));
  if (userId == null || parseDbId(groupId) == null) return;
  await db.transaction(async (tx) => {
    // Nur vorhandene Gruppen und wählbare Personen (wie die Auswahl der Seite);
    // sonst sauberer No-op statt FK-Fehler/500 bei manipuliertem FormData.
    const [group] = await tx.select({ id: groups.id }).from(groups).where(trashAnd(activeRows.groups, eq(groups.id, groupId))).for("share");
    const [u] = await tx
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.id, userId), eq(users.isActive, true), eq(users.isSystem, false)))
      .limit(1);
    if (!group || !u) return;
    await tx
      .insert(userGroups)
      .values({ groupId, userId })
      .onConflictDoNothing();
  });
  revalidatePath(`/admin/groups/${groupId}`);
}

export async function removeMemberAction(
  groupId: number,
  userId: number,
): Promise<void> {
  await requireAdmin();
  if (parseDbId(groupId) == null || parseDbId(userId) == null) return;
  const [group] = await db.select({ id: groups.id }).from(groups).where(trashAnd(activeRows.groups, eq(groups.id, groupId))).limit(1);
  if (!group) return;
  await db
    .delete(userGroups)
    .where(and(eq(userGroups.groupId, groupId), eq(userGroups.userId, userId)));
  revalidatePath(`/admin/groups/${groupId}`);
}
