// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
"use server";
import { activeRows } from "@/lib/trash-visibility";
import { and as trashAnd } from "drizzle-orm";
import { and, eq, inArray, sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { db } from "@/lib/db";
import { boards, boardStatuses } from "@/lib/db/schema";
import { requireBoardSettingsAccess } from "@/lib/authz";
import { settingsConflict } from "@/lib/board-settings-revision";
import { applicationRoleIssues, loadRoleStatuses, receiptsActive } from "@/lib/application-board-roles";

/**
 * Sämtliche Spaltenrollen eines Antragsboards in einem Formular: Sperrspalten,
 * Abschlussspalten, Zurückgezogen, Quittungsquellen und -ziel, Nachreichung und
 * Änderungsspalten. Antragsboards haben keine separaten Trigger-Spalten mehr.
 * Pflichtrollen dürfen nie leer gespeichert werden.
 */
export async function saveLockColumnsAction(boardId: number, _previous: {
    error?: string;
    success?: string;
}, data: FormData) {
    const { board } = await requireBoardSettingsAccess(boardId);
    if (!board.isApplicationBoard || board.inventoryBoardId != null)
        return { error: "Diese Einstellung ist nur auf Antragsboards verfügbar." };
    const ids = [...new Set(data.getAll("statusId").map(Number))], amendments = [...new Set(data.getAll("amendmentStatusId").map(Number))];
    const completed = Number(data.get("completedStatusId")) || null, expired = Number(data.get("expiredStatusId")) || null, rejected = Number(data.get("rejectedStatusId")) || null, withdrawn = Number(data.get("withdrawnStatusId")) || null;
    const resubmit = Number(data.get("resubmitStatusId")) || null, receiptSources = [...new Set(data.getAll("receiptStatusId").map(Number))], receiptTo = Number(data.get("receiptToStatusId")) || null;
    const result = await db.transaction(async (tx): Promise<{ error?: string; success?: string }> => {
        const [fresh] = await tx.select().from(boards).where(trashAnd(activeRows.boards, eq(boards.id, boardId))).for("update");
        if (!fresh) return { error: "Board nicht gefunden." };
        const conflict = await settingsConflict(boardId, "roles", data, tx);
        if (conflict) return conflict;
        const statuses = await loadRoleStatuses(boardId, tx);
        // Ohne Quittungsbereich bleiben gespeicherte Quittungsrollen unverändert (das Formular zeigt sie dann nicht).
        const receipts = receiptsActive(fresh);
        const sources = receipts ? receiptSources : statuses.filter(status => status.isReceiptTrigger).map(status => status.id);
        const target = receipts ? receiptTo : fresh.receiptToStatusId;
        if ([...ids, ...amendments, ...(receipts ? receiptSources : []), ...[completed, expired, rejected, withdrawn, resubmit, receipts ? receiptTo : null].filter((id): id is number => id != null)].some(id => !statuses.some(s => s.id === id)))
            return { error: "Bitte nur Spalten dieses Boards auswählen." };
        const proposed = statuses.map(status => ({ ...status, isLockColumn: ids.includes(status.id), allowsAmendment: amendments.includes(status.id), isReceiptTrigger: sources.includes(status.id) }));
        const issues = applicationRoleIssues({ ...fresh, completedStatusId: completed, expiredStatusId: expired, rejectedStatusId: rejected, withdrawnStatusId: withdrawn, resubmitStatusId: resubmit, receiptToStatusId: target }, proposed, { settings: true });
        if (issues.length) return { error: issues.join(" ") };
        await tx.update(boardStatuses).set({ isLockColumn: false, allowsAmendment: false, isReceiptTrigger: false }).where(eq(boardStatuses.boardId, boardId));
        if (sources.length)
            await tx.update(boardStatuses).set({ isReceiptTrigger: true }).where(and(eq(boardStatuses.boardId, boardId), inArray(boardStatuses.id, sources)));
        if (ids.length)
            await tx.update(boardStatuses).set({ isLockColumn: true }).where(and(eq(boardStatuses.boardId, boardId), inArray(boardStatuses.id, ids)));
        if (amendments.length)
            await tx.update(boardStatuses).set({ allowsAmendment: true }).where(and(eq(boardStatuses.boardId, boardId), inArray(boardStatuses.id, amendments)));
        await tx.update(boards).set({ completedStatusId: completed, expiredStatusId: expired, rejectedStatusId: rejected, withdrawnStatusId: withdrawn, resubmitStatusId: resubmit, receiptToStatusId: target, receiptFromStatusId: null }).where(eq(boards.id, boardId));
        // Ist eine Spalte keine Sperrspalte mehr, wartet dort nichts mehr auf eine Bestätigung. Ungesperrte Karten
        // zeigten öffentlich sonst weiter den alten Status (bis zur nächsten Änderung an der Karte), ohne dass
        // intern noch ein Hinweis darauf erschien; auch Archivierung und Quittungs-Zug blieben so lange aus.
        await tx.execute(sql`UPDATE cards SET public_status_id = status_id
          WHERE board_id = ${boardId} AND deleted_at IS NULL AND locked_at IS NULL AND public_status_id IS DISTINCT FROM status_id
            AND NOT EXISTS (SELECT 1 FROM board_statuses s WHERE s.id = cards.status_id AND s.is_lock_column)`);
        return { success: "Gespeichert." };
    });
    // Auch bei einem Fehler holt die Antwort den neuen Stand in das offene Formular: Nach einem Konflikt
    // ist er versprochen, und eine inzwischen gelöschte Spalte ließe sich dort sonst nie wieder abwählen.
    revalidatePath(`/intern/board/${boardId}`, "layout");
    return result;
}
