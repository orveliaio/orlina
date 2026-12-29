// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

/**
 * Vorhaben, die eine Person zuletzt als Zeitstrahl angesehen hat, für den ersten Seitenaufbau:
 * Ohne ihn erschien beim Laden kurz die Liste. Maßgeblich bleibt der localStorage.
 * Aufbau: `<Vorhaben>-<Nutzer>` durch Punkte getrennt, zuletzt geändertes zuerst.
 */
export const ROADMAP_VIEW_COOKIE = "orlina_roadmap_views";
const MAX_ENTRIES = 40;
const entries = (cookie: string | undefined) => (cookie ?? "").split(".").filter((entry) => /^\d+-\d+$/.test(entry));

export const showsTimeline = (cookie: string | undefined, roadmapId: number, userId: number) => entries(cookie).includes(`${roadmapId}-${userId}`);

export function withTimeline(cookie: string | undefined, roadmapId: number, userId: number, timeline: boolean): string {
  const key = `${roadmapId}-${userId}`;
  return [...(timeline ? [key] : []), ...entries(cookie).filter((entry) => entry !== key)].slice(0, MAX_ENTRIES).join(".");
}
