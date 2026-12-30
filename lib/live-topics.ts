// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

/**
 * Grobe Bereiche der Live-Aktualisierung. Welche Tabelle zu welchem Bereich gehört,
 * steht in der Datenbankfunktion `notify_app_change` (Migration 0151). Alles nicht
 * Zugeordnete, z. B. Freigaben, Gruppen und Namen, meldet „all“ und betrifft jede Seite.
 */
export const LIVE_TOPICS = ["cards", "files", "cashbooks", "finance", "inventory", "meetings", "resolutions", "roadmaps", "mail"] as const;
export type LiveTopic = (typeof LIVE_TOPICS)[number];
export type LiveChange = LiveTopic | "all";

const known = new Set<string>(LIVE_TOPICS);

/** Unbekannte oder leere Angaben gelten als „all“: lieber einmal zu viel laden. */
export function parseLiveChange(data: unknown): LiveChange[] {
  const parts = typeof data === "string" ? data.split(",").map((part) => part.trim()) : [];
  return parts.length && parts.every((part) => known.has(part)) ? [...new Set(parts as LiveTopic[])] : ["all"];
}

// Der erste Treffer gilt. Wer hier eine Seite einträgt oder ihr neue Daten gibt, führt
// alle Bereiche auf, die sie liest; ohne Eintrag lädt eine Seite bei jeder Änderung neu.
const PAGES: [RegExp, readonly LiveTopic[]][] = [
  [/^\/intern\/?$/, ["cards", "meetings", "resolutions", "roadmaps"]],
  [/^\/intern\/aufgaben$/, ["cards", "roadmaps"]],
  [/^\/intern\/boards$/, []],
  [/^\/intern\/board\/\d+(\/|$)/, ["cards", "files", "cashbooks", "inventory", "meetings"]],
  [/^\/intern\/card\/\d+$/, ["cards", "files", "cashbooks", "finance", "inventory", "meetings"]],
  [/^\/intern\/kassenbuch\/\d+$/, ["cashbooks", "finance", "meetings"]],
  [/^\/intern\/kassenbuch(\/|$)/, ["cards", "files", "cashbooks", "finance", "meetings"]],
  [/^\/intern\/sitzungen(\/bereich\/.*)?$/, ["meetings"]],
  [/^\/intern\/sitzungen\//, ["cards", "meetings"]],
  [/^\/intern\/inventar(\/|$)/, ["cards", "files", "inventory"]],
  [/^\/intern\/beschlussregister(\/|$)/, ["meetings", "resolutions"]],
  [/^\/intern\/vorhaben(\/|$)/, ["roadmaps"]],
  [/^\/intern\/(konto|datei-pruefen)(\/|$)/, []],
  [/^\/finanzen(\/|$)/, ["cards", "cashbooks", "finance", "meetings"]],
  [/^\/vorlagen(\/|$)/, []],
];

/** Zeigt die Seite Daten aus einem der geänderten Bereiche? */
export function pageShows(pathname: string, changes: Iterable<LiveChange>): boolean {
  const topics = PAGES.find(([path]) => path.test(pathname))?.[1];
  for (const change of changes) if (!topics || change === "all" || topics.includes(change)) return true;
  return false;
}
