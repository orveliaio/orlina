// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

/**
 * Gewählte Board-Ansicht für den ersten Seitenaufbau: Der Server liest sie, damit
 * nicht zuerst das Kanban-Board erscheint. Maßgeblich bleibt der localStorage.
 * Aufbau: `<Board>-<Nutzer><Kürzel>` durch Punkte getrennt, zuletzt geändertes
 * Board zuerst; Boards in der Kanban-Ansicht stehen nicht darin.
 */
export type BoardView = "kanban" | "list" | "table" | "calendar";
export const BOARD_VIEW_COOKIE = "orlina_board_views";
const CODES: Record<string, BoardView> = { l: "list", t: "table", c: "calendar" };
const MAX_ENTRIES = 40;

export function isBoardView(value: unknown): value is BoardView {
  return value === "kanban" || Object.values(CODES).some((view) => view === value);
}

const entries = (cookie: string | undefined) => (cookie ?? "").split(".").filter((entry) => /^\d+-\d+[ltc]$/.test(entry));

export function readBoardView(cookie: string | undefined, boardId: number, userId: number): BoardView {
  const entry = entries(cookie).find((value) => value.slice(0, -1) === `${boardId}-${userId}`);
  return entry ? CODES[entry.at(-1)!] : "kanban";
}

export function withBoardView(cookie: string | undefined, boardId: number, userId: number, view: BoardView): string {
  const key = `${boardId}-${userId}`;
  const code = Object.keys(CODES).find((letter) => CODES[letter] === view);
  const rest = entries(cookie).filter((value) => value.slice(0, -1) !== key);
  return [...(code ? [key + code] : []), ...rest].slice(0, MAX_ENTRIES).join(".");
}
