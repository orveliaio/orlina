// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

"use server";

import { redirect } from "next/navigation";
import { env } from "@/lib/env";
import { getSession } from "./session";
import { invalidateSsoSession } from "./sso";
import { buildEndSessionUrl, revokeToken } from "@/lib/oidc";

/** Lokale Session beenden und beim SSO abmelden (RP-initiated logout). */
export async function logoutAction(): Promise<void> {
  const session = await getSession();
  const idToken = session.idToken;
  const accessToken = session.accessToken;
  const refreshToken = session.refreshToken;
  const authExpiresAt = session.authExpiresAt;
  invalidateSsoSession(session);
  session.destroy();

  // Tokens am SSO widerrufen (RFC 7009) — best effort, blockiert Logout nicht.
  await revokeToken(refreshToken, "refresh_token");
  await revokeToken(accessToken, "access_token");
  invalidateSsoSession({ refreshToken, accessToken, authExpiresAt });

  const postLogout = `${env.APP_BASE_URL.replace(/\/+$/, "")}/`;

  redirect(await buildEndSessionUrl(idToken, postLogout));
}
