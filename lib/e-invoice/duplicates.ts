// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

/**
 * „Diese Rechnung gibt es schon“: gleicher Rechnungssteller und gleiche
 * Rechnungsnummer. Nur ein Hinweis, blockiert nie. Genannt werden ausschließlich
 * Stellen, die die Person selbst sehen darf.
 */
import { and, eq, inArray, or, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { attachments, boards, cards, cashbookEntries, type User } from "@/lib/db/schema";
import { canAccessBoard } from "@/lib/authz";
import { getVisibleFieldKeys } from "@/lib/board-fields";
import { isCardAttachmentVisible } from "@/lib/card-attachment-visibility";
import type { CashbookFile } from "@/lib/cashbook-types";
import { activeRows } from "@/lib/trash-visibility";
import { invoiceKey } from "./summary";

export type InvoiceDuplicate = { label: string; href?: string };
const MAX_SHOWN = 5;
const add = (map: Map<number | string, InvoiceDuplicate[]>, id: number | string, hint: InvoiceDuplicate) => {
  const list = map.get(id) ?? [];
  if (list.length < MAX_SHOWN && !list.some((entry) => entry.label === hint.label)) map.set(id, [...list, hint]);
};

/** Weitere Fundstellen je Anhang der Karte: andere Dateien derselben Karte und zugänglicher Karten. */
export async function cardInvoiceDuplicates(user: User, cardId: number, files: readonly { id: number; invoiceKey: string | null }[]): Promise<Map<number, InvoiceDuplicate[]>> {
  const result = new Map<number, InvoiceDuplicate[]>(), keys = [...new Set(files.flatMap((file) => file.invoiceKey ?? []))];
  if (!keys.length) return result;
  const rows = await db.select({ file: attachments, card: cards, board: boards }).from(attachments)
    .innerJoin(cards, and(activeRows.cards, eq(cards.id, attachments.cardId))).innerJoin(boards, and(activeRows.boards, eq(boards.id, cards.boardId)))
    .where(and(activeRows.attachments, inArray(attachments.invoiceKey, keys))).orderBy(attachments.id).limit(200);
  const visible = new Map<number, Set<string> | null>();
  for (const { board } of rows) if (!visible.has(board.id)) visible.set(board.id, await canAccessBoard(user, board) ? await getVisibleFieldKeys(board.id) : null);
  for (const { file, card, board } of rows) {
    const fields = visible.get(board.id);
    if (!fields || !isCardAttachmentVisible(file, fields)) continue;
    const name = (fields.has("number") && card.number?.trim()) || card.title;
    const hint = card.id === cardId ? { label: file.filename } : { label: `${name} (${file.filename})`, href: `/intern/card/${card.id}` };
    for (const own of files) if (own.id !== file.id && own.invoiceKey === file.invoiceKey) add(result, own.id, hint);
  }
  return result;
}

/** Weitere Vorgänge desselben Kassenbuchs mit derselben Rechnung; Stände einer Korrekturkette zählen als einer. */
export async function cashbookInvoiceDuplicates(
  entry: { id: number; cashbookId: number; files: CashbookFile[] },
  options: { officeOnly?: boolean } = {},
): Promise<Map<string, InvoiceDuplicate[]>> {
  const result = new Map<string, InvoiceDuplicate[]>(), own = entry.files.filter((file) => !file.obsolete && file.invoice && invoiceKey(file.invoice));
  if (!own.length) return result;
  // Alle Vorgänge dieses Kassenbuchs laden, die E-Rechnungsdaten enthalten (plus Korrekturkette),
  // damit normalisierte Rechnungsnummern („RE-2026-001“ vs. „re 2026/001“) zuverlässig gefunden werden.
  const rows = await db.select({
    id: cashbookEntries.id,
    correctsId: cashbookEntries.correctsId,
    bookingNumber: cashbookEntries.bookingNumber,
    state: cashbookEntries.state,
    kind: cashbookEntries.kind,
    files: cashbookEntries.files,
  }).from(cashbookEntries)
    .where(and(
      activeRows.cashbookEntries,
      eq(cashbookEntries.cashbookId, entry.cashbookId),
      or(
        eq(cashbookEntries.id, entry.id),
        sql`${cashbookEntries.correctsId} IS NOT NULL`,
        sql`EXISTS (SELECT 1 FROM jsonb_array_elements(${cashbookEntries.files}) AS f WHERE f ? 'invoice' AND f->>'invoice' IS NOT NULL)`,
      ),
    ))
    .orderBy(cashbookEntries.id);
  const corrects = new Map(rows.map((row) => [row.id, row.correctsId]));
  const root = (id: number): number => { let current = id; for (let next = corrects.get(current); next != null; next = corrects.get(current)) current = next; return current; };
  const ownRoot = root(entry.id);
  for (const file of own) {
    const fileKey = invoiceKey(file.invoice!);
    if (!fileKey) continue;
    // Pro fremder Korrekturkette nur den neuesten (höchste ID) sichtbaren Stand nennen.
    const latestByChain = new Map<number, (typeof rows)[number]>();
    for (const row of rows) {
      const chainRoot = root(row.id);
      if (chainRoot === ownRoot) continue;
      if (options.officeOnly && (row.state !== "posted" || row.kind === "income")) continue;
      const matches = row.files.some((other) => !other.obsolete && other.invoice && invoiceKey(other.invoice) === fileKey);
      if (matches) latestByChain.set(chainRoot, row);
    }
    for (const row of latestByChain.values()) {
      add(result, file.id, { label: row.bookingNumber ?? `Vorgang #${row.id}`, href: `/intern/kassenbuch/vorgang/${row.id}` });
    }
  }
  return result;
}
