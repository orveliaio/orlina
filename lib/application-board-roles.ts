// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

// Pflichtspalten auf Antragsboards (docs/ANTRAGSPORTAL_PLAN.md, Phase 1).
// Eine Quelle für Einstellungen, Erstellen, Portal-Routing, Rückzug,
// Änderungseinreichung und Jahresabschluss.
import { asc, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { boardStatuses, type Board } from "@/lib/db/schema";
import { effectiveDoneStatusId } from "@/lib/board-trigger-policy";
export { TEMPLATE_ROLES, ROLE_LABELS, suggestRole, type TemplateRole } from "@/lib/application-board-role-types";

export type RoleBoard = Pick<Board, "isApplicationBoard" | "attachmentFields" | "completedStatusId" | "expiredStatusId" | "rejectedStatusId" | "withdrawnStatusId" | "receiptToStatusId" | "resubmitStatusId">;
export type RoleStatus = { id: number; name: string; isLockColumn: boolean; isReceiptTrigger: boolean; allowsAmendment: boolean };
type Reader = Pick<typeof db, "select">;

/** Quittungsbereich aktiv (Bestandsboards ohne feste Anhangsbereiche zählen als aktiv). */
export function receiptsActive(board: Pick<Board, "attachmentFields">): boolean {
  return board.attachmentFields == null || board.attachmentFields.includes("receipts");
}

/** Spalten, in denen Antragstellende eine neue Fassung einreichen dürfen (inkl. Nachreichungsspalte), nie Sperr- oder Abschlussspalten. */
export function amendmentStatusIds(board: Pick<Board, "resubmitStatusId" | "completedStatusId" | "expiredStatusId" | "rejectedStatusId" | "withdrawnStatusId">, statuses: Pick<RoleStatus, "id" | "allowsAmendment" | "isLockColumn">[]): number[] {
  const finals = finalStatusIds(board);
  return statuses.filter(status => (status.allowsAmendment || status.id === board.resubmitStatusId) && !status.isLockColumn && !finals.includes(status.id)).map(status => status.id);
}

/** Abschlussspalten: Karten dort gelten als erledigt (Jahresabschluss, Übertrag, Live-Ausgaben). */
export function finalStatusIds(board: Pick<Board, "completedStatusId" | "expiredStatusId" | "rejectedStatusId" | "withdrawnStatusId">): number[] {
  return [board.completedStatusId, board.expiredStatusId, board.rejectedStatusId, board.withdrawnStatusId].filter((id): id is number => id != null);
}

/** Spalten, in denen eine Karte erledigt ist: Done-Spalte normaler Boards, Abschlussspalten der Antragsboards. Dort ist nichts mehr überfällig. */
export function closedStatusIds(board: Pick<Board, "isApplicationBoard" | "inventoryBoardId" | "doneStatusId" | "completedStatusId" | "expiredStatusId" | "rejectedStatusId" | "withdrawnStatusId">): number[] {
  const done = effectiveDoneStatusId(board);
  return [...(done != null ? [done] : []), ...(board.isApplicationBoard ? finalStatusIds(board) : [])];
}

/** Spalten, deren Karten nicht in die Live-Ausgaben eingeplant werden. */
export function noForecastStatusIds(board: Pick<Board, "completedStatusId" | "expiredStatusId" | "rejectedStatusId" | "withdrawnStatusId">): number[] {
  return finalStatusIds(board);
}

/**
 * Fehlende bzw. ungültige Pflichtrollen als lesbare Meldungen. Leer = vollständig.
 * Gilt nur für Antragsboards; andere Boards liefern immer eine leere Liste.
 * `settings` prüft zusätzlich die Nachreichungsspalte: Eine früher erlaubte Auswahl muss beim nächsten
 * Speichern korrigiert werden, legt aber weder Formular noch Rückzug eines bestehenden Boards still.
 */
export function applicationRoleIssues(board: RoleBoard, statuses: RoleStatus[], options: { skipReceipts?: boolean; settings?: boolean } = {}): string[] {
  if (!board.isApplicationBoard) return [];
  const issues: string[] = [];
  const byId = new Map(statuses.map(status => [status.id, status]));
  const has = (id: number | null) => id != null && byId.has(id);
  const locks = statuses.filter(status => status.isLockColumn);
  if (!locks.length) issues.push("Es ist keine Sperrspalte festgelegt.");
  if (!has(board.rejectedStatusId)) issues.push("Die Spalte „Abgelehnt“ fehlt.");
  else if (!byId.get(board.rejectedStatusId!)!.isLockColumn) issues.push("Die Spalte „Abgelehnt“ muss eine Sperrspalte sein.");
  if (!has(board.withdrawnStatusId)) issues.push("Die Spalte „Zurückgezogen“ fehlt.");
  else {
    const withdrawn = byId.get(board.withdrawnStatusId!)!;
    if (withdrawn.isLockColumn || withdrawn.allowsAmendment || withdrawn.isReceiptTrigger || board.withdrawnStatusId === board.receiptToStatusId || board.withdrawnStatusId === board.resubmitStatusId)
      issues.push("Die Spalte „Zurückgezogen“ darf weder Sperr-, Änderungs-, Nachreichungs- noch Quittungsspalte sein.");
  }
  if (!has(board.expiredStatusId)) issues.push("Die Spalte „Verfallen“ fehlt.");
  if (!has(board.completedStatusId)) issues.push("Die Spalte „Zahlungen abgeschlossen“ fehlt.");
  const finals = finalStatusIds(board).filter(id => byId.has(id));
  if (new Set(finals).size !== finals.length) issues.push("„Zahlungen abgeschlossen“, „Verfallen“, „Abgelehnt“ und „Zurückgezogen“ müssen unterschiedliche Spalten sein.");
  if (receiptsActive(board) && !options.skipReceipts) {
    if (!statuses.some(status => status.isReceiptTrigger)) issues.push("Es ist keine Spalte festgelegt, in der Quittungen eingereicht werden können.");
    if (!has(board.receiptToStatusId)) issues.push("Die Quittungs-Zielspalte fehlt.");
  }
  const blockedAmendments = statuses.filter(status => (status.allowsAmendment || options.settings && status.id === board.resubmitStatusId && status.id !== board.withdrawnStatusId) && (status.isLockColumn || finals.includes(status.id)));
  if (blockedAmendments.length) issues.push(`Änderungs- und Nachreichungsspalten dürfen keine Sperr- oder Abschlussspalten sein: ${blockedAmendments.map(status => status.name).join(", ")}.`);
  return issues;
}

export async function loadRoleStatuses(boardId: number, reader: Reader = db): Promise<RoleStatus[]> {
  return reader.select({ id: boardStatuses.id, name: boardStatuses.name, isLockColumn: boardStatuses.isLockColumn, isReceiptTrigger: boardStatuses.isReceiptTrigger, allowsAmendment: boardStatuses.allowsAmendment })
    .from(boardStatuses).where(eq(boardStatuses.boardId, boardId)).orderBy(asc(boardStatuses.position), asc(boardStatuses.id));
}

export async function boardRoleIssues(board: RoleBoard & { id: number }, reader: Reader = db): Promise<string[]> {
  if (!board.isApplicationBoard) return [];
  return applicationRoleIssues(board, await loadRoleStatuses(board.id, reader));
}

export class ApplicationRolesMissingError extends Error {
  constructor(issues: string[]) { super(`Für dieses Antragsboard fehlen Pflichtspalten: ${issues.join(" ")}`); }
}

/** Wirft, wenn ein Antragsboard keine vollständigen Pflichtspalten hat. */
export async function requireApplicationRoles(board: RoleBoard & { id: number }, reader: Reader = db) {
  const issues = await boardRoleIssues(board, reader);
  if (issues.length) throw new ApplicationRolesMissingError(issues);
}

