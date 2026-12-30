// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
import { filterAsync } from "@/lib/filter-async";
import { versionPayload } from "@/lib/application-portal/versions";
import { accountApplicationCardIds } from "./eligibility";
import { activeRows } from "@/lib/trash-visibility";
import { and as trashAnd } from "drizzle-orm";
import { and, asc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { applicationVersions, attachments, boards, cards, cashbookEntries, type User } from "@/lib/db/schema";
import { canAccessBoard } from "@/lib/authz";
import { getVisibleFieldKeysForBoards } from "@/lib/board-fields";
import { isCardAttachmentVisible } from "@/lib/card-attachment-visibility";
import type { Cashbook } from "./access";
/** Selectable applications: for year cashbooks the locked cards of the account's application list, otherwise the configured boards. */
export async function cashbookCandidates(user: User, book: Cashbook) {
    if (book.accountId != null) {
        const ids = [...await accountApplicationCardIds(book.accountId, book.year)];
        return ids.length ? candidates(await db.select(candidateCard).from(cards).where(trashAnd(activeRows.cards, inArray(cards.id, ids))).orderBy(asc(cards.number), asc(cards.id))) : [];
    }
    const sourceIds = book.config.sourceBoardIds;
    if (!sourceIds.length) return [];
    const sources = (await db.select().from(boards).where(trashAnd(activeRows.boards, inArray(boards.id, sourceIds)))).filter(board => board.isApplicationBoard);
    const boardIds = (await filterAsync(sources, board => canAccessBoard(user, board))).map(board => board.id);
    if (!boardIds.length) return [];
    const rows = await db.select(candidateCard).from(cards).where(trashAnd(activeRows.cards, and(inArray(cards.boardId, boardIds), isNotNull(cards.lockedAt)))).orderBy(asc(cards.id));
    // Reihenfolge der eingestellten Boards, darin nach Karte.
    return candidates(rows.sort((a, b) => sourceIds.indexOf(a.boardId) - sourceIds.indexOf(b.boardId)));
}
const candidateCard = { id: cards.id, boardId: cards.boardId, number: cards.number, title: cards.title };
/** Quittungen und Überweisungsdaten aller Anträge gesammelt laden, nicht je Antrag. */
async function candidates(rows: { id: number; boardId: number; number: string | null; title: string }[]) {
    if (!rows.length) return [];
    const ids = rows.map(card => card.id);
    const [visible, files, versions] = await Promise.all([
        getVisibleFieldKeysForBoards([...new Set(rows.map(card => card.boardId))]),
        db.select({ id: attachments.id, cardId: attachments.cardId, filename: attachments.filename, kind: attachments.kind, uploadPurpose: attachments.uploadPurpose, invoice: attachments.invoice }).from(attachments)
            .where(trashAnd(activeRows.attachments, and(inArray(attachments.cardId, ids), eq(attachments.kind, "other"), eq(attachments.mime, "application/pdf"), eq(attachments.uploadPurpose, "receipt")))).orderBy(asc(attachments.id)),
        db.select({ cardId: applicationVersions.cardId, payload: applicationVersions.payload }).from(applicationVersions).where(and(inArray(applicationVersions.cardId, ids), isNull(applicationVersions.supersededAt))),
    ]);
    const receipts = new Map<number, typeof files>();
    for (const file of files) { const list = receipts.get(file.cardId); if (list) list.push(file); else receipts.set(file.cardId, [file]); }
    // Antragsportal: Die aktuelle Fassung enthält Überweisungsdaten aus Anlage B.
    const withPayee = new Set(versions.filter(version => versionPayload(version).payee != null).map(version => version.cardId));
    return rows.map(card => ({
        id: card.id, label: [card.number, card.title].filter(Boolean).join(" · "), number: card.number ?? String(card.id),
        receipts: (receipts.get(card.id) ?? []).filter(file => isCardAttachmentVisible(file, visible.get(card.boardId)!)).map(({ id, filename, invoice }) => ({ id, filename, invoice })),
        hasAnnexB: withPayee.has(card.id),
    }));
}
/** Book access is intentionally not required for the board's read-only payment summary. */
export async function postedCardBookings(cardId: number) { return db.select({ id: cashbookEntries.id, bookingNumber:cashbookEntries.bookingNumber, cashbookId: cashbookEntries.cashbookId, data: cashbookEntries.data, authorizedAt: cashbookEntries.authorizedAt, bookingDate: cashbookEntries.bookingDate, correctsId: cashbookEntries.correctsId }).from(cashbookEntries).where(trashAnd(activeRows.cashbookEntries, and(eq(cashbookEntries.state, "posted"), sql `${cashbookEntries.data}->>'cardId' = ${String(cardId)}`))).then(rows => rows.filter(r => r.data.cardId === cardId)); }
export function effectiveCashbookEntries<T extends {
    id: number;
    correctsId: number | null;
}>(entries: T[]) { const superseded = new Set(entries.flatMap(e => e.correctsId ? [e.correctsId] : [])); return entries.filter(e => !superseded.has(e.id)); }
