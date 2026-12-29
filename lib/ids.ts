// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

/** Größter Wert der `integer`-Schlüssel; darüber antwortet PostgreSQL mit einem Fehler. */
export const MAX_DB_ID = 2_147_483_647;

/** ID aus Pfad, Query oder Formular; `null` für alles, was kein gültiger Schlüssel sein kann. */
export function parseDbId(value: unknown): number | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const id = typeof value === "string" && !/^\d{1,10}$/.test(value) ? NaN : Number(value);
  return Number.isSafeInteger(id) && id >= 1 && id <= MAX_DB_ID ? id : null;
}

/** Öffentliche Tokens sind ASCII ohne Steuerzeichen; ein NUL-Byte ließe die Abfrage scheitern. */
export function isTokenShape(value: unknown): value is string {
  return typeof value === "string" && /^[\w-]{8,200}$/.test(value);
}
