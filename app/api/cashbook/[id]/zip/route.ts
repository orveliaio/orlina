// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
import { entryWithDocuments } from "@/lib/cashbook/documents";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { requireUser } from "@/lib/auth";
import { requireCashbookEntry } from "@/lib/cashbook/access";
import { absPath, contentDisposition } from "@/lib/attachments";
import { ZIP_MAX_TOTAL_BYTES } from "@/lib/constants";
import { zip } from "@/lib/zip";
export async function GET(_request: Request, { params }: {
    params: Promise<{
        id: string;
    }>;
}) { try {
    const { entry:originalEntry } = await requireCashbookEntry(await requireUser(), Number((await params).id));
        const entry=await entryWithDocuments(originalEntry);
    const files: { name: string; data: Buffer }[] = [], names = new Set<string>();
    let total = 0;
    for (const file of entry.files) {
        const data = await readFile(absPath(file.path));
        // Alles wird im Speicher gepackt: Gesamtgröße begrenzen wie beim ZIP einer Karte.
        if ((total += data.length) > ZIP_MAX_TOTAL_BYTES)
            return new Response("Die Unterlagen sind zu groß für ein gemeinsames ZIP. Bitte einzeln herunterladen.", { status: 413 });
        if (createHash("sha256").update(data).digest("hex") !== file.sha256)
            throw new Error("Datei verändert.");
        // Belege und Protokolle haben sprechende IDs mit gleichem Anfang: Ohne Zähler überschriebe ein früherer Stand beim Entpacken den aktuellen.
        const base = `${file.obsolete ? "Früherer-Stand_" : ""}${file.sourceAttachmentId ? `source-${file.sourceAttachmentId}` : file.id.slice(0, 8).replace(/[-_]+$/, "")}_${file.filename.replace(/[\\/]/g, "_")}`;
        let name = base;
        for (let n = 2; names.has(name.toLowerCase()); n++) name = base.replace(/(\.[^.]*)?$/, `_${n}$1`);
        names.add(name.toLowerCase());
        files.push({ name, data });
    }
    const filename = `${(entry.bookingNumber ?? `Vorgang-${entry.id}`).replace(/[\\/\r\n]/g, "_")}.zip`;
    return new Response(new Uint8Array(zip(files)), { headers: { "Content-Type": "application/zip", "Content-Disposition": contentDisposition(filename), "Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff" } });
}
catch {
    return new Response("Download nicht verfügbar oder kein Zugriff.", { status: 403 });
} }
