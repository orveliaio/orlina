// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

import { db } from "@/lib/db";

/**
 * Voneinander unabhängige Abfragen gleichzeitig stellen, statt ihre Wartezeiten aufzuaddieren.
 * In einer Transaktion gibt es nur eine Verbindung; dort laufen sie weiter nacheinander.
 */
export async function gather<T extends readonly PromiseLike<unknown>[]>(
  reader: Pick<typeof db, "select">,
  queries: readonly [...{ [K in keyof T]: () => T[K] }],
): Promise<{ -readonly [K in keyof T]: Awaited<T[K]> }> {
  const results: unknown[] = [];
  if (reader === db) results.push(...await Promise.all(queries.map((query) => query())));
  else for (const query of queries) results.push(await query());
  return results as { -readonly [K in keyof T]: Awaited<T[K]> };
}
