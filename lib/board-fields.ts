// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

import { activeRows } from "@/lib/trash-visibility";
import { and as trashAnd } from "drizzle-orm";
import { and, eq, inArray } from "drizzle-orm";
import { db } from "@/lib/db";
import { boardCardFields, boards } from "@/lib/db/schema";

/**
 * Die am Board AKTIVIERTEN (sichtbaren) Kartenfeld-Schlüssel. Maßgeblich dafür,
 * welche optionalen Felder bearbeitet werden dürfen — in der Web-UI (nur
 * sichtbare Felder werden gerendert/gespeichert) UND in der REST-API, damit die
 * API nie mehr erlaubt als die Web-App.
 */
export async function getVisibleFieldKeys(
  boardId: number,
): Promise<Set<string>> {
  return (await getVisibleFieldKeysForBoards([boardId])).get(boardId)!;
}

/** Wie getVisibleFieldKeys, mit zwei Abfragen für beliebig viele Boards; jedes angefragte Board hat einen Eintrag. */
export async function getVisibleFieldKeysForBoards(boardIds: number[]): Promise<Map<number, Set<string>>> {
  const result = new Map(boardIds.map((id) => [id, new Set<string>()]));
  if (!boardIds.length) return result;
  const [rows, boardRows] = await Promise.all([
    db
      .select({ boardId: boardCardFields.boardId, fieldKey: boardCardFields.fieldKey })
      .from(boardCardFields)
      .where(and(inArray(boardCardFields.boardId, boardIds), eq(boardCardFields.visible, true))),
    db.select({ id: boards.id, attachmentFields: boards.attachmentFields }).from(boards).where(trashAnd(activeRows.boards, inArray(boards.id, boardIds))),
  ]);
  for (const row of rows) result.get(row.boardId)!.add(row.fieldKey);
  for (const board of boardRows) if (board.attachmentFields == null || board.attachmentFields.includes("receipts")) result.get(board.id)!.add("receipts");
  return result;
}

/**
 * Abbildung API-Eingabefeld → board_card_fields-Schlüssel. Felder ohne Eintrag
 * (title, statusId, position, archived) sind keine optionalen Board-Felder:
 * Titel/Status/Position sind Kern-Operationen jedes Mitglieds; `archived` wird
 * separat geprüft (nur `false` = Wiederherstellen ist zulässig, das darf — wie
 * im Web-Archiv — jedes Board-Mitglied; manuelles Archivieren kann niemand).
 */
export const API_FIELD_TO_KEY: Record<string, string> = {
  applicant: "applicant",
  budgetTitle: "budget_title",
  requestedAmountCents: "requested_amount",
  number: "number",
  creatorUserId: "creator",
  assigneeUserIds: "assignee",
  deadline: "deadline",
  meeting: "meeting",
  decisionRef: "decision_ref",
  instructionDate: "instruction_date",
  transferDate: "transfer_date",
  approvedAmountCents: "approved_amount",
  actualAmountCents: "actual_amount",
  priorityId: "priority",
  accountId: "account",
  notes: "notes",
  applicantNote: "applicant_note",
};
