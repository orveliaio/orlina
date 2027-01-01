// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

"use server";

import { CardMoveError, lockColumnOrder, lockOpenBoard, moveCard } from "@/lib/card-move";
import { LoanCapacityError } from "@/lib/inventory-loans";
import { activeRows } from "@/lib/trash-visibility";
import { and as trashAnd } from "drizzle-orm";
import { effectiveDoneStatusId } from "@/lib/board-trigger-policy";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { and, asc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/lib/db";
import { cards, cardActivity, boardStatuses } from "@/lib/db/schema";
import { requireUser } from "@/lib/auth";
import { canEditBoard, getBoardById } from "@/lib/authz";
import { createBoardFromTemplate } from "@/lib/boards";
import { generateToken, isTokenConflict } from "@/lib/token";
import { assignCardNumber } from "@/lib/numbering";
import { doneSinceForStatus } from "@/lib/done-archive";
import { parseDbId } from "@/lib/ids";
import { sanitizeMultiLine, sanitizeSingleLine } from "@/lib/text";

export type State = { error?: string; success?: string };

const boardSchema = z.object({
  name: z.preprocess(sanitizeSingleLine, z.string().min(1, "Bitte einen Board-Namen angeben.").max(120, "Der Name darf höchstens 120 Zeichen haben.")),
  description: z.string().max(500, "Die Beschreibung darf höchstens 500 Zeichen haben.").optional().transform((value) => value && sanitizeMultiLine(value)),
});

export async function createBoardAction(
  _prev: State,
  formData: FormData,
): Promise<State> {
  const user = await requireUser();
  const parsed = boardSchema.safeParse({
    name: formData.get("name"),
    description: formData.get("description") || undefined,
  });
  if (!parsed.success) {
    return { error: parsed.error.issues[0]?.message ?? "Ungültige Eingabe." };
  }
  const rawTpl = String(formData.get("templateId") ?? "").trim();
  const templateId = rawTpl ? parseDbId(rawTpl) : null;
  if (rawTpl && templateId == null) return { error: "Ungültige Vorlage." };
  const boardId = await createBoardFromTemplate(
    user.id,
    parsed.data.name,
    parsed.data.description ?? null,
    templateId,
  );
  redirect(`/intern/board/${boardId}`);
}

/**
 * Karte verschieben/sortieren (Drag&Drop).
 * `orderedIds` = gewünschte Reihenfolge der Karten-IDs in der Zielspalte
 * (inkl. der bewegten Karte). Fehlende Karten der Spalte werden hinten
 * angehängt, sodass durch Filter ausgeblendete Karten nicht verloren gehen.
 */
export async function moveCardAction(
  cardId: number,
  statusId: number,
  orderedIds: number[],
): Promise<{ error?: string }> {
  const user = await requireUser();
  try {
    const moved = await moveCard(user, cardId, statusId, orderedIds);
    if (moved) revalidatePath(`/intern/board/${moved.boardId}`);
    return {};
  } catch (error) {
    // Der Text geworfener Fehler erreicht den Browser im Produktionsbetrieb nicht.
    if (error instanceof LoanCapacityError || error instanceof CardMoveError) return { error: error.message };
    throw error;
  }
}

/** Legt sofort eine leere Karte ("Neue Karte") in der ersten Spalte an und gibt die ID zurück. */
export async function createBlankCardAction(
  boardId: number,
): Promise<{ id?: number; error?: string }> {
  const user = await requireUser();
  const board = await getBoardById(boardId);
  if (!board || !(await canEditBoard(user, board))) {
    return { error: "Kein Zugriff auf dieses Board." };
  }
  // Leihkarten entstehen nur mit einem Vorgang; ohne ihn ließe sich die Karte nicht mehr löschen.
  if (board.inventoryBoardId != null) return { error: "Leihvorgang-Karten bitte über das Inventar verwalten." };
  // Karte + Aktivitätseintrag atomar unter Spalten- und Board-Sperre anlegen; Token-Kollision wird durch
  // erneutes Würfeln abgefangen, sonst freundliche Fehlermeldung.
  let newId: number | undefined;
  try {
    for (let attempt = 0; ; attempt++) {
      try {
        newId = await db.transaction(async (tx) => {
          await lockColumnOrder(tx, boardId);
          await lockOpenBoard(tx, board);
          const [firstStatus] = await tx
            .select({ id: boardStatuses.id })
            .from(boardStatuses)
            .where(trashAnd(activeRows.boardStatuses, eq(boardStatuses.boardId, boardId)))
            .orderBy(asc(boardStatuses.position))
            .limit(1);
          if (!firstStatus) throw new CardMoveError("Board hat keine Spalten.");
          const [maxRow] = await tx
            .select({ m: sql<number>`coalesce(max(${cards.position}), -1)` })
            .from(cards)
            .where(trashAnd(activeRows.cards, and(eq(cards.boardId, boardId), eq(cards.statusId, firstStatus.id))));
          const [c] = await tx
            .insert(cards)
            .values({
              boardId,
              statusId: firstStatus.id,
              title: "Neue Karte",
              applicant: "",
              token: generateToken(),
              creatorUserId: user.id,
              accountId: board.defaultAccountId ?? null,
              position: (maxRow?.m ?? -1) + 1,
              doneSince: doneSinceForStatus(effectiveDoneStatusId(board), firstStatus.id, null),
            })
            .returning({ id: cards.id });
          await tx.insert(cardActivity).values({
            cardId: c.id,
            userId: user.id,
            type: "created",
            detail: "Karte erstellt",
          });
          return c.id;
        });
        break;
      } catch (e) {
        if (isTokenConflict(e) && attempt < 5) continue;
        throw e;
      }
    }
  } catch (e) {
    if (e instanceof CardMoveError) return { error: e.message };
    return { error: "Karte konnte nicht angelegt werden. Bitte erneut versuchen." };
  }
  revalidatePath(`/intern/board/${boardId}`);
  return { id: newId! };
}

/**
 * Wird beim Behalten einer neuen Karte aufgerufen (Fertig/Schließen, NICHT
 * beim Verwerfen). Vergibt die Antragsnummer, falls für das Board aktiviert
 * und noch keine gesetzt ist — so verbraucht Verwerfen nie eine Nummer.
 */
export async function finalizeNewCardAction(cardId: number): Promise<void> {
  const user = await requireUser();
  if (!Number.isSafeInteger(cardId) || cardId < 1 || cardId > 2_147_483_647) return;
  const [card] = await db.select().from(cards).where(trashAnd(activeRows.cards, eq(cards.id, cardId))).limit(1);
  if (!card || card.lockedAt) return;
  const board = await getBoardById(card.boardId);
  if (!board || board.inventoryBoardId != null || !(await canEditBoard(user, board))) return;
  await assignCardNumber(card.boardId, cardId);
  revalidatePath(`/intern/board/${card.boardId}`);
  revalidatePath(`/intern/card/${cardId}`);
}
