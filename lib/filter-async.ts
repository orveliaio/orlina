// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

/** Behält die Einträge, die `check` erlaubt (Reihenfolge bleibt); die Prüfungen laufen gleichzeitig statt nacheinander. */
export async function filterAsync<T>(rows: readonly T[], check: (row: T) => Promise<boolean>): Promise<T[]> {
  const allowed = await Promise.all(rows.map(check));
  return rows.filter((_, index) => allowed[index]);
}
