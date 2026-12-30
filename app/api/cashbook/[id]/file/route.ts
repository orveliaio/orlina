// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
import { entryWithDocuments } from "@/lib/cashbook/documents";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { getCurrentUser } from "@/lib/auth";
import { requireCashbookEntry } from "@/lib/cashbook/access";
import { absPath, contentDisposition } from "@/lib/attachments";
export async function GET(request: Request, { params }: {
    params: Promise<{
        id: string;
    }>;
}) {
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
    let originalEntry;
    try {
        ({ entry: originalEntry } = await requireCashbookEntry(user, Number((await params).id)));
    } catch {
        return new Response("Sie haben nicht die nötigen Rechte.", { status: 403, headers: noStore });
    }
    const entry = await entryWithDocuments(originalEntry);
    const id = new URL(request.url).searchParams.get("file");
    const file = id ? entry.files.find(f => f.id === id) : [...entry.files].reverse().find(f => (f.kind === "form" || f.kind === "prepared" || f.kind === "signed") && !f.obsolete);
    if (!file) return new Response("Datei nicht verfügbar.", { status: 404, headers: noStore });
    let bytes: Buffer;
    try {
        bytes = await readFile(absPath(file.path));
    } catch {
        return new Response("Datei nicht verfügbar.", { status: 404, headers: noStore });
    }
    if (createHash("sha256").update(bytes).digest("hex") !== file.sha256)
        return new Response("Dateiprüfung fehlgeschlagen.", { status: 409, headers: noStore });
    return new Response(new Uint8Array(bytes), { headers: { "Content-Type": file.mime, "Content-Disposition": contentDisposition(file.filename, file.kind === "invoice_original" ? "attachment" : "inline"), "Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff" } });
}
