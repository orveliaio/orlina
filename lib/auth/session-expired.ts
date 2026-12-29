// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

/** Kennung, die Next.js als `error.digest` auch im Produktivbetrieb an den Browser weitergibt. */
export const SESSION_EXPIRED = "ORLINA_SESSION_EXPIRED";

/**
 * Server Action ohne gültige Anmeldung. Eine Weiterleitung verließe die Seite sofort und verwürfe alles, was dort
 * gerade eingegeben ist; `callAction` macht hieraus eine Meldung (`components/callAction.ts`).
 */
export class SessionExpiredError extends Error {
  readonly digest = SESSION_EXPIRED;
  constructor() { super("Anmeldung abgelaufen"); this.name = "SessionExpiredError"; }
}

export const isSessionExpired = (error: unknown) => (error as { digest?: unknown } | null)?.digest === SESSION_EXPIRED;
