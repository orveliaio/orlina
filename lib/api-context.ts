// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

import type { ApiContext } from "@/lib/api-token";
import { processState } from "@/lib/process-state";
// Only server code can attach a context to this exact Request object. No header,
// cookie, or serializable property can impersonate an authorized MCP request.
// Eine Zuordnung je Prozess: Next.js legt Dateien aus lib/ im Build mehrfach ab; läse ein Handler aus einer
// anderen Kopie als die MCP-Route, fehlte ihm der Kontext.
const contexts = processState("api-context", () => new WeakMap<Request, ApiContext>());
export function authorizedApiRequest(
  ctx: ApiContext,
  url: string,
  init?: RequestInit,
) {
  const req = new Request(url, init);
  contexts.set(req, ctx);
  return req;
}
export function internalApiContext(req: Request) {
  return contexts.get(req);
}
