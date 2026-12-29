// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

import { activeRows } from "@/lib/trash-visibility";
import { asc } from "drizzle-orm";
import { db } from "@/lib/db";
import { byText } from "@/lib/db/sort";
import { accounts } from "@/lib/db/schema";

export type AccountOption = { id: number; name: string };

/** Alle Konto-Optionen in Anzeigereihenfolge. Geht an Client-Komponenten, deshalb nur Kennung und Name. */
export async function getAccounts(): Promise<AccountOption[]> {
  return (await getAccountDetails()).map(({ id, name }) => ({ id, name }));
}

/** Konten samt IBAN und Finanzübersicht: nur für die Verwaltung und serverseitige Prüfungen. */
export async function getAccountDetails(): Promise<(AccountOption & { iban: string | null; financeBoardId: number | null })[]> {
  return db
    .select({ id: accounts.id, name: accounts.name, iban: accounts.iban, financeBoardId: accounts.financeBoardId })
    .from(accounts).where(activeRows.accounts)
    .orderBy(asc(accounts.position), asc(byText(accounts.name)));
}
