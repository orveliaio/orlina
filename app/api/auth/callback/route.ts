// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

import { createHash } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";
import { getSession, saveSession } from "@/lib/auth/session";
import { exchangeCode, verifyIdToken } from "@/lib/oidc";
import { provisionUser } from "@/lib/auth/provision";
import { env } from "@/lib/env";
import { refreshIdentity, SESSION_TTL_SECONDS } from "@/lib/auth/session-identity";
import { checkSsoSession } from "@/lib/auth/sso";
import { loginPath } from "@/lib/auth/next-path";
import { allowRequest } from "@/lib/rate-limit";
import { processState } from "@/lib/process-state";

export const dynamic = "force-dynamic";

const OIDC_STATE_TTL_MS = 10 * 60_000;
const MAX_USED_STATES = 5_000;
const usedOidcStates = processState("oidc-used-states", () => new Map<string, number>());

function consumeOidcState(state: string): boolean {
  const now = Date.now();
  const digest = createHash("sha256").update(state).digest("hex");
  const existing = usedOidcStates.get(digest);
  if (existing != null && existing > now) return false;
  if (usedOidcStates.size >= MAX_USED_STATES) {
    for (const [k, until] of usedOidcStates) if (until <= now) usedOidcStates.delete(k);
    if (usedOidcStates.size >= MAX_USED_STATES) usedOidcStates.delete(usedOidcStates.keys().next().value!);
  }
  usedOidcStates.set(digest, now + OIDC_STATE_TTL_MS);
  return true;
}

export async function GET(req: NextRequest) {
  const sp = req.nextUrl.searchParams;
  // Kanonischer Origin aus APP_BASE_URL (nicht aus fälschbaren Headern).
  const base = env.APP_BASE_URL.replace(/\/+$/, "");
  if (!(await allowRequest("oidc-callback", 60, 60_000))) {
    const target = new URL("/login", base);
    target.searchParams.set("error", "rate_limit");
    return NextResponse.redirect(target);
  }
  const session = await getSession();
  const oauth = session.oauth;

  const state = sp.get("state");
  const expired = !!oauth?.startedAt && Date.now() - oauth.startedAt > OIDC_STATE_TTL_MS;

  let oversized = false;
  const fail = async (error: string) => {
    // Eine in einem anderen Tab begonnene, noch laufende Anmeldung bleibt gültig.
    if (expired || state === oauth?.state) {
      session.oauth = undefined;
      // Waren die neuen Zugangsdaten zu groß für das Cookie, scheiterte auch dieses Speichern.
      if (oversized) for (const key of ["userId", "sessionVersion", "idToken", "refreshToken", "accessToken", "ssoSubject", "refreshTokenHash", "authExpiresAt"] as const) delete session[key];
      await saveSession(session);
    }
    const target = new URL(loginPath(oauth?.next), base);
    target.searchParams.set("error", error);
    return NextResponse.redirect(target);
  };

  if (sp.get("error")) return fail(sp.get("error")!);

  const code = sp.get("code");
  if (!oauth || expired || !code || !state || state !== oauth.state || !consumeOidcState(state)) {
    return fail("state");
  }

  try {
    const loginStartedAt = Date.now();
    const tokens = await exchangeCode(oauth.redirectUri, code, oauth.verifier);
    const claims = await verifyIdToken(tokens.id_token, oauth.nonce);
    const result = await provisionUser(claims);
    if (!result.ok) return fail(result.error);

    // Offline access is optional. A regular refresh token is also usable, but
    // remains subject to the provider's session lifetime and live revocation.
    // Without one, never let the local session outlive the access token.
    const refreshToken = tokens.refresh_token || undefined;
    if (!refreshToken && (!tokens.access_token || typeof tokens.expires_in !== "number" || !Number.isFinite(tokens.expires_in) || tokens.expires_in <= 0)) return fail("sso_check");
    const identity = refreshToken ? refreshIdentity(claims.sub, refreshToken) : undefined;
    const authExpiresAt = loginStartedAt + Math.min(SESSION_TTL_SECONDS, refreshToken ? SESSION_TTL_SECONDS : tokens.expires_in!) * 1000;
    const credentials = {
      refreshToken,
      accessToken: refreshToken ? undefined : tokens.access_token,
      ssoSubject: identity?.ssoSubject,
      refreshTokenHash: identity?.refreshTokenHash,
      authExpiresAt,
    };
    if (await checkSsoSession({userId:result.userId,...credentials},claims.sub) !== "valid") return fail("sso_check");

    session.userId = result.userId;
    session.sessionVersion = result.sessionVersion;
    session.idToken = tokens.id_token;
    // Explicitly replace both token modes and bindings, including stale values
    // from a previous login in this browser.
    Object.assign(session, credentials);
    session.oauth = undefined;
    oversized = true;
    await saveSession(session);

    const next = oauth.next || "/intern";
    return NextResponse.redirect(`${base}${next}`);
  } catch (e) {
    console.error("[oidc callback]", e);
    return fail("callback");
  }
}
