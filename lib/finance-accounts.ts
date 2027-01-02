// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

// Account-based finance model (Migrations 0118/0119): a finance overview and a cashbook
// each belong to exactly one account and calendar year. Planned amounts belong to the
// fiscal year of the card's application board; boards outside the year model fall back
// to the year of the linked meeting, otherwise the creation year.
import { activeRows } from "@/lib/trash-visibility";
import { and, asc, eq, inArray, isNotNull, ne } from "drizzle-orm";
import { db } from "@/lib/db";
import { boards, cards, cardBudgetPlans, cardBudgetPositions, cardMeetingLinks, cashbooks, financeBoards, fiscalYearAccounts, fiscalYears, meetings } from "@/lib/db/schema";
import { berlinYearMonth } from "@/lib/dates";

type Reader = Pick<typeof db, "select">;

export function berlinYear(value: Date | string | number = new Date()): number {
  return Number(berlinYearMonth(value).slice(0, 4));
}

/** Plan year per card: fiscal year of its board, else linked active meeting (Europe/Berlin), else creation year. */
export async function cardPlanYears(cardIds: number[], reader: Reader = db): Promise<Map<number, number>> {
  if (!cardIds.length) return new Map();
  const rows = await reader
    .select({ id: cards.id, createdAt: cards.createdAt, startsAt: meetings.startsAt, fiscalYear: fiscalYears.year })
    .from(cards)
    .leftJoin(boards, eq(boards.id, cards.boardId))
    .leftJoin(fiscalYears, eq(fiscalYears.id, boards.fiscalYearId))
    .leftJoin(cardMeetingLinks, eq(cardMeetingLinks.cardId, cards.id))
    .leftJoin(meetings, and(eq(meetings.id, cardMeetingLinks.meetingId), activeRows.meetings))
    .where(inArray(cards.id, cardIds));
  return new Map(rows.map(row => [row.id, row.fiscalYear ?? berlinYear(row.startsAt ?? row.createdAt)]));
}

export async function cardPlanYear(cardId: number, reader: Reader = db): Promise<number> {
  return (await cardPlanYears([cardId], reader)).get(cardId) ?? berlinYear();
}

/** The finance overview of an account and year, if one exists. */
export async function accountFinanceBoardId(accountId: number, year: number, reader: Reader = db, lock = false): Promise<number | null> {
  const query = reader.select({ id: financeBoards.id }).from(financeBoards)
    .where(and(activeRows.financeBoards, eq(financeBoards.accountId, accountId), eq(financeBoards.year, year)));
  const [row] = await (lock ? query.for("share") : query);
  return row?.id ?? null;
}

/**
 * Konten, die diese Karten tatsächlich für eine Finanzübersicht einplanen
 * (Einplanung, sonst Positionen, sonst Einzelwert mit Haushaltstitel).
 * Liest bewusst ohne `activeRows`, damit auch Karten im Papierkorb vor einer
 * Wiederherstellung geprüft werden können.
 */
export async function cardPlannedAccountIds(cardIds: number[], reader: Reader = db): Promise<Map<number, number[]>> {
  const result = new Map<number, number[]>();
  if (!cardIds.length) return result;
  // Sequenziell statt Promise.all: `reader` kann eine einzelne Transaktionsverbindung (tx) sein.
  const cardRows = await reader
    .select({ id: cards.id, budgetMode: cards.budgetMode, accountId: cards.accountId, budgetTitle: cards.budgetTitle })
    .from(cards)
    .where(inArray(cards.id, cardIds));
  const plans = await reader
    .select({ cardId: cardBudgetPlans.cardId, allocations: cardBudgetPlans.allocations })
    .from(cardBudgetPlans)
    .where(inArray(cardBudgetPlans.cardId, cardIds));
  const positions = await reader
    .select({ cardId: cardBudgetPositions.cardId, accountId: cardBudgetPositions.accountId, budgetTitle: cardBudgetPositions.budgetTitle })
    .from(cardBudgetPositions)
    .where(inArray(cardBudgetPositions.cardId, cardIds));
  const planByCard = new Map(plans.map((p) => [p.cardId, p.allocations]));
  const posByCard = new Map<number, typeof positions>();
  for (const pos of positions) {
    const list = posByCard.get(pos.cardId);
    if (list) list.push(pos);
    else posByCard.set(pos.cardId, [pos]);
  }
  for (const card of cardRows) {
    const plan = planByCard.get(card.id);
    let accs: number[];
    if (plan) {
      accs = plan.flatMap((row) => (row.accountId && row.budgetTitle ? [row.accountId] : []));
    } else if (card.budgetMode === "positions") {
      accs = (posByCard.get(card.id) ?? []).flatMap((row) => (row.accountId && row.budgetTitle ? [row.accountId] : []));
    } else {
      accs = card.accountId && card.budgetTitle ? [card.accountId] : [];
    }
    const unique = [...new Set(accs)];
    if (unique.length) result.set(card.id, unique);
  }
  return result;
}

