// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { savePersonalOrder } from "@/lib/board-order";
import { requireUser } from "@/lib/auth";
import { sanitizeMultiLine, sanitizeSingleLine } from "@/lib/text";
import {
  createInventoryBoard,
  getAccessibleInventoryBoards,
} from "@/lib/inventory";

export type State = { error?: string };

const boardSchema = z.object({
  name: z.preprocess(sanitizeSingleLine, z.string().min(1, "Name erforderlich.").max(120, "Der Name darf höchstens 120 Zeichen haben.")),
  description: z.preprocess(sanitizeMultiLine, z.string().max(500, "Die Beschreibung darf höchstens 500 Zeichen haben.")),
});

export async function createInventoryBoardAction(
  _prev: State,
  formData: FormData,
): Promise<State> {
  const user = await requireUser();
  const parsed = boardSchema.safeParse({
    name: formData.get("name"),
    description: formData.get("description"),
  });
  if (!parsed.success) {
    return { error: parsed.error.issues[0]?.message ?? "Ungültige Eingabe." };
  }
  const id = await createInventoryBoard(
    user.id,
    parsed.data.name,
    parsed.data.description || null,
  );
  redirect(`/intern/inventar/${id}`);
}

/** Persönliche Inventar-Reihenfolge speichern (nur zugängliche Boards). */
export async function reorderInventoryBoardsAction(
  orderedIds: number[],
): Promise<void> {
  const user = await requireUser();
  const visible = (await getAccessibleInventoryBoards(user)).map((board) => board.id);
  await savePersonalOrder("inventory_board", user.id, orderedIds, visible);
  revalidatePath("/intern/inventar");
}
