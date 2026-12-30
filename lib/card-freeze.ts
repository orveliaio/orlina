// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
import { activeRows } from "@/lib/trash-visibility";
import { and as trashAnd } from "drizzle-orm";
import { eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { boards, cards } from "@/lib/db/schema";

export class CardFrozenError extends Error {
  constructor(message = "Diese Karte ist dauerhaft gesperrt. Nur Spaltenwechsel, neue Quittungen und begründete Korrektureinträge zur Einplanung sind zulässig.") {
    super(message);
  }
}
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
/** Serialize the permission to mutate children with irreversible card locking and board closure. */
export async function requireMutableCard(tx: Tx, cardId: number) {
  const [peek] = await tx.select({ boardId: cards.boardId }).from(cards).where(trashAnd(activeRows.cards, eq(cards.id, cardId)));
  if (!peek) throw new Error("Karte nicht verfügbar.");
  // Reihenfolge wie lockOpenBoard: erst Board FOR SHARE, dann Karte FOR UPDATE.
  const [board] = await tx.select({ id: boards.id, closedAt: boards.closedAt }).from(boards).where(trashAnd(activeRows.boards, eq(boards.id, peek.boardId))).for("share");
  if (!board) throw new Error("Karte nicht verfügbar.");
  if (board.closedAt) throw new CardFrozenError("Dieses Board ist abgeschlossen und kann nicht mehr geändert werden.");
  const [card] = await tx.select().from(cards).where(trashAnd(activeRows.cards, eq(cards.id, cardId))).for("update");
  if (!card) throw new Error("Karte nicht verfügbar.");
  if (card.boardId !== board.id) throw new CardFrozenError("Die Karte wurde inzwischen auf ein anderes Board übertragen. Bitte neu laden.");
  if (card.lockedAt) throw new CardFrozenError();
  return card;
}
