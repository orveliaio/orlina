// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

import { commentsApi } from "@/lib/api-card-extras";
import { withBodyCors } from "@/lib/cors";
export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const PATCH = withBodyCors(async function PATCH(
  req: Request,
  { params }: { params: Promise<{ id: string; commentId: string }> },
) {
  const p = await params;
  return commentsApi(req, p.id, p.commentId);
});
export const DELETE = withBodyCors(async function DELETE(
  req: Request,
  { params }: { params: Promise<{ id: string; commentId: string }> },
) {
  const p = await params;
  return commentsApi(req, p.id, p.commentId);
});
