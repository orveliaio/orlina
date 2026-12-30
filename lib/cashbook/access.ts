// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
import { isSystemOwned, systemUserId } from "@/lib/system-user";
import { activeRows } from "@/lib/trash-visibility";
import { and as trashAnd } from "drizzle-orm";
import { and, eq, inArray, or } from "drizzle-orm";
import { db } from "@/lib/db";
import { oncePerRender } from "@/lib/render-cache";
import { cashbooks, cashbookAccess, cashbookEntries, userGroups, users, type User } from "@/lib/db/schema";
import { getUserGroupIds } from "@/lib/authz";
import { archivedAccountYears, isAccountYearArchived, isArchiveReader } from "@/lib/archive-access";
export type Cashbook = typeof cashbooks.$inferSelect;
export async function cashbookPermission(user: User, book: Cashbook): Promise<"manage" | "write" | "read" | "office" | null> {
    if (!user.isActive || book.deletedAt)
        return null;
    // Archivierte Haushaltsjahre: nur lesend über die Archiv-Freigabe; gesperrt = nur lesend.
    if (await isAccountYearArchived(book.accountId, book.year))
        return await isArchiveReader(user) ? "read" : null;
    return closedLevel(book, await grantedCashbookPermission(user, book));
}
type CashbookGrant = Pick<typeof cashbookAccess.$inferSelect, "cashbookId" | "accessLevel">;
async function grantedCashbookPermission(user: User, book: Cashbook): Promise<"manage" | "write" | "read" | "office" | null> {
    const systemOwned = await isSystemOwned(book);
    return cashbookLevel(user, book, systemOwned, ownsCashbook(user, book, systemOwned) ? [] : await cashbookGrants(user, book.id));
}
/** System-owned cashbooks (fiscal years) are managed by admins; the system owner itself reads its sources. */
const ownsCashbook = (user: User, book: Cashbook, systemOwned: boolean) => book.ownerId === user.id || user.role === "admin" && systemOwned;
/** Direkte und Gruppenfreigaben der Person, für ein Kassenbuch oder alle. */
async function cashbookGrants(user: User, bookId?: number): Promise<CashbookGrant[]> {
    const groupIds = await getUserGroupIds(user.id);
    return db.select({ cashbookId: cashbookAccess.cashbookId, accessLevel: cashbookAccess.accessLevel }).from(cashbookAccess).where(trashAnd(activeRows.cashbookAccess, bookId == null ? undefined : eq(cashbookAccess.cashbookId, bookId), or(eq(cashbookAccess.userId, user.id), groupIds.length ? inArray(cashbookAccess.groupId, groupIds) : undefined)));
}
function cashbookLevel(user: User, book: Cashbook, systemOwned: boolean, grants: CashbookGrant[]): "manage" | "write" | "read" | "office" | null {
    if (ownsCashbook(user, book, systemOwned))
        return "manage";
    if (grants.some(g => g.accessLevel === "write"))
        return "write";
    if (grants.length)
        return "read";
    if (book.config.officeId === user.id)
        return "office";
    return null;
}
/** Gesperrte Kassenbücher sind nur noch lesbar; für die Bürokraft gibt es dort nichts mehr zu tun. */
const closedLevel = (book: Cashbook, level: ReturnType<typeof cashbookLevel>) => !book.closedAt ? level : level && level !== "office" ? "read" : null;
export async function requireCashbook(user: User, id: number, level: "read" | "write" | "manage" = "read") {
    if (!Number.isSafeInteger(id) || id < 1 || id > 2147483647)
        throw new Error("Kassenbuch nicht verfügbar.");
    const [book] = await db.select().from(cashbooks).where(trashAnd(activeRows.cashbooks, eq(cashbooks.id, id)));
    if (!book)
        throw new Error("Kassenbuch nicht verfügbar.");
    const permission = await cashbookPermission(user, book);
    // Ohne jedes Recht dieselbe Meldung wie bei einem Buch, das es nicht gibt.
    if (!permission)
        throw new Error("Kassenbuch nicht verfügbar.");
    if (level !== "read" && book.closedAt || level === "manage" && permission !== "manage" || level === "write" && !["manage", "write"].includes(permission))
        throw new Error("Sie haben nicht die nötigen Rechte für dieses Kassenbuch.");
    return { book, permission };
}
/** Zugängliche Kassenbücher ohne archivierte Haushaltsjahre; Rechte wie cashbookPermission, aber mit wenigen Abfragen für alle Bücher. */
export const accessibleCashbooks = oncePerRender(async (user: User) => {
    if (!user.isActive)
        return [];
    const [books, isArchived, grants, systemId] = await Promise.all([db.select().from(cashbooks).where(activeRows.cashbooks), archivedAccountYears(), cashbookGrants(user), systemUserId()]);
    return books.flatMap(book => {
        const permission = isArchived(book) ? null : closedLevel(book, cashbookLevel(user, book, book.ownerId === systemId, grants.filter(g => g.cashbookId === book.id)));
        return permission ? [{ ...book, permission }] : [];
    });
});
export async function cashbookWriters(book: Cashbook) {
    const grants = await db.select().from(cashbookAccess).where(trashAnd(activeRows.cashbookAccess, and(eq(cashbookAccess.cashbookId, book.id), eq(cashbookAccess.accessLevel, "write"))));
    const groupIds = grants.flatMap(g => g.groupId ? [g.groupId] : []);
    const memberships = groupIds.length ? await db.select({ userId: userGroups.userId }).from(userGroups).where(trashAnd(activeRows.userGroups, inArray(userGroups.groupId, groupIds))) : [];
    const ids = [book.ownerId, ...grants.flatMap(g => g.userId ? [g.userId] : []), ...memberships.map(m => m.userId)];
    // System-owned cashbooks: admins manage them in place of an owner.
    const admins = await isSystemOwned(book) ? (await db.select({ id: users.id }).from(users).where(and(eq(users.role, "admin"), eq(users.isActive, true)))).map(u => u.id) : [];
    return db.select().from(users).where(and(eq(users.isActive, true), eq(users.isSystem, false), inArray(users.id, [...ids, ...admins])));
}
export async function requireCashbookEntry(user: User, id: number) { const [entry] = Number.isSafeInteger(id) && id > 0 && id <= 2147483647 ? await db.select().from(cashbookEntries).where(trashAnd(activeRows.cashbookEntries, eq(cashbookEntries.id, id))) : []; if (!entry)
    throw new Error("Vorgang nicht verfügbar."); const access = await requireCashbook(user, entry.cashbookId); if (access.permission === "office" && entry.kind === "income")
    throw new Error("Einnahmen sind für die Bürokraft nicht zugänglich."); if (access.permission === "office" && entry.state !== "posted")
    throw new Error("Sie haben nicht die nötigen Rechte für diesen Vorgang."); return { ...access, entry }; }
