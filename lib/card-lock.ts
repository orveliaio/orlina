// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
import { activeRows } from "@/lib/trash-visibility";
import { and as trashAnd } from "drizzle-orm";
import { and, eq } from "drizzle-orm";
import { readFile } from "node:fs/promises";
import { db } from "@/lib/db";
import { attachments, boards, boardStatuses, cards, cardActivity, type User } from "@/lib/db/schema";
import { canEditBoard } from "@/lib/authz";
import { archiveAfterCommit } from "@/lib/archive";
import { absPath } from "@/lib/attachments";
import { portalLockGate, recordDecisionHash } from "@/lib/application-portal/review";
import { verifyStoredApplicationPdf } from "@/lib/application-portal/verify";

export class LockGateError extends Error {
    constructor(message: string, readonly unsigned = false) { super(message); }
}

/**
 * Dauerhafte Sperre einer Antragskarte. Für Anträge aus dem Antragsportal gilt
 * zusätzlich: Antrags-PDF fertig, aktueller Antragsbescheid vorhanden; ein noch
 * nicht signierter Bescheid muss ausdrücklich bestätigt werden (`acknowledgeUnsigned`).
 */
export async function lockApplicationCard(user: User, cardId: number, expectedStatusId: number, options: { acknowledgeUnsigned?: boolean } = {}) {
    if (!Number.isSafeInteger(cardId) || cardId < 1 || cardId > 2147483647 || !Number.isSafeInteger(expectedStatusId))
        throw new Error("Ungültige Karte.");
    const [preview] = await db.select().from(cards).where(trashAnd(activeRows.cards, eq(cards.id, cardId)));
    // Erst die Berechtigung, dann die Portal-Prüfungen: Deren Meldungen (PDF-Stand,
    // Bescheid, Signatur) dürfen Personen ohne Schreibzugriff nicht erreichen.
    const [previewBoard] = preview ? await db.select().from(boards).where(trashAnd(activeRows.boards, eq(boards.id, preview.boardId))) : [];
    if (!preview || !previewBoard?.isApplicationBoard || previewBoard.inventoryBoardId != null || !await canEditBoard(user, previewBoard))
        throw new Error("Kein Schreibzugriff auf dieses Antragsboard.");
    const gate = !preview.lockedAt ? await portalLockGate(preview) : null;
    if (gate?.blocking.length) throw new LockGateError(gate.blocking.join(" "));
    if (gate?.unsigned && !options.acknowledgeUnsigned) throw new LockGateError("Der Antragsbescheid ist noch nicht signiert. Bitte signieren oder das Sperren ohne Signatur ausdrücklich bestätigen.", true);
    // Prüfsumme des Bescheids vor der Transaktion lesen und verifizieren (keine Datei-IO unter Sperren).
    const [decision] = gate ? await db.select().from(attachments).where(and(eq(attachments.cardId, cardId), eq(attachments.kind, "decision"))) : [];
    let decisionBytes: Buffer | null = null;
    if (decision) {
        try {
            decisionBytes = await readFile(absPath(decision.path));
        } catch {
            throw new LockGateError("Der gespeicherte Antragsbescheid fehlt oder ist nicht lesbar. Bitte den Bescheid neu erzeugen.");
        }
        if (!(await verifyStoredApplicationPdf(decision.id, decisionBytes))) {
            throw new LockGateError("Der gespeicherte Antragsbescheid ist beschädigt oder wurde verändert. Bitte den Bescheid neu erzeugen.");
        }
    }
    await db.transaction(async (tx) => {
        const [identity] = await tx.select({ boardId: cards.boardId }).from(cards).where(trashAnd(activeRows.cards, eq(cards.id, cardId)));
        if (!identity)
            throw new LockGateError("Karte nicht verfügbar.");
        const [board] = await tx.select().from(boards).where(trashAnd(activeRows.boards, eq(boards.id, identity.boardId))).for("share");
        if (!board?.isApplicationBoard || board.inventoryBoardId != null || !await canEditBoard(user, board))
            throw new Error("Kein Schreibzugriff auf dieses Antragsboard.");
        if (board.closedAt)
            throw new LockGateError("Dieses Board ist abgeschlossen und kann nicht mehr geändert werden.");
        const [card] = await tx.select().from(cards).where(trashAnd(activeRows.cards, and(eq(cards.id, cardId), eq(cards.boardId, board.id)))).for("update");
        if (!card)
            throw new LockGateError("Karte nicht verfügbar.");
        if (card.lockedAt)
            return;
        const [status] = await tx.select().from(boardStatuses).where(trashAnd(activeRows.boardStatuses, and(eq(boardStatuses.id, card.statusId), eq(boardStatuses.isLockColumn, true)))).for("share");
        if (!status || card.statusId !== expectedStatusId)
            throw new LockGateError("Die Spalte wurde geändert. Bitte neu laden.");
        if (gate) {
            const fresh = await portalLockGate(card, tx, { checkSignature: false });
            if (fresh?.blocking.length) throw new LockGateError(fresh.blocking.join(" "));
            const [current] = await tx.select().from(attachments).where(and(eq(attachments.cardId, cardId), eq(attachments.kind, "decision"))).for("update");
            if (!current || !decision || current.id !== decision.id || current.path !== decision.path) throw new LockGateError("Der Antragsbescheid wurde gerade geändert. Bitte neu laden.");
            if (decisionBytes) await recordDecisionHash(cardId, current.id, decisionBytes, tx);
        }
        await tx.update(cards).set({ lockedAt: new Date(), lockedBy: user.id, archivedAt: null, doneSince: null, updatedAt: new Date() }).where(eq(cards.id, card.id));
        await tx.insert(cardActivity).values({ cardId: card.id, userId: user.id, type: "locked", detail: gate?.unsigned ? "Karte dauerhaft gesperrt und öffentlicher Status bestätigt (Bescheid ohne Signatur bestätigt)" : "Karte dauerhaft gesperrt und öffentlicher Status bestätigt" });
    });
    // The database trigger queues the archive in the lock transaction.
    // This post-commit call only accelerates delivery; the worker survives a lost call.
    // Shared by UI, REST and MCP, and idempotent for an already locked card.
    await archiveAfterCommit(cardId);
}
