// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

// Bewusst ohne zod: Dieses Modul landet auch im Browser. Die Prüfschemas stehen in lib/card-budget.ts.
import type { BudgetPosition } from "@/lib/card-budget";
import { MAX_AMOUNT_CENTS } from "@/lib/money";

/** Obergrenze je Karte (Web, REST, MCP); vorher war die Anzahl unbegrenzt. */
export const MAX_BUDGET_POSITIONS = 100;
/** Explicit editor payload: database rows also carry read-only cardId/position. */
export function editableBudgetPosition(row: BudgetPosition): BudgetPosition {
  return {
    id: row.id, budgetTitle: row.budgetTitle, description: row.description,
    accountId: row.accountId, requestedAmount: row.requestedAmount,
    approvedAmount: row.approvedAmount, actualAmount: row.actualAmount,
  };
}
export const BUDGET_FIELDS = { budgetTitle: "budget_title", accountId: "account", requestedAmount: "requested_amount", approvedAmount: "approved_amount", actualAmount: "actual_amount" } as const;
export const AMOUNT_KEYS = ["requestedAmount", "approvedAmount", "actualAmount"] as const;

export function budgetTotals(rows: Pick<BudgetPosition, typeof AMOUNT_KEYS[number]>[]) {
  const totals = { requestedAmount: null, approvedAmount: null, actualAmount: null } as Record<typeof AMOUNT_KEYS[number], number | null>;
  for (const key of AMOUNT_KEYS) {
    for (const row of rows) if (row[key] != null) {
      const value = row[key];
      if (!Number.isSafeInteger(value) || value < 0 || value > MAX_AMOUNT_CENTS) throw new Error("Ungültiger Positionsbetrag.");
      totals[key] = (totals[key] ?? 0) + value;
      if (totals[key]! > MAX_AMOUNT_CENTS) throw new Error("Die Gesamtsumme darf 20.000.000,00 € nicht überschreiten.");
    }
  }
  return totals;
}
export function budgetTitles(rows: { budgetTitle: string | null }[]): string | null {
  return [...new Set(rows.map((r) => r.budgetTitle?.trim()).filter(Boolean))].join(", ") || null;
}
export function canReturnToSingle(rows: BudgetPosition[]) { return rows.length === 1 && !rows[0].description; }
