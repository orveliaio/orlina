// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

/** Zwei getrennte Kopien einer Datei, wie Next.js sie für Server Actions und Startvorgang bündelt. */
function copies<T>(file: string): [T, T] {
  const load = createRequire(import.meta.url), path = load.resolve(file);
  const first = load(path) as T;
  delete load.cache[path];
  return [first, load(path) as T];
}

test("Rate-Limits gelten für alle Modulkopien gemeinsam", () => {
  const [a, b] = copies<typeof import("../lib/rate-limit")>("../lib/rate-limit.ts");
  assert.notEqual(a.rateLimit, b.rateLimit);
  assert.equal(a.rateLimit("process-state-test:x", 2, 60_000), true);
  assert.equal(b.rateLimit("process-state-test:x", 2, 60_000), true);
  assert.equal(a.rateLimit("process-state-test:x", 2, 60_000), false);
  assert.equal(b.rateLimit("process-state-test:x", 2, 60_000), false);
});

test("Nextcloud-Übertragungen teilen sich drei Plätze über alle Modulkopien", async () => {
  const [a, b] = copies<typeof import("../lib/nextcloud-delivery")>("../lib/nextcloud-delivery.ts");
  let running = 0, peak = 0;
  const work = async () => { peak = Math.max(peak, ++running); await new Promise((resolve) => setTimeout(resolve, 10)); running--; };
  await Promise.all(Array.from({ length: 12 }, (_, index) => (index % 2 ? a : b).withDeliverySlot(work)));
  assert.equal(peak, 3);
});
