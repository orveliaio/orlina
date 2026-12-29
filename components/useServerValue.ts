// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
"use client";
import { useState, type SetStateAction } from "react";

/**
 * `useState` für ein Feld, das einen gespeicherten Wert bearbeitet: Solange hier nichts
 * geändert wurde, folgt es dem Serverstand. Mit einem gewöhnlichen `useState(gespeichert)`
 * blieb eine offene Einstellungsseite auf dem alten Stand, und das Speichern eines einzigen
 * Häkchens setzte zurück, was andere inzwischen geändert hatten.
 */
export function useServerValue<T>(server: T, keyOf: (value: T) => string = JSON.stringify) {
  const key = keyOf(server);
  const [state, setState] = useState({ value: server, base: key });
  if (state.base !== key) setState({ value: keyOf(state.value) === state.base ? server : state.value, base: key });
  const set = (next: SetStateAction<T>) =>
    setState((all) => ({ ...all, value: typeof next === "function" ? (next as (value: T) => T)(all.value) : next }));
  return [state.value, set] as const;
}

/** Vergleich für Auswahlen, bei denen die Reihenfolge nichts bedeutet. */
export const unordered = (values: Iterable<string | number>) => JSON.stringify([...values].map(String).sort());

/**
 * Neuer Stand einer Auswahl, wenn der Server inzwischen eine andere liefert: die gespeicherte
 * Auswahl samt dem, was hier dazugekommen, und ohne das, was hier entfernt wurde. Als ein einziger
 * Wert behandelt, verdrängte die eigene Auswahl jede fremde Änderung an derselben Liste.
 */
export function mergeSelection<T>(base: readonly T[], local: readonly T[], server: readonly T[], idOf: (item: T) => string | number): T[] {
  const ids = (items: readonly T[]) => new Set(items.map(idOf));
  const before = ids(base), here = ids(local), stored = ids(server);
  return [
    ...server.filter((item) => here.has(idOf(item)) || !before.has(idOf(item))),
    ...local.filter((item) => !before.has(idOf(item)) && !stored.has(idOf(item))),
  ];
}

const itself = (item: unknown) => item as string | number;

/** Wie `useServerValue` für Auswahlen ohne Reihenfolge; gleicht jeden Eintrag einzeln ab. */
export function useServerSelection<T>(server: T[], idOf: (item: T) => string | number = itself) {
  const key = unordered(server.map(idOf));
  const [state, setState] = useState({ value: server, base: server, key });
  if (state.key !== key) setState({ value: mergeSelection(state.base, state.value, server, idOf), base: server, key });
  const set = (next: SetStateAction<T[]>) =>
    setState((all) => ({ ...all, value: typeof next === "function" ? next(all.value) : next }));
  return [state.value, set] as const;
}
