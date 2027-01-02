// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

// Account-based finance overviews (Migration 0118): one account, one calendar
// year, no source boards. The application list shows every card, on any board,
// with planned amounts on the account for this year or payments in this year's
// cashbook of the account. Payments count by cashbook year; planned amounts by
// the card's plan year (linked meeting, otherwise creation year).
import { addTitleAmount } from "@/lib/finance-plan";
import { filterAsync } from "@/lib/filter-async";
import { noForecastStatusIds } from "@/lib/application-board-roles";
import { asResourceViewer } from "@/lib/system-user";
import { activeRows } from "@/lib/trash-visibility";
import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { gather } from "@/lib/db/gather";
import { accounts, boards, cards, cardBudgetPlans, cardBudgetPositions, cashbookEntries, users, type FinanceBoard } from "@/lib/db/schema";
import { canAccessBoard } from "@/lib/authz";
import { cashbookPermission } from "@/lib/cashbook/access";
import { effectiveCashbookEntries } from "@/lib/cashbook/projection";
import { accountCashbooks, cardPlanYears } from "@/lib/finance-accounts";
import type { AntragRow } from "@/lib/finance-data";

export type AccountFinanceProjection = {
  accountName: string;
  cashbook: { id: number; name: string } | null;
  /** The finance owner cannot read this year's cashbook of the account. */
  cashbookUnreadable: boolean;
  live: Map<string, number>;
  actual: Map<string, number>;
  cardRows: AntragRow[];
  /** Gebuchte Einnahmen je Einnahmetitel und Anfangsbestand des Kassenbuchs dieses Jahres; null ohne lesbares Kassenbuch. */
  income: IncomeProjection | null;
  /** Effektive Buchungen je Karte und Haushaltstitel über alle lesbaren Kassenbücher des Kontos. */
  paidByCard: Map<number, Map<string, number>>;
};

export type IncomeProjection = { received: Map<string, number>; openingBalance: number | null; openingBalanceTitle: string | null };
type Row = { amount: number; budgetTitle: string; accountId?: number | null };

type Reader = Pick<typeof db, "select">;

