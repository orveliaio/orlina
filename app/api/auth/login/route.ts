// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

import { NextResponse, type NextRequest } from "next/server";
import { getSession, saveSession } from "@/lib/auth/session";
import { SESSION_CREDENTIAL_KEYS } from "@/lib/auth/session-identity";
import { resolveSessionUser } from "@/lib/auth";
import { loginOriginRedirect } from "@/lib/resolutions/hosts";
import { buildAuthorizeUrl, pkceChallenge, randomToken } from "@/lib/oidc";
import { env } from "@/lib/env";
import { allowRequest } from "@/lib/rate-limit";
import { safeNextPath } from "@/lib/auth/next-path";

export const dynamic = "force-dynamic";

/**
 * Kanonischer App-Origin aus APP_BASE_URL — maßgeblich für die OIDC redirect_uri
 * (muss exakt der beim SSO registrierten URL entsprechen). Bewusst NICHT aus
 * fälschbaren Host/X-Forwarded-Host-Headern abgeleitet (SEC: Redirect-Poisoning).
 */
function appOrigin(): string {
  return env.APP_BASE_URL.replace(/\/+$/, "");
}

export async function GET(req: NextRequest) {
  // Login-Endpoint ratenbegrenzen (unauth. Session-Churn / Redirect-Amplification).
  if (!(await allowRequest("oidc-login", 30, 60_000))) {
    return new NextResponse("Zu viele Anfragen.", { status: 429 });
  }
  const next = safeNextPath(req.nextUrl.searchParams.get("next")) ?? "/intern";

  // Auf der Portal- oder Register-Domain aufgerufen: dort läge das Cookie mit dem Zwischenstand, der Rückweg vom
  // SSO führt aber zur App-Domain. Location direkt setzen (NextResponse.redirect schreibt „localhost“-Ziele um).
  const appHost = loginOriginRedirect(req.headers.get("x-forwarded-host") ?? req.headers.get("host"));
  if (appHost) {
    const query = next === "/intern" ? "" : `?next=${encodeURIComponent(next)}`;
    return new NextResponse(null, { status: 307, headers: { Location: `${appHost}/api/auth/login${query}` } });
  }

  const redirectUri = `${appOrigin()}/api/auth/callback`;
  const state = randomToken();
  const nonce = randomToken();
  const verifier = randomToken(32);
  const codeChallenge = pkceChallenge(verifier);

  const session = await getSession();
  const oauth = { state, nonce, verifier, redirectUri, next, startedAt: Date.now() };
  session.oauth = oauth;
  try {
    await saveSession(session);
  } catch {
    // Das Cookie fasst 4096 Byte: Zugangsdaten einer früheren Anmeldung und ein langes Rücksprungziel passen
    // zusammen nicht hinein. Gilt die frühere Anmeldung nicht mehr, entfallen ihre Zugangsdaten, sonst das Ziel.
    if (session.userId != null && !(await resolveSessionUser(session).catch(() => null))) for (const key of SESSION_CREDENTIAL_KEYS) delete session[key];
    else oauth.next = "/intern";
    try {
      await saveSession(session);
    } catch {
      oauth.next = "/intern";
      try { await saveSession(session); } catch { return NextResponse.redirect(`${appOrigin()}/login?error=callback`); }
    }
  }

  return NextResponse.redirect(
    await buildAuthorizeUrl({ redirectUri, state, nonce, codeChallenge }),
  );
}
