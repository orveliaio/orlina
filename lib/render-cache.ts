// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

import { cache } from "react";

/**
 * Lädt eine Liste je Seitenaufbau nur einmal, auch wenn Seitenrahmen und Seite sie beide
 * brauchen. `cache` von React gilt ausschließlich für einen einzelnen Seitenaufbau: Server
 * Actions, Route Handler und der nächste Aufruf fragen immer neu ab, Rechte bleiben also live.
 * Jeder Aufrufer erhält eine eigene Liste und darf sie sortieren oder ergänzen.
 */
export function oncePerRender<Key, Row>(load: (key: Key) => Promise<Row[]>): (key: Key) => Promise<Row[]> {
  const cached = cache(load);
  return async (key) => [...(await cached(key))];
}
