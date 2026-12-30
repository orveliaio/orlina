// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

import { clientIpHmac } from "@/lib/client-ip";
import { deriveKey } from "@/lib/crypto";
import { getLoanByToken } from "@/lib/inventory-loans";
import { inventoryLoanChangeSSE } from "@/lib/sse";

export { HEAD } from "@/lib/sse";
export const dynamic = "force-dynamic";
export const runtime = "nodejs";
const SSE_CLIENT_KEY = deriveKey("sse-public-client");

/** Live-Stream (SSE) der öffentlichen Anfrage-Statusseite — nur für dieses Token. */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ token: string }> },
) {
  const { token } = await params;
  const loan = await getLoanByToken(token);
  if (!loan) return new Response("Not found", { status: 404 });

  // Token einmalig beim Abonnieren auflösen; sowohl Inventar- als auch Tracking-Karten-Änderungen ausliefern.
  return inventoryLoanChangeSSE(
    request.signal,
    loan.id,
    loan.cardId,
    async () => !!(await getLoanByToken(token)),
    await clientIpHmac(SSE_CLIENT_KEY),
  );
}
