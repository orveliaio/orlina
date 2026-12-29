// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { waitForDelivery, withDeliverySlot } from "../lib/nextcloud-delivery";

test("höchstens drei Übertragungen laufen gleichzeitig, auch nach Fehlern kommt jede an die Reihe", async () => {
  let active = 0, peak = 0;
  const results = await Promise.allSettled(Array.from({ length: 12 }, (_, i) => withDeliverySlot(async () => {
    peak = Math.max(peak, ++active);
    await new Promise((resolve) => setTimeout(resolve, 3));
    active--;
    if (i % 4 === 0) throw new Error("synthetisch");
    return i;
  })));
  assert.equal(peak, 3);
  assert.equal(active, 0);
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 9);
  assert.equal(await withDeliverySlot(async () => "frei"), "frei");
});

test("eine Anfrage wartet höchstens zehn Sekunden auf eine hängende Nextcloud", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    let done = false;
    const waiting = waitForDelivery(new Promise(() => {})).then(() => { done = true; });
    mock.timers.tick(9_999); await Promise.resolve(); await Promise.resolve();
    assert.equal(done, false);
    mock.timers.tick(1); await waiting;
    assert.equal(done, true);
  } finally { mock.timers.reset(); }
  await waitForDelivery(Promise.resolve());
});
