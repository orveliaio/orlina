// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

"use server";

import { activeRows } from "@/lib/trash-visibility";
import { effectiveDoneStatusId } from "@/lib/board-trigger-policy";
import { revalidatePath } from "next/cache";
import { and, asc, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { boardStatuses, cards } from "@/lib/db/schema";
import { requireUser } from "@/lib/auth";
import { canEditBoard, getBoardById } from "@/lib/authz";
import { doneSinceForStatus } from "@/lib/done-archive";
import { parseDbId } from "@/lib/ids";
import { CardMoveError, lockColumnOrder, lockOpenBoard } from "@/lib/card-move";

/** Holt eine archivierte Karte zurück aufs Board (erste Spalte, ans Ende). */
export async function restoreCardAction(
  boardId: number,
  cardId: number,
): Promise<void> {
  const user = await requireUser();
  if (parseDbId(cardId) == null) return;
  const board = await getBoardById(boardId);
  if (!board || !(await canEditBoard(user, board))) return;

  try {
    await db.transaction(async (tx) => {
      await lockColumnOrder(tx, boardId);
      await lockOpenBoard(tx, board);
      // Nur eine weiterhin weggeräumte Karte: Eine veraltete Archivseite setzte sie sonst zurück in die erste Spalte.
      const [card] = await tx
        .select({ id: cards.id, lockedAt: cards.lockedAt, statusId: cards.statusId })
        .from(cards)
        .where(and(activeRows.cards, eq(cards.id, cardId), eq(cards.boardId, boardId), isNotNull(cards.archivedAt)))
        .for("update");
      if (!card) return;
      let targetStatusId = card.statusId;
      if (!card.lockedAt) {
        const [first] = await tx
          .select({ id: boardStatuses.id })
          .from(boardStatuses)
          .where(and(activeRows.boardStatuses, eq(boardStatuses.boardId, boardId)))
          .orderBy(asc(boardStatuses.position))
          .limit(1);
        if (!first) return;
        targetStatusId = first.id;
      }
      const [maxRow] = await tx
        .select({ m: sql<number>`coalesce(max(${cards.position}), -1)` })
        .from(cards)
        .where(and(activeRows.cards, eq(cards.boardId, boardId), eq(cards.statusId, targetStatusId), isNull(cards.archivedAt)));
      await tx
        .update(cards)
        .set({
          archivedAt: null,
          statusId: targetStatusId,
          position: (maxRow?.m ?? -1) + 1,
          doneSince: card.lockedAt ? null : doneSinceForStatus(effectiveDoneStatusId(board), targetStatusId, null),
          updatedAt: new Date(),
        })
        .where(eq(cards.id, cardId));
    });
  } catch (error) {
    // Inzwischen gesperrt oder gelöscht: Die neu geladene Seite zeigt den aktuellen Stand.
    if (!(error instanceof CardMoveError)) throw error;
  }

  revalidatePath(`/intern/board/${boardId}/archiv`);
  revalidatePath(`/intern/board/${boardId}`);
}
