// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { db, withConnection } from "@/lib/db";
import { cards, trashEntries, users, type User } from "@/lib/db/schema";
import type { PoolClient } from "pg";
import { canAccessBoard, getBoardById } from "@/lib/authz";
import { getVisibleFieldKeys } from "@/lib/board-fields";
import { cardPlanYear, cardPlannedAccountIds, closedAccountYears } from "@/lib/finance-accounts";
import { isFiscalYearArchived } from "@/lib/fiscal-years";
import { parseDbId } from "@/lib/ids";
import { lockTrashChanges, TrashError } from "@/lib/trash-error";

export type CardTrashContext = { boardId: number };
export function cardTrashContext(value: unknown): CardTrashContext {
  const context = value as CardTrashContext | null;
  if (!context || !Number.isSafeInteger(context.boardId) || context.boardId < 1) throw new TrashError("Der Karten-Eintrag ist nicht verfügbar.");
  return context;
}
export async function authorizeCardTrash(client: PoolClient, user: User, rawContext: unknown, boardId?: number, lock = true) {
  const context = cardTrashContext(rawContext);
  if (boardId !== undefined && context.boardId !== boardId) throw new TrashError("Die Karte gehört nicht zu diesem Board.");
  const share = lock ? " for share" : "";
  const person = (await client.query(`select role,is_active from users where id=$1${share}`, [user.id])).rows[0];
  const board=(await client.query(`select * from boards where id=$1 and deleted_at is null${share}`,[context.boardId])).rows[0];
  if(!person?.is_active||!board)throw new TrashError("Kein Schreibzugriff auf dieses Board.");
  const owner=person.role==="admin"||board.owner_id===user.id||(await client.query("select 1 from board_owners where board_id=$1 and user_id=$2",[board.id,user.id])).rowCount;
  const grant=owner||(await client.query("select 1 from board_access a where a.board_id=$1 and a.access_level='write' and (a.user_id=$2 or exists(select 1 from user_groups ug join groups g on g.id=ug.group_id and g.deleted_at is null where ug.user_id=$2 and ug.group_id=a.group_id)) limit 1",[board.id,user.id])).rowCount;
  if(!grant)throw new TrashError("Kein Schreibzugriff auf dieses Board.");
  if(board.closed_at!=null||await isFiscalYearArchived(board.fiscal_year_id??null))throw new TrashError("Dieses Board ist abgeschlossen. Karten können nicht gelöscht werden.");
  if(board.inventory_board_id!=null)throw new TrashError("Leihvorgang-Karten bitte über das Inventar verwalten.");
  return context;
}
export async function boardCardTrash(user: User, boardId: number) {
  const board = await getBoardById(boardId);
  if (!board || !await canAccessBoard(user, board)) throw new TrashError("Kein Zugriff auf dieses Board.");
  const visible = await getVisibleFieldKeys(boardId);
  const rows = await db.select({ entry: trashEntries, title: cards.title, number: cards.number, cardId: cards.id, name: users.name, username: users.username }).from(trashEntries)
    .leftJoin(cards, and(eq(cards.id, trashEntries.entityId), eq(cards.boardId, boardId)))
    .leftJoin(users, eq(users.id, trashEntries.deletedBy))
    .where(and(eq(trashEntries.kind, "card"), inArray(trashEntries.state, ["trashed", "purging"]), sql`${trashEntries.context}->>'boardId'=${String(boardId)}`)).orderBy(desc(trashEntries.deletedAt), desc(trashEntries.id));
  return rows.map(({ entry, title, number, cardId, name, username }) => ({ id: entry.id, title: title ?? entry.label, number: visible.has("number") ? number : null, deletedAt: entry.deletedAt, expiresAt: entry.expiresAt, state: entry.state, lastError: entry.lastError, deletedBy: name || username || "Nicht mehr verfügbar", restorable: !!cardId && entry.state === "trashed" && entry.expiresAt > new Date() }));
}
export async function restoreBoardCard(user: User, boardId: number, id: number, confirmation: unknown) {
  if (typeof confirmation !== "string" || confirmation.trim() !== "WIEDERHERSTELLEN") throw new TrashError("Bitte WIEDERHERSTELLEN genau so eingeben.");
  if (parseDbId(boardId) == null || parseDbId(id) == null) throw new TrashError("Ungültiger Karten-Eintrag.");
  await withConnection(async (client) => {
  try {
    await client.query("BEGIN");
    await lockTrashChanges(client);
    // Konsistente Sperrreihenfolge: boards → trash_entries → cards (kein AB-BA mit transferCards).
    // Board-Schreibzugriff VOR Sperre/Existenzprüfung des Papierkorb-Eintrags verifizieren.
    await authorizeCardTrash(client, user, { boardId }, boardId);
    const entry = (await client.query("select * from trash_entries where id=$1 and kind='card' and state='trashed' and context->>'boardId'=$2 for update", [id, String(boardId)])).rows[0];
    if (!entry) throw new TrashError("Die Karte liegt nicht mehr im Papierkorb.");
    if (new Date(entry.expires_at) <= new Date()) throw new TrashError("Die Wiederherstellungsfrist von 30 Tagen ist abgelaufen.");
    const card = (await client.query("select id from cards where id=$1 and board_id=$2 and deleted_at is not null for update", [entry.entity_id, boardId])).rows[0];
    if (!card) throw new TrashError("Die ursprüngliche Karte ist nicht mehr verfügbar.");
    const reader = drizzle(client);
    const planYear = await cardPlanYear(card.id, reader);
    const planned = await cardPlannedAccountIds([card.id], reader);
    const accs = planned.get(card.id) ?? [];
    const blocked = accs.length ? await closedAccountYears(accs.map((accountId) => ({ accountId, year: planYear })), reader) : null;
    if (blocked != null) throw new TrashError(`Die Karte kann nicht wiederhergestellt werden, weil ihre Einplanung in eine bereits gesperrte Finanzübersicht (${blocked}) einfließen würde.`);
    await client.query("select set_config('orlina.trash_restore',$1,true)", [String(id)]);
    await client.query("update cards set deleted_at=null where id=$1", [card.id]);
    await client.query("insert into card_activity(card_id,user_id,type,detail) values($1,$2,'card_restored','Karte aus dem Papierkorb wiederhergestellt.')", [card.id, user.id]);
    await client.query("update trash_entries set state='restored',finished_at=now(),finished_by=$2,last_error=null where id=$1", [id, user.id]);
    await client.query("COMMIT");
  } catch (error) { await client.query("ROLLBACK"); throw error; }
  });
}
