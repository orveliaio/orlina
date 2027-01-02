// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

// Eingabeprüfungen des Inventars ohne DB-Zugriff, für interne und öffentliche
// Formulare gleichermaßen (auch im Browser verwendbar).

import { berlinDateTime } from "@/lib/dates";
export { isCalendarDate } from "@/lib/dates";

/** Existierender Zeitpunkt „YYYY-MM-DDTHH:MM". */
export function isCalendarDateTime(value: string): boolean {
  return berlinDateTime(value) !== null;
}

/** Höchstlängen der freien Angaben einer Ausleihe. */
export const LOAN_TEXT_LIMITS = { borrower: 200, purpose: 500 } as const;
