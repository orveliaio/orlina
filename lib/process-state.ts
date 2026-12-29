// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

/**
 * Zustand, der je Serverprozess genau einmal gelten muss: Zähler, Warteschlangen, Zwischenspeicher. Next.js legt
 * dieselbe Datei im Build mehrfach ab (Seiten, Server Actions, Startvorgang); eine gewöhnliche Modulvariable gäbe es
 * dann je Kopie, und eine Obergrenze gälte entsprechend mehrfach.
 */
export function processState<T extends object>(name: string, create: () => T): T {
  const holder = globalThis as unknown as { __orlinaProcessState?: Map<string, object> };
  const states = (holder.__orlinaProcessState ??= new Map());
  let state = states.get(name) as T | undefined;
  if (!state) states.set(name, (state = create()));
  return state;
}
