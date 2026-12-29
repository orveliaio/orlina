// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

// Zentrale Datums-/Zeit-Formatierung. Timestamps liegen in der DB als UTC
// (timestamptz); angezeigt wird immer in deutscher Schreibweise und der
// Zeitzone Europe/Berlin — unabhängig von der Server-Zeitzone des Containers.
const TIME_ZONE = "Europe/Berlin";
// Ein Formatter je Aufruf kostet rund 50 µs und blockierte Auswertungen über Tausende Zeilen spürbar.
const ISO_DAY = new Intl.DateTimeFormat("en-CA", { timeZone: TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit" });

/** Kalendertag eines Zeitpunkts als "YYYY-MM-DD" in Europe/Berlin. */
export function berlinDay(d: Date | string | number): string {
  return ISO_DAY.format(new Date(d));
}

/** Heutiges Datum als "YYYY-MM-DD" in Europe/Berlin (nicht UTC). */
export function todayInBerlin(): string {
  // en-CA formatiert als YYYY-MM-DD.
  return ISO_DAY.format(new Date());
}

/**
 * Jahr-Monat als "YYYY-MM" in Europe/Berlin (nicht UTC). Für Monats-Buckets,
 * damit die Zuordnung an Monatsgrenzen unabhängig von der Server-Zeitzone ist.
 */
export function berlinYearMonth(d: Date | string | number = new Date()): string {
  return ISO_DAY.format(new Date(d)).slice(0, 7);
}

export function formatDateTime(
  d: Date | string | number,
  dateStyle: "full" | "long" | "medium" | "short" = "long",
): string {
  return new Date(d).toLocaleString("de-DE", {
    dateStyle,
    timeStyle: "short",
    timeZone: TIME_ZONE,
  });
}
