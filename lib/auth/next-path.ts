// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

/** Request-Header, in dem die Middleware den aufgerufenen Pfad an Server-Komponenten weitergibt. */
export const PATH_HEADER = "x-orlina-path";

/**
 * Ziel nach der Anmeldung: ausschließlich Pfade dieser App. „//host“ und „/\host“ wären
 * protokollrelative URLs (Open Redirect), Steuerzeichen entfernt der Browser stillschweigend,
 * und /login oder /api/auth führten im Kreis.
 */
export function safeNextPath(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > 2000) return null;
  if (!/^\/(?![/\\])/.test(raw) || /[\u0000-\u001f\u007f\\]/.test(raw)) return null;
  // Die Weiterleitung braucht eine Adresse ohne Umlaute; das Auflösen von „/./“ kann dabei neue „//“ ergeben.
  let path: string;
  try { const url = new URL(raw, "http://intern.invalid"); path = `${url.pathname}${url.search}${url.hash}`; } catch { return null; }
  if (path.length > 2000 || path.startsWith("//") || /^\/(?:login|api\/auth)(?:[/?#]|$)/.test(path)) return null;
  return path;
}

/** Anmeldeseite, die nach der Anmeldung zum aufgerufenen Pfad zurückführt. */
export function loginPath(target: unknown): string {
  const next = safeNextPath(target);
  return next && next !== "/intern" ? `/login?next=${encodeURIComponent(next)}` : "/login";
}
