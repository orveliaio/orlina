// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
import { test } from "node:test";
import assert from "node:assert/strict";
import { isCalendarDate, isCalendarDateTime } from "../lib/inventory-input";

test("loan timestamps respect the Berlin clock change even on a UTC host", () => {
  assert.equal(isCalendarDate("0000-01-01"), false);
  assert.equal(isCalendarDateTime("2027-03-28T01:59"), true);
  assert.equal(isCalendarDateTime("2027-03-28T02:30"), false);
  assert.equal(isCalendarDateTime("2027-03-28T03:00"), true);
  assert.equal(isCalendarDateTime("2027-10-31T02:30"), true);
});

test("nur existierende Kalendertage und Uhrzeiten gelten als Zeitangabe", () => {
  for (const value of ["2026-12-31", "2028-02-29"]) assert.equal(isCalendarDate(value), true, value);
  for (const value of ["", "2027-02-29", "2027-02-31", "2027-13-01", "2027-1-1", "2027-01-01T10:00", "31.12.2026"]) assert.equal(isCalendarDate(value), false, value);
  for (const value of ["2027-01-01T00:00", "2028-02-29T23:59"]) assert.equal(isCalendarDateTime(value), true, value);
  for (const value of ["", "2027-01-01", "2027-02-31T10:00", "2027-01-01T24:00", "2027-01-01T10:60", "2027-01-01T10:00:00", "2027-01-01 10:00"]) assert.equal(isCalendarDateTime(value), false, value);
});
