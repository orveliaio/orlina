// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

// Optionale eigene Domain für das öffentliche Beschlussregister (RESOLUTIONS_BASE_URL,
// z. B. https://beschlussregister.example.org). Ohne Wert bleibt alles unter einer Origin
// (/beschlussregister neben dem Antragsportal). Mit Wert:
//  - Links zum Register zeigen auf dessen Domain, Links zum Portal auf PUBLIC_BASE_URL,
//  - middleware.ts leitet „/" der Register-Domain auf /beschlussregister, Portalpfade
//    dort auf die Portal-Domain und /beschlussregister der Portal-Domain auf die
//    Register-Domain um (sichtbare, nachvollziehbare URLs; Status-Links bleiben korrekt).
// Liest process.env direkt, damit die Middleware ohne die volle Env-Prüfung auskommt.

export const RESOLUTIONS_PATH = "/beschlussregister";

/** Öffentliche Pfade des Antragsportals (Status-, Entwurfs- und Formularseiten). */
const PORTAL_PREFIXES = ["/antrag", "/status", "/feedback", "/inventar", "/antragssiegel"];

function origin(value: string | undefined): URL | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:" ? url : null;
  } catch {
    return null;
  }
}

export function resolutionsOrigin(): string | null {
  return origin(process.env.RESOLUTIONS_BASE_URL)?.origin ?? null;
}

function portalOrigin(): string | null {
  return origin(process.env.PUBLIC_BASE_URL || process.env.APP_BASE_URL)?.origin ?? null;
}

/** Link auf das öffentliche Beschlussregister (absolut, sobald eine eigene Domain gesetzt ist). */
export function resolutionsHref(path = ""): string {
  return `${resolutionsOrigin() ?? ""}${RESOLUTIONS_PATH}${path}`;
}

/** Link auf das Antragsportal; absolut, wenn das Register auf einer eigenen Domain läuft. */
export function portalHref(path = "/"): string {
  const own = resolutionsOrigin();
  const portal = portalOrigin();
  return own && portal && portal !== own ? `${portal}${path}` : path;
}

function isPortalPath(pathname: string): boolean {
  return pathname === "/" || PORTAL_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`));
}

/**
 * Entscheidung der Middleware für öffentliche Seiten. `host` ist der vom (einzigen,
 * vertrauenswürdigen) Proxy übergebene Host ohne Schema.
 */
export function planResolutionHostRedirect(host: string | null, pathname: string, search: string): string | null {
  const own = origin(process.env.RESOLUTIONS_BASE_URL);
  const portal = origin(process.env.PUBLIC_BASE_URL || process.env.APP_BASE_URL);
  if (!own || !host) return null;
  const requestHost = host.split(",")[0].trim().toLowerCase();
  if (requestHost === own.host.toLowerCase()) {
    if (pathname === "/") return `${own.origin}${RESOLUTIONS_PATH}`;
    if (portal && portal.host.toLowerCase() !== requestHost && isPortalPath(pathname)) return `${portal.origin}${pathname}${search}`;
    return null;
  }
  if (portal && requestHost === portal.host.toLowerCase() && (pathname === RESOLUTIONS_PATH || pathname.startsWith(`${RESOLUTIONS_PATH}/`))) {
    return `${own.origin}${pathname}${search}`;
  }
  return null;
}

/**
 * Anmeldung auf der Portal- oder Register-Domain begonnen: Der Rückweg vom SSO führt immer zur App-Domain
 * (APP_BASE_URL), das Cookie mit dem Zwischenstand läge aber auf dem aufgerufenen Host, und jede so begonnene
 * Anmeldung scheiterte mit „abgelaufen“. Liefert die App-Origin, auf der die Anmeldung neu zu beginnen ist.
 * Nur für die bekannten eigenen Hosts, damit ein falsch durchgereichter Host-Header keine Schleife auslöst.
 */
export function loginOriginRedirect(host: string | null): string | null {
  const app = origin(process.env.APP_BASE_URL);
  if (!app || !host) return null;
  const requestHost = host.split(",")[0].trim().toLowerCase();
  if (requestHost === app.host.toLowerCase()) return null;
  const known = [origin(process.env.PUBLIC_BASE_URL), origin(process.env.RESOLUTIONS_BASE_URL)].some((own) => own?.host.toLowerCase() === requestHost);
  return known ? app.origin : null;
}
