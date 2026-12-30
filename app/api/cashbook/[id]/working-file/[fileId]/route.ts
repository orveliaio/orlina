// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
// Download einer Bearbeitungshilfe (inoffizielle Arbeitsdatei) eines Kassenbuchvorgangs.
// Immer als Download mit der aus der Endung abgeleiteten MIME, nie inline.
import { readFile } from "node:fs/promises";
import { and, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { cashbookWorkingFiles } from "@/lib/db/schema";
import { getCurrentUser } from "@/lib/auth";
import { requireCashbookEntry } from "@/lib/cashbook/access";
import { absPath, contentDisposition } from "@/lib/attachments";

export async function GET(request: Request, { params }: { params: Promise<{ id: string; fileId: string }> }) {
  if (request.headers.get("authorization")) {
    return new Response("Sie haben nicht die nötigen Rechte.", { status: 403, headers: { "Cache-Control": "private, no-store" } });
  }
  let user;
  try {
    user = await getCurrentUser();
  } catch {
    user = null;
  }
  if (!user) return new Response("Unauthorized", { status: 401, headers: { "Cache-Control": "private, no-store" } });
  const noStore = { "Cache-Control": "private, no-store" };
  const { id, fileId } = await params;
  let entry;
  try {
    ({ entry } = await requireCashbookEntry(user, Number(id)));
  } catch {
    return new Response("Sie haben nicht die nötigen Rechte.", { status: 403, headers: noStore });
  }
  const numericFileId = Number(fileId);
  const [file] = Number.isSafeInteger(numericFileId) && numericFileId > 0 && numericFileId <= 2147483647
    ? await db.select().from(cashbookWorkingFiles).where(and(eq(cashbookWorkingFiles.id, numericFileId), eq(cashbookWorkingFiles.entryId, entry.id)))
    : [];
  if (!file?.path || !file.mime) return new Response("Datei nicht verfügbar.", { status: 404, headers: noStore });
  let bytes: Buffer;
  try {
    bytes = await readFile(absPath(file.path));
  } catch {
    return new Response("Datei nicht verfügbar.", { status: 404, headers: noStore });
  }
  return new Response(new Uint8Array(bytes), { headers: { "Content-Type": file.mime, "Content-Disposition": contentDisposition(file.filename, "attachment"), "Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff" } });
}
