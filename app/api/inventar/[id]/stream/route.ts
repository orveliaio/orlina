// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

import { clientIpHmac } from "@/lib/client-ip";
import { deriveKey } from "@/lib/crypto";
import { getPublicInventoryBoardById } from "@/lib/inventory-public";
import { inventoryChangeSSE } from "@/lib/sse";

export { HEAD } from "@/lib/sse";
export const dynamic = "force-dynamic";
export const runtime = "nodejs";
const SSE_CLIENT_KEY = deriveKey("sse-public-client");

/** Live-Stream (SSE) der öffentlichen Inventar-Ansicht (nur freigegebene Boards). */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const boardId = Number(id);
  const board = await getPublicInventoryBoardById(boardId);
  if (!board) return new Response("Not found", { status: 404 });

  return inventoryChangeSSE(
    request.signal,
    (c) => c.boardId === boardId,
    async () => !!(await getPublicInventoryBoardById(boardId)),
    await clientIpHmac(SSE_CLIENT_KEY),
    "public",
  );
}