export async function accountFinanceProjection(fb: FinanceBoard, reader: Reader = db): Promise<AccountFinanceProjection> {
  const accountId = fb.accountId!, year = fb.year!;
  const containing = sql`${cardBudgetPlans.allocations} @> jsonb_build_array(jsonb_build_object('accountId', ${accountId}::integer))`;
  const [[account], [ownerRow], books, planned, positioned, single] = await gather(reader, [
    () => reader.select({ name: accounts.name }).from(accounts).where(eq(accounts.id, accountId)),
    () => reader.select().from(users).where(eq(users.id, fb.ownerId)),
    () => accountCashbooks(accountId, reader),
    // Candidates: plans, budget positions or legacy single values on the account (booked cards follow below).
    () => reader.select({ cardId: cardBudgetPlans.cardId }).from(cardBudgetPlans).where(and(activeRows.cardBudgetPlans, containing)),
    () => reader.select({ cardId: cardBudgetPositions.cardId }).from(cardBudgetPositions).where(and(activeRows.cardBudgetPositions, eq(cardBudgetPositions.accountId, accountId))),
    () => reader.select({ cardId: cards.id }).from(cards).where(and(activeRows.cards, eq(cards.budgetMode, "single"), eq(cards.accountId, accountId))),
  ]);
  // System-owned overviews (fiscal years) read all sources; others use the owner's own rights.
  const owner = ownerRow ? asResourceViewer(ownerRow) : undefined;

  // Payments: every readable cashbook of the account; totals only from this year's book.
  const readable = await filterAsync(books, async book => ownerRow?.isSystem || (!!owner && ["manage", "read", "write"].includes(await cashbookPermission(owner, book) ?? "")));
  const yearBook = books.find(book => book.year === year) ?? null;
  const readableYearBook = yearBook && readable.some(book => book.id === yearBook.id) ? yearBook : null;
  const entries = readable.length
    ? effectiveCashbookEntries(await reader.select().from(cashbookEntries).where(and(activeRows.cashbookEntries, inArray(cashbookEntries.cashbookId, readable.map(book => book.id))))).filter(entry => entry.state === "posted")
    : [];
  const live = new Map<string, number>(), actual = new Map<string, number>();
  const paidAll = new Map<number, Map<string, number>>(), paidYear = new Map<number, Map<string, number>>();
  const received = new Map<string, number>();
  for (const entry of entries) {
    const inYear = entry.cashbookId === readableYearBook?.id;
    // Einnahmen sind keine Ausgaben: nur die des Jahres-Kassenbuchs, getrennt je Einnahmetitel.
    if (entry.kind === "income") { if (inYear) addTitleAmount(received, entry.data.budgetTitle, entry.data.amount); continue; }
    if (inYear) { addTitleAmount(actual, entry.data.budgetTitle, entry.data.amount); addTitleAmount(live, entry.data.budgetTitle, entry.data.amount); }
    if (entry.data.cardId == null) continue;
    for (const [target, include] of [[paidAll, true], [paidYear, inYear]] as const) {
      if (!include) continue;
      const titles = target.get(entry.data.cardId) ?? new Map<string, number>();
      addTitleAmount(titles, entry.data.budgetTitle, entry.data.amount);
      target.set(entry.data.cardId, titles);
    }
  }

  const ids = [...new Set([...planned, ...positioned, ...single].map(row => row.cardId).concat([...paidYear.keys()]))];
  const cardList = ids.length ? await reader.select().from(cards).where(and(activeRows.cards, inArray(cards.id, ids))) : [];
  const cardIds = cardList.map(card => card.id);
  const [plans, positions, boardRows, years] = cardIds.length ? await gather(reader, [
    () => reader.select().from(cardBudgetPlans).where(and(activeRows.cardBudgetPlans, inArray(cardBudgetPlans.cardId, cardIds))),
    () => reader.select().from(cardBudgetPositions).where(and(activeRows.cardBudgetPositions, inArray(cardBudgetPositions.cardId, cardIds))),
    () => reader.select().from(boards).where(and(activeRows.boards, inArray(boards.id, [...new Set(cardList.map(card => card.boardId))]))),
    () => cardPlanYears(cardIds, reader),
  ]) : [[], [], [], new Map<number, number>()];
  const readableBoards = new Set((await filterAsync(boardRows, async board => ownerRow?.isSystem || (!!owner && await canAccessBoard(owner, board)))).map(board => board.id));

  const cardById = new Map(cardList.map(row => [row.id, row])), boardById = new Map(boardRows.map(row => [row.id, row])), planByCard = new Map(plans.map(row => [row.cardId, row]));
  const positionsByCard = new Map<number, typeof positions>();
  for (const row of positions) { const list = positionsByCard.get(row.cardId); if (list) list.push(row); else positionsByCard.set(row.cardId, [row]); }
  // Wie bisher zählt je Antrag die erste Buchung.
  const entryByCard = new Map([...entries].reverse().map(entry => [entry.data.cardId, entry]));
  const cardRows: AntragRow[] = [];
  for (const id of new Set([...cardIds, ...paidYear.keys()])) {
    const card = cardById.get(id), board = card ? boardById.get(card.boardId) : undefined;
    if (card && (!board || board.inventoryBoardId != null)) continue;
    const visible = !!card && readableBoards.has(card.boardId);
    const plan = planByCard.get(id);
    const budgetRows: Row[] = !visible ? [] : plan ? plan.allocations
      : card!.budgetMode === "positions" ? (positionsByCard.get(id) ?? []).map(row => ({ amount: row.approvedAmount ?? 0, budgetTitle: row.budgetTitle ?? "", accountId: row.accountId }))
      : [{ amount: card!.approvedAmount ?? 0, budgetTitle: card!.budgetTitle ?? "", accountId: card!.accountId }];
    const onAccount = budgetRows.filter(row => row.accountId === accountId && row.budgetTitle);
    const plannedInYear = visible && onAccount.length > 0 && years.get(id) === year;
    const booked = paidYear.has(id);
    if (!plannedInYear && !booked) continue;
    const planned = new Map<string, number>();
    // Gesperrte Übersichten bleiben, wie sie abgeschlossen wurden: Zahlungen und Einplanungen des Folgejahres (übertragene Anträge) zählen dort nicht mit.
    if (plannedInYear || !fb.closedAt) for (const row of onAccount) addTitleAmount(planned, row.budgetTitle, row.amount);
    // Amounts show right away; only cashbook selection requires a locked card (lib/cashbook/eligibility.ts).
    const paid = (fb.closedAt ? paidYear : paidAll).get(id) ?? new Map<string, number>();
    // Open applications count at least their plan per title; overpayments and
    // payments of completed, expired, rejected or withdrawn applications stay as booked.
    const open = !fb.closedAt && plannedInYear && visible && !card!.withdrawnAt && !!board && !noForecastStatusIds(board).includes(card!.statusId);
    if (open) {
      for (const [title, value] of planned) { const missing = value - (paid.get(title) ?? 0); if (missing > 0) addTitleAmount(live, title, missing); }
    }
    const titles = [...new Set([...planned.keys(), ...paid.keys()])];
    const breakdown = titles.map(title => ({ title, approved: planned.get(title) ?? 0, paid: paid.get(title) ?? 0,
      // Wie die Live-Ausgaben: Abgeschlossene, verfallene, abgelehnte und zurückgezogene Anträge erhalten nichts mehr;
      // zählt die Einplanung zu einem anderen Haushaltsjahr, steht der offene Betrag dort.
      outstanding: open ? Math.max(0, (planned.get(title) ?? 0) - (paid.get(title) ?? 0)) : 0 }));
    const sourceEntry = entryByCard.get(id);
    const number = visible ? card!.number : sourceEntry?.data.number ?? String(id);
    cardRows.push({
      id, number, title: visible ? card!.title : `Antrag ${number}`, applicant: visible ? card!.applicant : "",
      budgetTitle: titles.join(", "),
      instructionDate: visible ? card!.instructionDate : null, transferDate: visible ? card!.transferDate : null,
      accountId, approvedAmount: breakdown.reduce((sum, row) => sum + row.outstanding, 0),
      actualAmount: breakdown.reduce((sum, row) => sum + row.paid, 0), breakdown,
      ...(!visible && sourceEntry ? { href: `/intern/kassenbuch/vorgang/${sourceEntry.id}` } : {}),
    });
  }
  return {
    accountName: account?.name ?? "—",
    cashbook: readableYearBook ? { id: readableYearBook.id, name: readableYearBook.name } : null,
    cashbookUnreadable: !!yearBook && !readableYearBook,
    live, actual, cardRows, paidByCard: paidAll,
    income: readableYearBook ? { received, openingBalance: readableYearBook.openingBalance, openingBalanceTitle: readableYearBook.openingBalanceTitle } : null,
  };
}