/** Prüft mehrere (accountId, year)-Paare unter sortierter FOR-SHARE-Sperre auf finance_boards. */
export async function closedAccountYears(pairs: readonly { accountId: number; year: number }[], reader: Reader = db): Promise<number | null> {
  const unique = new Map<string, { accountId: number; year: number }>();
  for (const pair of pairs) unique.set(`${pair.accountId}:${pair.year}`, pair);
  if (!unique.size) return null;
  const accountIds = [...new Set([...unique.values()].map((p) => p.accountId))];
  const years = [...new Set([...unique.values()].map((p) => p.year))];
  const rows = await reader
    .select({ id: financeBoards.id, accountId: financeBoards.accountId, year: financeBoards.year, closedAt: financeBoards.closedAt })
    .from(financeBoards)
    .where(and(activeRows.financeBoards, inArray(financeBoards.accountId, accountIds), inArray(financeBoards.year, years)))
    .orderBy(asc(financeBoards.id))
    .for("share");
  const hit = rows.find((row) => row.closedAt != null && row.accountId != null && row.year != null && unique.has(`${row.accountId}:${row.year}`));
  return hit?.year ?? null;
}

/** Ob die Finanzübersicht eines dieser Konten für das Jahr endgültig gesperrt ist. */
export async function closedAccountYear(accountIds: number[], year: number, reader: Reader = db): Promise<boolean> {
  if (!accountIds.length) return false;
  return (await closedAccountYears(accountIds.map((accountId) => ({ accountId, year })), reader)) != null;
}

/** Title catalog of an account for a plan year; falls back to the account's former catalog setting. */
export async function accountCatalogFinanceBoardId(account: { id: number; financeBoardId: number | null }, year: number, reader: Reader = db, lock = false): Promise<number | null> {
  return (await accountFinanceBoardId(account.id, year, reader, lock)) ?? account.financeBoardId;
}

/** Cashbooks with an account use that account's finance overview of the cashbook year. */
export async function cashbookCatalogFinanceBoardId(book: { accountId: number | null; year: number; financeBoardId: number | null }, reader: Reader = db, lock = false): Promise<number | null> {
  return book.accountId != null ? accountFinanceBoardId(book.accountId, book.year, reader, lock) : book.financeBoardId;
}

/** The cashbook of an account and year, if one exists. */
export async function accountYearCashbook(accountId: number, year: number, reader: Reader = db) {
  const [book] = await reader.select().from(cashbooks).where(and(activeRows.cashbooks, eq(cashbooks.accountId, accountId), eq(cashbooks.year, year)));
  return book ?? null;
}

/** All active cashbooks of an account (every year). */
export async function accountCashbooks(accountId: number, reader: Reader = db) {
  return reader.select().from(cashbooks).where(and(activeRows.cashbooks, eq(cashbooks.accountId, accountId)));
}

/** Whether another active finance overview already uses this account and year. */
export async function accountYearTaken(accountId: number, year: number, exceptId: number | null, reader: Reader = db): Promise<boolean> {
  const rows = await reader.select({ id: financeBoards.id }).from(financeBoards)
    .where(and(activeRows.financeBoards, eq(financeBoards.accountId, accountId), eq(financeBoards.year, year), ...(exceptId ? [ne(financeBoards.id, exceptId)] : [])));
  return rows.length > 0;
}

/** Whether another active cashbook already uses this account and year. */
export async function cashbookAccountYearTaken(accountId: number, year: number, exceptId: number | null, reader: Reader = db): Promise<boolean> {
  const rows = await reader.select({ id: cashbooks.id }).from(cashbooks)
    .where(and(activeRows.cashbooks, isNotNull(cashbooks.accountId), eq(cashbooks.accountId, accountId), eq(cashbooks.year, year), ...(exceptId ? [ne(cashbooks.id, exceptId)] : [])));
  return rows.length > 0;
}

export const YEAR_CASHBOOK_CLOSED_MESSAGE = "In diesem Haushaltsjahr ist bereits ein Kassenbuch gesperrt. Dafür mussten alle Antragsboards des Jahres gesperrt sein; ein weiteres offenes Antragsboard ist dort nicht mehr möglich.";

/**
 * Ob im Haushaltsjahr schon ein Kassenbuch gesperrt ist. Der Abschluss verlangt die Reihenfolge Antragsboards,
 * Kassenbücher, Finanzübersichten: Ein danach angelegtes oder zugeordnetes offenes Board unterliefe sie, seine
 * Einplanungen ließen sich in diesem Jahr nie mehr auszahlen. Aufrufer halten die Jahreszeile gesperrt.
 */
export async function yearHasClosedCashbook(year: { id: number; year: number }, reader: Reader = db): Promise<boolean> {
  const [closed] = await reader
    .select({ id: cashbooks.id })
    .from(cashbooks)
    .innerJoin(fiscalYearAccounts, and(eq(fiscalYearAccounts.accountId, cashbooks.accountId), eq(fiscalYearAccounts.fiscalYearId, year.id)))
    .where(and(activeRows.cashbooks, eq(cashbooks.year, year.year), isNotNull(cashbooks.closedAt)))
    .limit(1);
  return !!closed;
}
