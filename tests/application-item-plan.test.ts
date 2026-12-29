// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

// Haushaltstitel je Antragsposition: Zuordnung, Übernahme in neue Fassungen und
// Normalisierung der Einplanung (reine Funktionen, keine Datenbank).
import { test } from "node:test";
import assert from "node:assert/strict";
import { carryOverAllocations, inheritDavonPositions, matchCarriedItems, normalizeItemAllocations, plannedItemAmount, type PlanItem } from "../lib/application-portal/item-plan";
import { BudgetPlanError, parseBudgetPlan } from "../lib/card-budget-plan";
import { decisionFingerprint } from "../lib/application-portal/versions";

const item = (id: number, annex: "A" | "B", label: string, productName: string | null, requestedCents: number, approvedCents: number | null = null): PlanItem => ({ id, annex, label, productName, requestedCents, approvedCents });

test("planned item amount is the approved amount, else the requested amount", () => {
  assert.equal(plannedItemAmount(item(1, "B", "Snacks", null, 4000)), 4000);
  assert.equal(plannedItemAmount(item(1, "B", "Snacks", null, 4000, 3000)), 3000);
  assert.equal(plannedItemAmount(item(1, "B", "Snacks", null, 4000, 0)), 0);
});

test("items match across versions by annex, label and product name, pairing duplicates in order", () => {
  const oldItems = [item(1, "B", "Snacks", null, 4000), item(2, "A", "Grill", "Metro", 15000), item(3, "B", "Becher", null, 500), item(4, "B", "Becher", null, 600)];
  const newItems = [item(11, "A", "Grill", "Metro", 18000), item(12, "B", "Becher", null, 700), item(13, "B", "Snacks ", null, 4000), item(14, "A", "Grill", "Obi", 15000)];
  const matches = matchCarriedItems(oldItems, newItems);
  assert.equal(matches.get(2), 11);
  assert.equal(matches.get(3), 12);
  assert.equal(matches.has(4), false, "second duplicate has no counterpart");
  assert.equal(matches.get(1), 13, "surrounding whitespace is ignored");
});

test("carry-over moves account and title to matching new items, drops unmatched rows and keeps flat rows", () => {
  const oldItems = [item(1, "B", "Snacks", null, 4000, 3500), item(2, "A", "Grill", "Metro", 15000, 15000)];
  const newItems = [item(11, "A", "Grill", "Metro", 18000), item(12, "B", "Getränke", null, 2000)];
  const next = carryOverAllocations([
    { amount: 3500, budgetTitle: "1200", accountId: 1, itemId: 1 },
    { amount: 15000, budgetTitle: "1300", accountId: 2, itemId: 2 },
    { amount: 999, budgetTitle: "9000", accountId: 1 },
  ], oldItems, newItems);
  assert.deepEqual(next, [
    { amount: 18000, budgetTitle: "1300", accountId: 2, itemId: 11 },
    { amount: 999, budgetTitle: "9000", accountId: 1 },
  ]);
});

test("normalisation forces item amounts, orders by position and validates item references", () => {
  const items = [item(1, "B", "Snacks", null, 4000, 3000), item(2, "A", "Grill", null, 15000)];
  const rows = normalizeItemAllocations(parseBudgetPlan([
    { amount: "1", budgetTitle: "1300", accountId: 2, itemId: 2 },
    { amount: "1", budgetTitle: "1200", accountId: 1, itemId: 1 },
    { amount: "5", budgetTitle: "9000", accountId: 1 },
  ]), items, [], true);
  assert.deepEqual(rows, [
    { amount: 3000, budgetTitle: "1200", accountId: 1, itemId: 1 },
    { amount: 15000, budgetTitle: "1300", accountId: 2, itemId: 2 },
    { amount: 500, budgetTitle: "9000", accountId: 1 },
  ]);
  assert.throws(() => normalizeItemAllocations([{ amount: 1, budgetTitle: "1", accountId: 1, itemId: 99 }], items, [], true), BudgetPlanError);
  assert.throws(() => normalizeItemAllocations([{ amount: 1, budgetTitle: "1", accountId: 1, itemId: 1 }, { amount: 1, budgetTitle: "2", accountId: 1, itemId: 1 }], items, [], true), BudgetPlanError);
  assert.throws(() => normalizeItemAllocations([{ amount: 1, budgetTitle: "1", accountId: 1, itemId: 1 }], [], [], true), BudgetPlanError, "manual cards have no item references");
});

