// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

"use server";

import { revalidatePath } from "next/cache";
import { requireAdmin } from "@/lib/auth";
import {
  setOverviewMinPrice,
} from "@/lib/inventory-overview";
import { setConfirmedInventoryFlag } from "@/lib/inventory-visibility";
import { parseEuroToCents } from "@/lib/money";

export type MinPriceState = { error?: string; success?: string };

/** Mindestpreis setzen; ein leeres Feld bedeutet „kein Minimum". */
export async function setOverviewMinPriceAction(
  _prev: MinPriceState,
  formData: FormData,
): Promise<MinPriceState> {
  await requireAdmin();
  const raw = String(formData.get("minPrice") ?? "").trim();
  const minPrice = raw === "" ? 0 : parseEuroToCents(raw);
  if (minPrice == null) return { error: "Bitte einen gültigen Betrag angeben, z. B. 250,00." };
  await setOverviewMinPrice(minPrice);
  revalidatePath("/admin/inventar/gesamt");
  revalidatePath("/intern/inventar/gesamt");
  return { success: "Mindestpreis gespeichert." };
}

export async function toggleBoardOverviewAction(formData:FormData){
  await requireAdmin();
  const value=formData.get("include");if(value!=="0"&&value!=="1")return {error:"Ungültige Änderung."};
  return setBoardOverviewConfirmedAction(Number(formData.get("boardId")),value==="1",formData.get("confirmation"));
}
export async function setBoardOverviewConfirmedAction(boardId:number,enabled:boolean,confirmation?:unknown){
  const user=await requireAdmin();const result=await setConfirmedInventoryFlag(user,boardId,"includeInOverview",enabled,confirmation);
  revalidatePath("/admin/inventar/gesamt");revalidatePath("/intern/inventar/gesamt");return result;
}
