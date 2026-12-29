// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
process.env.TZ = "Europe/Berlin";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { pool } from "../lib/db";
import { sweepCutoff } from "../lib/done-archive";

after(() => pool.end());

test("der Aufräumzeitpunkt bleibt auch am Tag der Zeitumstellung bei der eingestellten Uhrzeit", () => {
  const berlin = (value: string) => new Date(value);
  assert.equal(sweepCutoff("18:00", berlin("2026-12-29T18:00:00+01:00"))!.toISOString(), "2026-12-29T17:00:00.000Z");
  assert.equal(sweepCutoff("18:00", berlin("2026-12-29T17:59:00+01:00"))!.toISOString(), "2026-12-28T17:00:00.000Z");
  // 25.10.2026 hat 25 Stunden, 29.03.2026 nur 23.
  assert.equal(sweepCutoff("18:00", berlin("2026-10-25T12:00:00+01:00"))!.toISOString(), "2026-10-24T16:00:00.000Z");
  assert.equal(sweepCutoff("18:00", berlin("2026-03-29T12:00:00+02:00"))!.toISOString(), "2026-03-28T17:00:00.000Z");
  assert.equal(sweepCutoff("24:00", new Date()), null);
});
