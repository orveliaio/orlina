// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

"use server";

import { activeRows } from "@/lib/trash-visibility";
import { effectiveDoneStatusId } from "@/lib/board-trigger-policy";
import { revalidatePath } from "next/cache";
import { and, asc, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { boardStatuses, cardActivity, cards } from "@/lib/db/schema";
import { requireUser } from "@/lib/auth";
import { canEditBoard, getBoardById } from "@/lib/authz";
import { archiveAfterCommit } from "@/lib/archive";
import { bookedFinalStatusError } from "@/lib/card-final-status";
import { doneSinceForStatus } from "@/lib/done-archive";
import { parseDbId } from "@/lib/ids";
import { CardMoveError, lockColumnOrder, lockOpenBoard } from "@/lib/card-move";
import { applyStatusTriggerAssignments } from "@/lib/trigger-assignments";

/** Holt eine archivierte Karte zurück aufs Board (erste Spalte, ans Ende). */
export async function restoreCardAction(
  boardId: number,
  cardId: number,
): Promise<void> {
  const user = await requireUser();
  if (parseDbId(cardId) == null) return;
  const board = await getBoardById(boardId);
  if (!board || !(await canEditBoard(user, board))) return;

  let movedTarget: number | null = null;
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
      let targetName: string | null = null;
      if (!card.lockedAt) {
        const [first] = await tx
          .select({ id: boardStatuses.id, name: boardStatuses.name })
          .from(boardStatuses)
          .where(and(activeRows.boardStatuses, eq(boardStatuses.boardId, boardId)))
          .orderBy(asc(boardStatuses.position))
          .limit(1);
        if (!first) return;
        targetStatusId = first.id;
        targetName = first.name;
      }
      if (targetStatusId !== card.statusId) {
        const finalError = await bookedFinalStatusError(cardId, board, targetStatusId, tx);
        if (finalError) throw new CardMoveError(finalError);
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
          // Wie in moveCard: Ein Statuswechsel hebt „Nachgereicht“ auf.
          ...(targetStatusId !== card.statusId && !card.lockedAt ? { resubmittedAt: null } : {}),
          updatedAt: new Date(),
        })
        .where(eq(cards.id, cardId));
      if (targetStatusId !== card.statusId) {
        const [source] = await tx.select({ name: boardStatuses.name }).from(boardStatuses).where(eq(boardStatuses.id, card.statusId));
        await tx.insert(cardActivity).values({
          cardId,
          userId: user.id,
          type: "status",
          detail: `${source?.name ?? "?"} → ${targetName ?? "?"}`,
        });
        movedTarget = targetStatusId;
      }
    });
  } catch (error) {
    // Inzwischen gesperrt oder gelöscht: Die neu geladene Seite zeigt den aktuellen Stand.
    if (!(error instanceof CardMoveError)) throw error;
  }

  if (movedTarget != null) {
    await applyStatusTriggerAssignments(cardId, movedTarget);
    await archiveAfterCommit(cardId);
  }

  revalidatePath(`/intern/board/${boardId}/archiv`);
  revalidatePath(`/intern/board/${boardId}`);
}
