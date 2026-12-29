// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

/**
 * Unerwarteten Fehler ins Serverprotokoll schreiben: nur Art und Code, denn die Texte von Datenbank-
 * und Dateifehlern enthalten Query-Parameter (also Antragsdaten) oder Speicherpfade.
 */
export function logUnexpected(label: string, error: unknown): void {
  const codes: string[] = [];
  for (let cause = error; cause instanceof Error && codes.length < 4; cause = cause.cause) {
    const code = (cause as { code?: unknown }).code;
    codes.push(typeof code === "string" ? `${cause.name} ${code}` : cause.name);
  }
  console.error(`[${label}] Unerwarteter Fehler:`, codes.join(" < ") || typeof error);
}

/**
 * Fehlermeldung für Export-/Reportrouten und Server Actions. Fachliche Hinweise (eigene `Error`s ohne
 * Ursache) gehen an den Browser; Datenbank-, Datei- und Laufzeitfehler nicht, weil
 * deren Texte Query-Text samt Parametern oder Speicherpfade enthalten können.
 */
export function reportErrorMessage(error: unknown, fallback: string, label: string): string {
  const technical = !(error instanceof Error) || "cause" in error || "code" in error || /Failed query|ENOENT|EACCES/.test(error.message);
  if (technical) {
    logUnexpected(label, error);
    return fallback;
  }
  return error.message;
}
