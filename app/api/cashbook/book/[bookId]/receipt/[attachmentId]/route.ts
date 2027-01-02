// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
import { readFile } from "node:fs/promises";
import { and, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { attachments, boards, cards } from "@/lib/db/schema";
import { activeRows } from "@/lib/trash-visibility";
import { getCurrentUser } from "@/lib/auth";
import { requireCashbook } from "@/lib/cashbook/access";
import { cashbookCardAllowed } from "@/lib/cashbook/eligibility";
import { getVisibleFieldKeys } from "@/lib/board-fields";
import { isCardAttachmentVisible } from "@/lib/card-attachment-visibility";
import { absPath, contentDisposition } from "@/lib/attachments";
import { parseDbId } from "@/lib/ids";

const headers = { "Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff" };
const notFound = () => new Response("Datei nicht verfügbar.", { status: 404, headers });

/**
 * Vorschau einer noch nicht ins Kassenbuch kopierten Quittung im Buchungseditor. Es gelten dieselben Regeln wie
 * beim Kopieren (`snapshotCashbookSources`): Schreibrecht am Kassenbuch, ein für dieses Kassenbuch buchbarer Antrag
 * und eine nach den Feldeinstellungen des Boards sichtbare PDF-Quittung. Die eigenen Boardrechte der Person zählen
 * bei Kassenbüchern mit Konto bewusst nicht; die Karten-Route verlangte sie und ließ die Vorschau dort scheitern.
 */
export async function GET(request: Request, { params }: { params: Promise<{ bookId: string; attachmentId: string }> }) {
  if (request.headers.get("authorization")) return new Response("Sie haben nicht die nötigen Rechte.", { status: 403, headers });
  const user = await getCurrentUser().catch(() => null);
  if (!user) return new Response("Unauthorized", { status: 401, headers });
  const { bookId: rawBook, attachmentId: rawAttachment } = await params;
  const bookId = parseDbId(rawBook), attachmentId = parseDbId(rawAttachment);
  if (bookId == null || attachmentId == null) return notFound();
  const access = await requireCashbook(user, bookId, "write").catch(() => null);
  if (!access) return notFound();
  const [file] = await db.select().from(attachments).where(and(activeRows.attachments, eq(attachments.id, attachmentId))).limit(1);
  if (!file || file.kind !== "other" || file.uploadPurpose !== "receipt" || file.mime !== "application/pdf") return notFound();
  const [card] = await db.select().from(cards).where(and(activeRows.cards, eq(cards.id, file.cardId))).limit(1);
  const [board] = card ? await db.select().from(boards).where(and(activeRows.boards, eq(boards.id, card.boardId))).limit(1) : [];
  if (!card || !board || !(await cashbookCardAllowed(user, access.book, card, board))) return notFound();
  if (!isCardAttachmentVisible(file, await getVisibleFieldKeys(board.id))) return notFound();
  let bytes: Buffer;
  try { bytes = await readFile(absPath(file.path)); } catch { return notFound(); }
  return new Response(new Uint8Array(bytes), { headers: { ...headers, "Content-Type": "application/pdf", "Content-Disposition": contentDisposition(file.filename, "inline"), "Content-Length": String(bytes.length) } });
}
