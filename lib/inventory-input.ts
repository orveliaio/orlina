// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

// Eingabeprüfungen des Inventars ohne DB-Zugriff, für interne und öffentliche
// Formulare gleichermaßen (auch im Browser verwendbar).

/** Existierender Kalendertag „YYYY-MM-DD" (kein 31.02.). */
export function isCalendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T12:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

/** Existierender Zeitpunkt „YYYY-MM-DDTHH:MM". */
export function isCalendarDateTime(value: string): boolean {
  return /^.{10}T([01]\d|2[0-3]):[0-5]\d$/.test(value) && isCalendarDate(value.slice(0, 10));
}

/** Höchstlängen der freien Angaben einer Ausleihe. */
export const LOAN_TEXT_LIMITS = { borrower: 200, purpose: 500 } as const;
