// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
import { processState } from "@/lib/process-state";

/**
 * Gleichzeitige Übertragungen begrenzen: Jede hält für ihre Sperre eine
 * Datenbankverbindung. Ohne Grenze legten genügend Übertragungen an eine hängende
 * Nextcloud alle übrigen Anfragen lahm.
 */
const MAX_PARALLEL_DELIVERIES = 3;
const slots = processState("nextcloud-delivery", () => ({ active: 0, waiting: [] as (() => void)[] }));
export async function withDeliverySlot<T>(work: () => Promise<T>): Promise<T> {
  if (slots.active >= MAX_PARALLEL_DELIVERIES) await new Promise<void>((resolve) => slots.waiting.push(resolve));
  else slots.active++;
  try {
    return await work();
  } finally {
    // Der frei werdende Platz geht unmittelbar an den nächsten Wartenden.
    const next = slots.waiting.shift();
    if (next) next();
    else slots.active--;
  }
}

/** So lange wartet eine Anfrage höchstens auf eine Übertragung; danach läuft sie im Hintergrund weiter. */
const DELIVERY_WAIT_MS = 10_000;
export async function waitForDelivery(delivery: Promise<void>): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([delivery, new Promise<void>((resolve) => { timer = setTimeout(resolve, DELIVERY_WAIT_MS); })]);
  clearTimeout(timer);
}
