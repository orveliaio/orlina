// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
// Eigenes Modul ohne XML-Leser: Es landet auch im Browser.
import type { InvoiceSummary } from "./summary";

/** Vergleichsschlüssel für „dieselbe Rechnung wurde schon hochgeladen“: Rechnungssteller + Rechnungsnummer. */
export function invoiceKey(summary: InvoiceSummary): string | null {
  const normalized = (value: string) => value.normalize("NFKC").toLocaleLowerCase("de-DE").replace(/[^\p{L}\p{N}]+/gu, "");
  const seller = normalized(summary.sellerTaxId || summary.seller), number = normalized(summary.number);
  return seller && number ? `${seller}|${number}`.slice(0, 300) : null;
}
