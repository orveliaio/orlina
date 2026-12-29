// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
import { test } from "node:test";
import assert from "node:assert/strict";
import { retryWhileLeaving } from "../lib/page-leave";

test("beim Verlassen abgebrochene Anfragen werden wiederholt statt gemeldet", async () => {
  const attempts: number[] = [];
  let waits = 0;
  const result = await retryWhileLeaving(async (attempt) => { attempts.push(attempt); if (attempt < 2) throw new TypeError("Load failed"); return "ok"; }, () => true, async () => { waits++; });
  assert.deepEqual([result, attempts, waits], ["ok", [0, 1, 2], 2]);
});

test("ein gewöhnlicher Netzfehler wird sofort gemeldet, auch nach Ablauf des Wechsels", async () => {
  let calls = 0;
  const fail = async () => { calls++; throw new TypeError("Load failed"); };
  await assert.rejects(retryWhileLeaving(fail, () => false, async () => assert.fail("wartet nicht")), /Load failed/);
  assert.equal(calls, 1);
  let left = 2;
  await assert.rejects(retryWhileLeaving(fail, () => left-- > 0, async () => {}), /Load failed/);
  assert.equal(calls, 4);
});
