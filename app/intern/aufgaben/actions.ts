// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

"use server";

import { sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { userTaskPrefs } from "@/lib/db/schema";
import { requireUser } from "@/lib/auth";
import { normalizeHomePref, type HomePref } from "@/lib/home-dashboard";

export type TaskBoardPref = {
  enabled?: boolean;
  excludedStatusIds?: number[];
  fields?: string[];
};
export type TaskPrefs = {
  boards?: Record<string, TaskBoardPref>;
  /** Vom Nutzer per Drag&Drop bestimmte Board-Reihenfolge (für „nach Board"). */
  boardOrder?: number[];
  home?: HomePref;
};

const MAX_PREFS_JSON_BYTES = 64 * 1024;

function normalizeBoards(
  input: unknown,
): Record<string, TaskBoardPref> {
  if (!input || typeof input !== "object" || Array.isArray(input)) return {};
  const out: Record<string, TaskBoardPref> = {};
  let count = 0;
  for (const [k, v] of Object.entries(input)) {
    if (count >= 500) break;
    if (!/^\d{1,10}$/.test(k) || !v || typeof v !== "object" || Array.isArray(v)) continue;
    const entry = v as TaskBoardPref;
    out[k] = {
      enabled: entry.enabled !== false,
      excludedStatusIds: Array.isArray(entry.excludedStatusIds)
        ? entry.excludedStatusIds.filter((n) => Number.isSafeInteger(n) && n >= 1 && n <= 2_147_483_647).slice(0, 200)
        : [],
      fields: Array.isArray(entry.fields)
        ? entry.fields.filter((f): f is string => typeof f === "string" && f.length > 0 && f.length <= 64).slice(0, 50)
        : [],
    };
    count++;
  }
  return out;
}

/**
 * Speichert (teilweise) die Aufgaben-/Startseiten-Einstellungen. Nur die
 * übergebenen Top-Level-Schlüssel werden gesetzt — der Rest bleibt erhalten
 * (atomarer JSONB-Merge via `||`), damit Aufgaben- und Startseiten-Settings
 * sich nicht gegenseitig überschreiben.
 */
export async function saveTaskPrefsAction(partial: TaskPrefs): Promise<void> {
  const user = await requireUser();
  if (!partial || typeof partial !== "object" || Array.isArray(partial)) return;
  const patch: TaskPrefs = {};
  if (partial.boards !== undefined) patch.boards = normalizeBoards(partial.boards);
  if (partial.boardOrder !== undefined) {
    patch.boardOrder = Array.isArray(partial.boardOrder)
      ? partial.boardOrder.filter((n) => Number.isSafeInteger(n) && n >= 1 && n <= 2_147_483_647).slice(0, 500)
      : [];
  }
  if (partial.home !== undefined) {
    patch.home = normalizeHomePref(partial.home);
  }
  const json = JSON.stringify(patch);
  if (Buffer.byteLength(json, "utf8") > MAX_PREFS_JSON_BYTES) return;

  await db
    .insert(userTaskPrefs)
    .values({ userId: user.id, config: patch })
    .onConflictDoUpdate({
      target: userTaskPrefs.userId,
      set: {
        config: sql`coalesce(${userTaskPrefs.config}, '{}'::jsonb) || ${json}::jsonb`,
      },
    });
}
