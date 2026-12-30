// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
import { filterAsync } from "@/lib/filter-async";
import { notFound } from "next/navigation";
import { isSystemOwned } from "@/lib/system-user";
import { AutoSettingsLayout } from "@/components/ui/AutoSettingsLayout";
import { PageHeader } from "@/components/ui/PageHeader";
import { activeRows } from "@/lib/trash-visibility";
import { and as trashAnd } from "drizzle-orm";
import { formatDateTime } from "@/lib/dates";
import { and, desc, eq, isNull } from "drizzle-orm";
import { db } from "@/lib/db";
import { users, groups, cashbookAccess, cashbookActivity, cashbookEntries, boards, type User } from "@/lib/db/schema";
import { requireUser } from "@/lib/auth";
import { canAccessBoard } from "@/lib/authz";
import { cashbookWriters, requireCashbook } from "@/lib/cashbook/access";
import { getAccessibleFinanceBoards, getFinanceBoardById } from "@/lib/finance";
import { formatBookingNumber } from "@/lib/cashbook/booking-number";
import { CashbookArchiveSettings } from "@/components/cashbook/CashbookArchiveSettings";
import { cashbookArchiveSettings } from "@/lib/cashbook/archive";
import { CashbookSettings } from "@/components/cashbook/CashbookSettings";
import { OpeningBalanceSettings } from "@/components/cashbook/OpeningBalanceSettings";
import { previousYearClosing } from "@/lib/cashbook/income";
import { getCashbookBudgetTitles } from "@/lib/budget-title-catalog";
import { getAccountDetails } from "@/lib/accounts";
import { isYearBound } from "@/lib/fiscal-years";
import { accountFinanceBoardId } from "@/lib/finance-accounts";
async function accountCatalogFor(book: { accountId: number | null; year: number }) { if (book.accountId == null) return null; const id = await accountFinanceBoardId(book.accountId, book.year); const fb = id ? await getFinanceBoardById(id) : null; return fb ? { id: fb.id, name: fb.name } : null; }
async function financeSourcesFor(user: User, currentId: number | null) {
    const [accessible, current] = await Promise.all([getAccessibleFinanceBoards(user), currentId ? getFinanceBoardById(currentId) : null]);
    const sources = accessible.map(board => ({ id: board.id, name: board.name }));
    // Eine nicht mehr lesbare, aber gespeicherte Zuordnung bleibt auswählbar.
    if (current && !sources.some(board => board.id === current.id)) sources.push({ id: current.id, name: current.name });
    return sources;
}
async function applicationBoardsFor(user: User) {
    const rows = await db.select().from(boards).where(trashAnd(activeRows.boards, eq(boards.isApplicationBoard, true)));
    return (await filterAsync(rows, board => canAccessBoard(user, board))).map(board => ({ id: board.id, name: board.name }));
}
export default async function Settings({ params }: {
    params: Promise<{
        id: string;
    }>;
}) { const user = await requireUser(); const access = await requireCashbook(user, Number((await params).id), "manage").catch(() => null); if (!access) notFound(); const { book } = access;
    const [archiveSettings, financeSources, allGroups, people, history, sourceBoards, allAccounts, yearBound, posted, accountCatalog, writers, grants, incomeTitles, previous] = await Promise.all([
        book.ownerId === user.id || (user.role === "admin" && await isSystemOwned(book)) ? cashbookArchiveSettings(user, book.id) : null,
        financeSourcesFor(user, book.financeBoardId),
        db.select().from(groups).where(activeRows.groups),
        db.select().from(users).where(eq(users.isActive, true)).then(rows => rows.map(u => ({ id: u.id, name: u.name || u.username }))),
        db.select({ event: cashbookActivity, name: users.name, username: users.username }).from(cashbookActivity).innerJoin(users, eq(users.id, cashbookActivity.userId)).where(trashAnd(activeRows.cashbookActivity, and(eq(cashbookActivity.cashbookId, book.id), isNull(cashbookActivity.entryId)))).orderBy(desc(cashbookActivity.createdAt)),
        applicationBoardsFor(user),
        getAccountDetails(),
        isYearBound(book.accountId, book.year),
        db.select({ id: cashbookEntries.id }).from(cashbookEntries).where(and(eq(cashbookEntries.cashbookId, book.id), eq(cashbookEntries.state, "posted"))).limit(1),
        accountCatalogFor(book),
        cashbookWriters(book),
        db.select().from(cashbookAccess).where(trashAnd(activeRows.cashbookAccess, eq(cashbookAccess.cashbookId, book.id))),
        getCashbookBudgetTitles(book, "income"),
        previousYearClosing(user, book),
    ]);
    const linkedAccount = book.accountId != null ? allAccounts.find(a => a.id === book.accountId) : null; return <div className="mx-auto max-w-settings"><PageHeader sticky breadcrumbs={[{label:"Kassenbücher",href:"/intern/kassenbuch"},{label:book.name,href:`/intern/kassenbuch/${book.id}`},{label:"Einstellungen"}]} title="Kassenbuch-Einstellungen" meta={<span>{book.name}</span>}/><AutoSettingsLayout><CashbookSettings year={book.year} yearBound={yearBound} yearLocked={posted.length > 0} financeBoards={financeSources} financeBoardId={book.financeBoardId} accounts={allAccounts.map(a=>({id:a.id,name:a.name}))} accountId={book.accountId} accountMissingIban={!!linkedAccount && !linkedAccount.iban} accountCatalog={accountCatalog} id={book.id} revision={book.revision} initial={book.config} nextNumber={book.nextNumber} nextBookingNumber={book.nextBookingNumber} people={people} writers={writers.map(u => ({ id: u.id, name: u.name || u.username }))} groups={allGroups.map(g => ({ id: g.id, name: g.name }))} grants={grants} boards={sourceBoards}/><OpeningBalanceSettings id={book.id} revision={book.revision} year={book.year} openingBalance={book.openingBalance} openingBalanceTitle={book.openingBalanceTitle} incomeTitles={incomeTitles} previous={previous}/>{archiveSettings&&<CashbookArchiveSettings bookId={book.id} initial={archiveSettings} bookingExample={formatBookingNumber(book.config.bookingNumbering,book.nextBookingNumber)}/>}<section id="bereich-verlauf" data-settings-section="Verlauf" data-settings-group="Verlauf" className="card scroll-mt-20 md:scroll-mt-6 space-y-3 p-5"><h2 className="text-base font-semibold text-primary">Verlauf der Einstellungen und Freigaben</h2>{history.map(({ event, name, username }) => <div key={event.id} className="border-b border-slate-100 py-3 text-sm"><p className="font-medium">{event.type === "created" ? "Kassenbuch angelegt" : event.type === "sharing" ? "Freigabe geändert" : event.type === "archive_settings" ? "Nextcloud-Archiv-Einstellungen geändert" : event.type === "opening_balance" ? "Anfangsbestand geändert" : "Einstellungen geändert"} · {name || username}</p><p className="text-xs text-slate-500">{formatDateTime(event.createdAt)}</p>{event.type === "sharing" && <p>{event.detail.kind === "group" ? "Gruppe" : "Person"}: {(event.detail.kind === "group" ? allGroups : people).find(u => u.id === event.detail.subjectId)?.name ?? String(event.detail.subjectId)} · {event.detail.after === "write" ? "Schreibend" : event.detail.after === "read" ? "Lesend" : "Freigabe entfernt"}</p>}</div>)}</section></AutoSettingsLayout></div>; }
