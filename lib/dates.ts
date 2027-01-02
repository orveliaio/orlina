// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

// Zentrale Datums-/Zeit-Formatierung. Timestamps liegen in der DB als UTC
// (timestamptz); angezeigt wird immer in deutscher Schreibweise und der
// Zeitzone Europe/Berlin — unabhängig von der Server-Zeitzone des Containers.
const TIME_ZONE = "Europe/Berlin";
// Ein Formatter je Aufruf kostet rund 50 µs und blockierte Auswertungen über Tausende Zeilen spürbar.
const ISO_DAY = new Intl.DateTimeFormat("en-CA", { timeZone: TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit" });
const LOCAL_MINUTE = new Intl.DateTimeFormat("sv-SE", {
  timeZone: TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});

/** Reale Kalendertage im vierstelligen Format. PostgreSQL kennt kein Jahr 0000. */
export function isCalendarDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith("0000")) return false;
  const date = new Date(value + "T00:00:00Z");
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export function berlinInputDate(date: Date | null): string {
  return date ? LOCAL_MINUTE.format(date).replace(" ", "T").padStart(16, "0") : "";
}

/** Eine lokale Uhrzeit während des Sprungs zur Sommerzeit hat keinen Zeitpunkt. */
export function berlinDateTime(value: string): Date | null {
  if (!/^.{10}T([01]\d|2[0-3]):[0-5]\d$/.test(value) || !isCalendarDate(value.slice(0, 10))) return null;
  const wall = Date.parse(`${value}:00Z`);
  let result = wall;
  for (let i = 0; i < 3; i++) {
    const represented = berlinInputDate(new Date(result));
    if (represented === value) return new Date(result);
    result += wall - Date.parse(`${represented}:00Z`);
  }
  return null;
}

/** Kalendertag eines Zeitpunkts als "YYYY-MM-DD" in Europe/Berlin. */
export function berlinDay(d: Date | string | number): string {
  return ISO_DAY.format(new Date(d)).padStart(10, "0");
}

/** Heutiges Datum als "YYYY-MM-DD" in Europe/Berlin (nicht UTC). */
export function todayInBerlin(): string {
  return berlinDay(Date.now());
}

/**
 * Jahr-Monat als "YYYY-MM" in Europe/Berlin (nicht UTC). Für Monats-Buckets,
 * damit die Zuordnung an Monatsgrenzen unabhängig von der Server-Zeitzone ist.
 */
export function berlinYearMonth(d: Date | string | number = new Date()): string {
  return berlinDay(d).slice(0, 7);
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
