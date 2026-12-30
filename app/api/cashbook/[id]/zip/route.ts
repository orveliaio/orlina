// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
import { entryWithDocuments } from "@/lib/cashbook/documents";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { getCurrentUser } from "@/lib/auth";
import { requireCashbookEntry } from "@/lib/cashbook/access";
import { absPath, contentDisposition } from "@/lib/attachments";
import { archiveConflictName, sanitizeFileSegment } from "@/lib/attachment-organization";
import { ZIP_MAX_TOTAL_BYTES } from "@/lib/constants";
import { zip } from "@/lib/zip";
export async function GET(request: Request, { params }: {
    params: Promise<{
        id: string;
    }>;
}) {
    if (request.headers.get("authorization")) {
        return new Response("Download nicht verfügbar oder kein Zugriff.", { status: 403, headers: { "Cache-Control": "private, no-store" } });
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
        return new Response("Download nicht verfügbar oder kein Zugriff.", { status: 403, headers: noStore });
    }
    const entry = await entryWithDocuments(originalEntry);
    const files: { name: string; data: Buffer }[] = [], names = new Set<string>();
    let total = 0;
    for (const file of entry.files) {
        let data: Buffer;
        try {
            data = await readFile(absPath(file.path));
        } catch {
            return new Response("Mindestens eine Datei des Vorgangs ist nicht verfügbar.", { status: 404, headers: noStore });
        }
        // Alles wird im Speicher gepackt: Gesamtgröße begrenzen wie beim ZIP einer Karte.
        if ((total += data.length) > ZIP_MAX_TOTAL_BYTES)
            return new Response("Die Unterlagen sind zu groß für ein gemeinsames ZIP. Bitte einzeln herunterladen.", { status: 413, headers: noStore });
        if (createHash("sha256").update(data).digest("hex") !== file.sha256)
            return new Response("Dateiprüfung fehlgeschlagen.", { status: 409, headers: noStore });
        // Belege und Protokolle haben sprechende IDs mit gleichem Anfang: Ohne Zähler überschriebe ein früherer Stand beim Entpacken den aktuellen.
        // Zugleich auf portable Zeichen + <= 255 UTF-8-Bytes normalisieren (wie Karten-ZIP).
        const prefix = `${file.obsolete ? "Früherer-Stand_" : ""}${file.sourceAttachmentId ? `source-${file.sourceAttachmentId}` : file.id.slice(0, 8).replace(/[-_]+$/, "")}_`;
        const base = sanitizeFileSegment(`${prefix}${file.filename}`);
        let name = base;
        for (let n = 1; names.has(name.toLocaleLowerCase("en-US")); n++) name = archiveConflictName(base, n);
        names.add(name.toLocaleLowerCase("en-US"));
        files.push({ name, data });
    }
    const filename = sanitizeFileSegment(`${entry.bookingNumber ?? `Vorgang-${entry.id}`}.zip`);
    return new Response(new Uint8Array(zip(files)), { headers: { "Content-Type": "application/zip", "Content-Disposition": contentDisposition(filename), "Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff" } });
}