test("API writes without item references inherit them from the stored plan", () => {
  const items = [item(1, "B", "Snacks", null, 4000), item(2, "A", "Grill", null, 15000)];
  const before = [{ amount: 4000, budgetTitle: "1200", accountId: 1, itemId: 1 }, { amount: 15000, budgetTitle: "1300", accountId: 2, itemId: 2 }];
  // Gleicher Inhalt in anderer Reihenfolge: Zuordnung über den Inhalt.
  const same = normalizeItemAllocations([{ amount: 15000, budgetTitle: "1300", accountId: 2 }, { amount: 4000, budgetTitle: "1200", accountId: 1 }], items, before, false);
  assert.deepEqual(same.map((row) => row.itemId), [1, 2]);
  // Geänderter Titel bei gleicher Zeilenzahl: Zuordnung über die Stelle.
  const changed = normalizeItemAllocations([{ amount: 4000, budgetTitle: "1250", accountId: 1 }, { amount: 15000, budgetTitle: "1300", accountId: 2 }], items, before, false);
  assert.deepEqual(changed.map((row) => [row.itemId, row.budgetTitle]), [[1, "1250"], [2, "1300"]]);
  // Die Weboberfläche sendet Bezüge ausdrücklich: keine Vererbung.
  const explicit = normalizeItemAllocations([{ amount: 4000, budgetTitle: "1200", accountId: 1 }], items, before, true);
  assert.equal(explicit[0].itemId, undefined);
});

test("API writes keep the davon position of every row whose account and title stay the same", () => {
  const row = (amount: number, budgetTitle: string, accountId = 1) => ({ amount, budgetTitle, accountId });
  const before = [{ ...row(4000, "1200"), davonId: 7 }, { ...row(5000, "1200"), davonId: 8 }, { ...row(9000, "1300", 2), davonId: 9 }, row(100, "1400")];
  const davon = (rows: ReturnType<typeof row>[]) => inheritDavonPositions(rows, before).map((entry) => entry.davonId ?? null);
  assert.deepEqual(davon([row(4100, "1200"), row(5000, "1200"), row(9000, "1300", 2), row(100, "1400")]), [7, 8, 9, null], "changed amount");
  assert.deepEqual(davon([row(9000, "1300", 2), row(5000, "1200"), row(4000, "1200"), row(100, "1400")]), [9, 8, 7, null], "reordered");
  assert.deepEqual(davon([row(4000, "1200"), row(5000, "1200"), row(9500, "1300", 2), row(100, "1400"), row(1, "1500")]), [7, 8, 9, null, null], "added row");
  assert.deepEqual(davon([row(5000, "1200"), row(100, "1400")]), [8, null], "removed rows");
  assert.deepEqual(davon([row(4000, "1250"), row(5000, "1200"), row(9000, "1300", 3), row(100, "1400")]), [null, 8, null, null], "other title or account");
  assert.deepEqual(davon([row(1, "1200")]), [null], "ambiguous rows are not guessed");
  assert.deepEqual(before.map((entry) => "davonId" in entry ? entry.davonId : null), [7, 8, 9, null], "the stored plan is not modified");
});

test("decision fingerprint covers planned titles but stays unchanged without titles", () => {
  const base = { decision: "approved", versionId: 7, items: [{ id: 1, approvedCents: 100 }], applicantNote: null };
  const plain = decisionFingerprint(base);
  assert.equal(decisionFingerprint({ ...base, titles: new Map() }), plain);
  const titled = decisionFingerprint({ ...base, titles: new Map([[1, "1200"]]) });
  assert.notEqual(titled, plain);
  assert.notEqual(decisionFingerprint({ ...base, titles: new Map([[1, "1300"]]) }), titled);
});
