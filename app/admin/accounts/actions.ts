// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

"use server";

import { reportErrorMessage } from "@/lib/reports/errors";
import { moveToTrash } from "@/lib/trash";
import { activeRows } from "@/lib/trash-visibility";
import { and as trashAnd } from "drizzle-orm";

import { revalidatePath } from "next/cache";
import { eq, max } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/lib/db";
import { accounts, financeBoards } from "@/lib/db/schema";
import { isForeignKeyViolation, isUniqueViolation } from "@/lib/db-errors";
import { parseDbId } from "@/lib/ids";
import { sanitizeSingleLine } from "@/lib/text";
import { requireAdmin } from "@/lib/auth";
import { validIban } from "@/lib/cashbook/validation";

export type State = { error?: string; success?: string };

const nameSchema = z.object({
  name: z.preprocess(sanitizeSingleLine, z.string().min(1, "Bezeichnung erforderlich.").max(120, "Die Bezeichnung darf höchstens 120 Zeichen haben.")),
});

function parseIban(raw: FormDataEntryValue | null): { iban: string } | { error: string } {
  const normalized = typeof raw === "string" ? raw.replace(/\s+/g, "").toUpperCase() : "";
  if (!normalized || !validIban(normalized)) {
    return { error: "Bitte eine gültige IBAN eingeben." };
  }
  return { iban: normalized };
}

export async function createAccountAction(
  _prev: State,
  formData: FormData,
): Promise<State> {
  await requireAdmin();
  const parsed = nameSchema.safeParse({ name: formData.get("name") });
  if (!parsed.success) {
    return { error: parsed.error.issues[0]?.message ?? "Ungültig." };
  }
  const iban = parseIban(formData.get("iban"));
  if ("error" in iban) return iban;

  const exists = await db
    .select({ id: accounts.id })
    .from(accounts)
    .where(eq(accounts.name, parsed.data.name))
    .limit(1);
  if (exists.length) return { error: "Dieses Konto gibt es bereits." };

  const source = await parseFinanceBoard(formData.get("financeBoardId"));
  if ("error" in source) return source;
  const [row] = await db.select({ m: max(accounts.position) }).from(accounts).where(activeRows.accounts);
  try {
    await db
      .insert(accounts)
      .values({ name: parsed.data.name, iban: iban.iban, financeBoardId: source.id, position: (row?.m ?? -1) + 1 });
  } catch (error) {
    if (isUniqueViolation(error)) return { error: "Dieses Konto gibt es bereits." };
    if (isForeignKeyViolation(error)) return { error: "Das Finanzboard wurde zwischenzeitlich gelöscht. Bitte erneut auswählen." };
    throw error;
  }
  revalidatePath("/admin/accounts");
  revalidatePath("/intern/kassenbuch", "layout");
  return { success: `Konto „${parsed.data.name}" angelegt.` };
}

export async function updateAccountIbanAction(
  accountId: number,
  _prev: State,
  formData: FormData,
): Promise<State> {
  await requireAdmin();
  if (parseDbId(accountId) == null) return { error: "Konto nicht gefunden." };
  const iban = parseIban(formData.get("iban"));
  if ("error" in iban) return iban;
  const rows = await db
    .update(accounts)
    .set({ iban: iban.iban })
    .where(trashAnd(activeRows.accounts, eq(accounts.id, accountId)))
    .returning({ id: accounts.id });
  if (!rows.length) return { error: "Konto nicht gefunden." };
  revalidatePath("/admin/accounts");
  revalidatePath("/intern/kassenbuch", "layout");
  return { success: "IBAN gespeichert." };
}

export async function renameAccountAction(
  accountId: number,
  _prev: State,
  formData: FormData,
): Promise<State> {
  await requireAdmin();
  if (parseDbId(accountId) == null) return { error: "Konto nicht gefunden." };
  const parsed = nameSchema.safeParse({ name: formData.get("name") });
  if (!parsed.success) {
    return { error: parsed.error.issues[0]?.message ?? "Ungültig." };
  }
  const clash = await db
    .select({ id: accounts.id })
    .from(accounts)
    .where(eq(accounts.name, parsed.data.name))
    .limit(1);
  if (clash[0] && clash[0].id !== accountId) {
    return { error: "Diese Bezeichnung ist bereits vergeben." };
  }
  try {
    const rows = await db
      .update(accounts)
      .set({ name: parsed.data.name })
      .where(trashAnd(activeRows.accounts, eq(accounts.id, accountId)))
      .returning({ id: accounts.id });
    if (!rows.length) return { error: "Konto nicht gefunden." };
  } catch (error) {
    if (isUniqueViolation(error)) return { error: "Diese Bezeichnung ist bereits vergeben." };
    throw error;
  }
  revalidatePath("/admin/accounts");
  return { success: "Umbenannt." };
}

export async function deleteAccountAction(accountId: number, confirmation?: unknown): Promise<State | void> {
  const user=await requireAdmin();
  try { await moveToTrash(user, "account", accountId, confirmation); }
  catch(error) { return {error:reportErrorMessage(error, "Verschieben in den Papierkorb fehlgeschlagen.", "admin/accounts")}; }
  revalidatePath("/admin/accounts"); revalidatePath("/intern", "layout"); revalidatePath("/");
}

async function parseFinanceBoard(value: FormDataEntryValue | null): Promise<{id:number|null}|{error:string}> {
  if(value == null || value === "")return {id:null};
  const id=typeof value === "string" && /^\d+$/.test(value) ? Number(value) : NaN;
  if(!Number.isSafeInteger(id)||id<1||id>2147483647||!(await db.select({id:financeBoards.id}).from(financeBoards).where(trashAnd(activeRows.financeBoards, eq(financeBoards.id,id)))).length)return {error:"Bitte ein vorhandenes Finanzboard auswählen."};
  return {id};
}
export async function assignAccountFinanceBoardAction(accountId:number,_prev:State,formData:FormData):Promise<State> {
  await requireAdmin();
  if (parseDbId(accountId) == null) return { error: "Konto nicht gefunden." };
  const source=await parseFinanceBoard(formData.get("financeBoardId"));
  if("error" in source)return source;
  try {
    const rows=await db.update(accounts).set({financeBoardId:source.id}).where(trashAnd(activeRows.accounts, eq(accounts.id,accountId))).returning({id:accounts.id});
    if(!rows.length)return {error:"Konto nicht gefunden."};
  } catch(error) { if(isForeignKeyViolation(error))return {error:"Das Finanzboard wurde zwischenzeitlich gelöscht. Bitte erneut auswählen."}; throw error; }
  revalidatePath("/admin/accounts"); revalidatePath("/intern", "layout");
  return {success:"Finanzboard-Zuordnung gespeichert."};
}
