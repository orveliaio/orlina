// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

import { activeRows } from "@/lib/trash-visibility";
import { and as trashAnd } from "drizzle-orm";
import { and, eq, isNotNull, isNull, lte } from "drizzle-orm";
import { db } from "@/lib/db";
import { boards, cards } from "@/lib/db/schema";
import { berlinDay } from "@/lib/dates";
import { counted } from "@/lib/plural";
import { berlinInputDate } from "@/lib/meetings/validation";

/** Wandelt einen Berliner Kalendertag + HH:MM unabhängig von TZ des Containers in UTC um. */
function berlinWallTime(isoDay: string, hh: string, mm: string): Date {
  const target = `${isoDay}T${hh}:${mm}`;
  const wall = Date.parse(`${target}:00Z`);
  let result = wall;
  for (let i = 0; i < 3; i++) {
    const represented = Date.parse(`${berlinInputDate(new Date(result))}:00Z`);
    result += wall - represented;
  }
  // Sommerzeitumstellung (z. B. 02:30): existiert nicht, die Schleife endet davor — hinter die Lücke verschieben.
  if (berlinInputDate(new Date(result)) < target) result += 60 * 60_000;
  return new Date(result);
}

/**
 * Berechnet den letzten Zeitpunkt „HH:MM" am oder vor `now` in Europe/Berlin.
 * Karten, die seit vor diesem Zeitpunkt in der Done-Spalte liegen, werden
 * archiviert — so lebt jede erledigte Karte bis zum nächsten „Tageswechsel".
 */
export function sweepCutoff(sweepTime: string, now: Date): Date | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(sweepTime.trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) return null;
  const hh = String(h).padStart(2, "0");
  const mm = String(min).padStart(2, "0");
  const todayIso = berlinDay(now);
  const todayT = berlinWallTime(todayIso, hh, mm);
  if (now.getTime() >= todayT.getTime()) return todayT;
  const prevIso = new Date(Date.parse(`${todayIso}T12:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
  return berlinWallTime(prevIso, hh, mm);
}

/** Setzt/entfernt done_since beim Spaltenwechsel. */
export function doneSinceForStatus(
  doneStatusId: number | null,
  newStatusId: number,
  current: Date | null,
): Date | null {
  if (doneStatusId != null && newStatusId === doneStatusId) {
    return current ?? new Date();
  }
  return null;
}

/**
 * Archiviert (blendet aus) alle fälligen Karten in den Done-Spalten aller
 * Boards. Idempotent — bereits archivierte Karten werden übersprungen. Das
 * UPDATE löst den cards-NOTIFY-Trigger aus → Boards aktualisieren sich live.
 */
export async function sweepDoneColumns(now: Date = new Date()): Promise<number> {
  const list = await db
    .select({
      id: boards.id,
      doneStatusId: boards.doneStatusId,
      doneSweepTime: boards.doneSweepTime,
    })
    .from(boards)
    .where(trashAnd(activeRows.boards, and(eq(boards.isApplicationBoard, false), isNull(boards.inventoryBoardId), isNotNull(boards.doneStatusId), isNotNull(boards.doneSweepTime))));

  let archived = 0;
  for (const b of list) {
    const cutoff = sweepCutoff(b.doneSweepTime!, now);
    if (!cutoff) continue;
    const res = await db
      .update(cards)
      .set({ archivedAt: now })
      .where(
        and(
          activeRows.cards,
          eq(cards.boardId, b.id),
          eq(cards.statusId, b.doneStatusId!),
          isNull(cards.archivedAt),
          isNull(cards.lockedAt),
          isNotNull(cards.doneSince),
          lte(cards.doneSince, cutoff),
        ),
      )
      .returning({ id: cards.id });
    archived += res.length;
  }
  if (archived > 0) {
    console.log(`[done-archive] ${counted(archived, "erledigte Karte", "erledigte Karten")} archiviert.`);
  }
  return archived;
}

// --- Scheduler (eine Instanz je Prozess) -----------------------------------
const g = globalThis as unknown as { __doneSchedulerStarted?: boolean };
let sweepRunning = false;

/** Startet den Minuten-Scheduler (idempotent). */
export function startDoneArchiveScheduler(): void {
  if (g.__doneSchedulerStarted) return;
  g.__doneSchedulerStarted = true;
  const tick = () => {
    if (sweepRunning) return;
    sweepRunning = true;
    sweepDoneColumns()
      .catch((e) => console.error("[done-archive] Sweep fehlgeschlagen:", e instanceof Error ? e.name : "Error"))
      .finally(() => { sweepRunning = false; });
  };
  // Beim Start einmal laufen, danach jede Minute.
  tick();
  setInterval(tick, 60 * 1000).unref();
}
