// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { boardStatuses, boards, cardActivity, cards, type Board, type User } from "@/lib/db/schema";
import { activeRows } from "@/lib/trash-visibility";
import { canEditBoard, canMoveBoardCard, getBoardById } from "@/lib/authz";
import { bookedFinalStatusError } from "@/lib/card-final-status";
import { effectiveDoneStatusId } from "@/lib/board-trigger-policy";
import { doneSinceForStatus } from "@/lib/done-archive";
import { applyStatusTriggerAssignments } from "@/lib/trigger-assignments";
import { LoanCapacityError, loanActivationError, syncLoanFromCard } from "@/lib/inventory-loans";
import { parseDbId } from "@/lib/ids";
import { archiveAfterCommit } from "@/lib/archive";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

const COLUMN_ORDER_LOCK_NS = 0x434f; // "CO"

/**
 * Serialisiert das Umsortieren je Board. Zwei gleichzeitige Sortierungen derselben
 * Spalte sperrten deren Karten sonst in unterschiedlicher Reihenfolge, und PostgreSQL
 * bräche eine davon als Deadlock ab. Vor der Zeilensperre der Karte aufrufen.
 */
export async function lockColumnOrder(tx: Tx, boardId: number): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(${COLUMN_ORDER_LOCK_NS}, ${boardId})`);
}

/** Erwartbarer Abbruch mit verständlichem Text, den die Aufrufer unverändert anzeigen dürfen. */
export class CardMoveError extends Error {}

/**
 * Hält das Board bis zum Commit offen: Der Jahresabschluss sperrt dieselbe Zeile und sähe eine
 * noch laufende Verschiebung sonst nicht. Reihenfolge: `lockColumnOrder`, Board, Karte.
 * Leihboards lassen sich nicht abschließen und behalten ihre Reihenfolge Stück, Vorgang, Karte.
 */
export async function lockOpenBoard(tx: Tx, board: Pick<Board, "id" | "inventoryBoardId">): Promise<void> {
  if (board.inventoryBoardId != null) return;
  const [live] = await tx.select({ closedAt: boards.closedAt }).from(boards).where(and(activeRows.boards, eq(boards.id, board.id))).for("share");
  if (!live) throw new CardMoveError("Das Board ist nicht mehr verfügbar. Bitte neu laden.");
  if (live.closedAt) throw new CardMoveError("Das Board wurde inzwischen gesperrt. Karten lassen sich nicht mehr anlegen oder verschieben.");
}

/** Aktive (nicht archivierte) Karten einer Spalte in ihrer Reihenfolge. */
export function columnCards(tx: Tx, boardId: number, statusId: number) {
  return tx
    .select({ id: cards.id, position: cards.position })
    .from(cards)
    .where(and(activeRows.cards, eq(cards.boardId, boardId), eq(cards.statusId, statusId), isNull(cards.archivedAt)))
    .orderBy(asc(cards.position), asc(cards.id));
}

/** Schreibt nur die Positionen, die sich tatsächlich ändern; inzwischen gelöschte Karten bleiben unberührt. */
export async function writeColumnOrder(tx: Tx, current: { id: number; position: number }[], ordered: number[]): Promise<void> {
  const before = new Map(current.map((row) => [row.id, row.position]));
  const moved = ordered.map((id, position) => ({ id, position })).filter(({ id, position }) => before.get(id) !== position);
  if (!moved.length) return;
  // Eine Anweisung statt einer je Karte: Ganz oben einsortieren verschiebt die gesamte Spalte.
  await tx.execute(sql`update cards set position = moved.position
    from unnest(${sql.param(moved.map((row) => row.id))}::int[], ${sql.param(moved.map((row) => row.position))}::int[]) as moved(id, position)
    where cards.id = moved.id and cards.deleted_at is null`);
}

/**
 * Karte in eine Spalte ihres Boards verschieben (Board, Kartendetail, Inventar).
 * `orderedIds` = gewünschte Reihenfolge der Zielspalte einschließlich der Karte;
 * fehlende Karten (z. B. ausgefilterte) bleiben dahinter erhalten. Ohne Angabe
 * kommt eine verschobene Karte ans Ende der Spalte.
 */
export async function moveCard(user: User, cardId: number, statusId: number, requestedOrder?: number[]): Promise<{ boardId: number; changed: boolean } | null> {
  // Die Reihenfolge kommt vom Client: Alles andere als eine Liste gilt als „keine Reihenfolge angegeben“.
  const orderedIds = Array.isArray(requestedOrder) ? requestedOrder : undefined;
  if (parseDbId(cardId) == null || parseDbId(statusId) == null) return null;
  const [card] = await db.select().from(cards).where(and(activeRows.cards, eq(cards.id, cardId))).limit(1);
  if (!card) return null;
  const board = await getBoardById(card.boardId);
  if (!board || !(await canMoveBoardCard(user, board, card, statusId))) throw new CardMoveError("Dieser Statuswechsel ist nicht erlaubt.");

  // Zielspalte muss zum selben Board gehören.
  const [target] = await db
    .select({ id: boardStatuses.id, name: boardStatuses.name })
    .from(boardStatuses)
    .where(and(activeRows.boardStatuses, eq(boardStatuses.id, statusId), eq(boardStatuses.boardId, card.boardId)))
    .limit(1);
  if (!target) return null;

  const changed = await db.transaction(async (tx) => {
    await lockColumnOrder(tx, board.id);
    await lockOpenBoard(tx, board);
    // Sperrt Gegenstände und Vorgang; muss deshalb vor der Kartensperre stehen
    // (dieselbe Reihenfolge wie beim Löschen eines Gegenstands).
    const shortage = board.inventoryBoardId == null ? null : await loanActivationError(tx, cardId, statusId);
    // Alles Weitere aus der gesperrten Zeile: Ein paralleler Wechsel darf weder
    // doppelte Trigger noch einen falschen Aktivitätseintrag auslösen.
    const [fresh] = await tx.select().from(cards).where(and(activeRows.cards, eq(cards.id, cardId), eq(cards.boardId, board.id))).for("update");
    if (!fresh || !(await canMoveBoardCard(user, board, fresh, statusId, tx))) throw new CardMoveError("Dieser Statuswechsel ist nicht mehr erlaubt. Bitte neu laden.");
    const fullWrite = await canEditBoard(user, board);
    if (!fullWrite && fresh.statusId !== card.statusId) throw new CardMoveError("Die Karte wurde zwischenzeitlich verschoben. Bitte neu laden.");
    const statusChanged = fresh.statusId !== statusId;
    if (statusChanged) {
      const finalError = await bookedFinalStatusError(cardId, board, statusId, tx);
      if (finalError) throw new CardMoveError(finalError);
      if (shortage) throw new LoanCapacityError(shortage);
      const [source] = await tx.select({ name: boardStatuses.name }).from(boardStatuses).where(eq(boardStatuses.id, fresh.statusId));
      await tx.update(cards).set({
        statusId,
        updatedAt: new Date(),
        // Der Wechsel hebt „Nachgereicht" auf und holt eine inzwischen
        // weggeräumte Karte zurück, sonst bliebe sie in der neuen Spalte unsichtbar.
        ...(fresh.lockedAt ? {} : { resubmittedAt: null, archivedAt: null }),
        doneSince: doneSinceForStatus(effectiveDoneStatusId(board), statusId, fresh.doneSince),
      }).where(eq(cards.id, cardId));
      await tx.insert(cardActivity).values({ cardId, userId: user.id, type: "status", detail: `${source?.name ?? "?"} → ${target.name}` });
    }
    if (statusChanged || orderedIds) {
      const current = await columnCards(tx, board.id, statusId);
      const inColumn = new Set(current.map((row) => row.id));
      const others = current.filter((row) => row.id !== cardId).map((row) => row.id);
      const requested = fullWrite && orderedIds ? orderedIds.filter((id) => inColumn.has(id)) : inColumn.has(cardId) ? [...others, cardId] : others;
      await writeColumnOrder(tx, current, [...new Set([...requested, ...others, ...(inColumn.has(cardId) ? [cardId] : [])])]);
    }
    return statusChanged;
  });

  if (changed) {
    await applyStatusTriggerAssignments(cardId, statusId);
    // Aufgabentracking: nur auf System-/Leihboards den verknüpften Vorgang aus
    // der Kartenspalte ableiten — spart auf normalen Boards Tx/Lock/Query.
    if (board.inventoryBoardId != null) await syncLoanFromCard(cardId, statusId);
    await archiveAfterCommit(cardId);
  }
  return { boardId: board.id, changed };
}
