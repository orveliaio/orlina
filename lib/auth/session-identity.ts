// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
import { createHash } from "node:crypto";
export const SESSION_TTL_SECONDS = 14 * 24 * 60 * 60;
/** Alles, was eine Anmeldung ausmacht. Der Zwischenstand eines begonnenen Logins (`oauth`) gehört nicht dazu. */
export const SESSION_CREDENTIAL_KEYS = ["userId", "sessionVersion", "idToken", "refreshToken", "accessToken", "ssoSubject", "refreshTokenHash", "authExpiresAt"] as const;
/** Binds the refresh token returned by the verified OIDC code exchange to its subject. */
export function refreshIdentity(subject: string, refreshToken: string) {
  return { ssoSubject: subject, refreshTokenHash: createHash("sha256").update(refreshToken).digest("hex") };
}
