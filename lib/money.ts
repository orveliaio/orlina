// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

/**
 * Obergrenze für Beträge in Cent. Bleibt unter dem int4-Maximum
 * (2.147.483.647) der Betragsspalten → kein DB-Overflow/500.
 */
export const MAX_AMOUNT_CENTS = 2_000_000_000; // 20.000.000,00 €

/**
 * Euro-Eingabe → Cent (int) | null. Erkennt deutsche UND punkt-dezimale Eingabe:
 *   "1234", "1234,56", "1.234,56", "1234.56", "12.50" (→ 12,50), "12.5" (→ 12,50),
 *   "1.234" / "12.500" / "1.000.000" (→ Tausenderpunkte).
 * Regel für reine Punkt-Eingabe: EIN Punkt mit 1–2 Nachkommastellen = Dezimal;
 * sonst (3 Stellen oder mehrere Punkte) = Tausenderpunkte.
 */
export function parseEuroToCents(input: string): number | null {
  let s = input.trim();
  if (s.startsWith("€")) s = s.slice(1).trimStart();
  else if (s.endsWith("€")) s = s.slice(0, -1).trimEnd();

  // Erst die vollständige Schreibweise prüfen. Blindes Entfernen von Trennzeichen
  // würde z. B. „1€2“ oder „1,2.3“ als gültige Beträge verbuchen.
  if (/^\d{1,3}(?:\.\d{3})+(?:,\d{1,2})?$/.test(s)) {
    s = s.replace(/\./g, "");
  } else if (/^\d{1,3}(?:[ \u00a0\u202f]\d{3})+(?:[.,]\d{1,2})?$/.test(s)) {
    s = s.replace(/[ \u00a0\u202f]/g, "");
  }
  if (!/^\d+(?:[.,]\d{1,2})?$/.test(s)) return null;
  const cents = Math.round(Number(s.replace(",", ".")) * 100);
  // Unrealistisch große Eingaben abweisen (Overflow-/Präzisionsschutz).
  if (!Number.isSafeInteger(cents) || cents > MAX_AMOUNT_CENTS) return null;
  return cents;
}

// Ein gemeinsamer Formatierer: toLocaleString mit Optionen legt je Aufruf einen neuen an (rund 50-mal langsamer).
const AMOUNT = new Intl.NumberFormat("de-DE", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** Zahl → "1.234,56". */
export function formatAmount(value: number): string {
  return AMOUNT.format(value);
}

/** Cent → Anzeige "1.234,56 €". */
export function formatCents(cents: number | null | undefined): string {
  if (cents == null) return "";
  return `${formatAmount(cents / 100)} €`;
}

/** Cent → Eingabe-String "1234,56" (zum Editieren). */
export function centsToInput(cents: number | null | undefined): string {
  if (cents == null) return "";
  return (cents / 100).toFixed(2).replace(".", ",");
}
