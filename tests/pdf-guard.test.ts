// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
import { test } from "node:test";
import assert from "node:assert/strict";
import { deflateSync } from "node:zlib";
import { PDFDocument } from "pdf-lib";
import { assertPdfWithinLimits, PdfLimitError } from "../lib/pdf-guard";

/** PDF mit einem Objektstrom, der sich auf `megabytes` entpackt; auf Wunsch mit maskiertem Namen. */
function inflating(megabytes: number, type = "/ObjStm") {
  const data = deflateSync(Buffer.alloc(megabytes * 1024 * 1024, 32), { level: 9 });
  return Buffer.concat([Buffer.from(`%PDF-1.5\n1 0 obj\n<< /Type ${type} /N 1 /First 4 /Filter /FlateDecode /Length ${data.length} >>\nstream\n`), data, Buffer.from("\nendstream\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF")]);
}

test("inflating PDFs are rejected in the worker while the server stays responsive", async () => {
  for (const type of ["/ObjStm", "/O#62jStm"]) {
    const bytes = inflating(500, type);
    assert.ok(bytes.length < 1024 * 1024);
    let ticks = 0;
    const timer = setInterval(() => ticks++, 10);
    await assert.rejects(assertPdfWithinLimits(bytes), PdfLimitError);
    clearInterval(timer);
    assert.ok(ticks > 2, "event loop keeps running");
  }
});

test("ordinary, broken and parallel files pass the limit check", async () => {
  const doc = await PDFDocument.create();
  for (let i = 0; i < 50; i++) doc.addPage().drawText(`Seite ${i}`);
  const compressed = await doc.save(), plain = await doc.save({ useObjectStreams: false });
  await Promise.all([compressed, plain, compressed, compressed, Buffer.from("kein PDF"), Buffer.from("%PDF-1.5 /ObjStm kaputt")].map(assertPdfWithinLimits));
});

/** Klassisches, unkomprimiertes PDF aus fertigen Objekten; Objekt 1 ist der Katalog. */
function plainPdf(objects: string[]) {
  const offsets: number[] = [];
  let out = "%PDF-1.4\n";
  objects.forEach((object, index) => { offsets.push(out.length); out += `${index + 1} 0 obj\n${object}\nendobj\n`; });
  const xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")}`;
  return Buffer.from(`${out}${xref}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${out.length}\n%%EOF\n`, "latin1");
}
const page = (parent: number) => `<< /Type /Page /Parent ${parent} 0 R /MediaBox [0 0 200 200] >>`;

test("Seiten- und Feldlisten, die sich exponentiell verzweigen oder im Kreis verweisen, werden abgewiesen", { timeout: 60_000 }, async () => {
  const depth = 30, levels = Array.from({ length: depth }, (_, i) => i);
  const files = {
    pages: plainPdf(["<< /Type /Catalog /Pages 2 0 R >>", ...levels.map((i) => `<< /Type /Pages /Count 1 /Kids [${i + 3} 0 R ${i + 3} 0 R] >>`), page(depth + 1)]),
    fields: plainPdf(["<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [4 0 R] >> >>", "<< /Type /Pages /Count 1 /Kids [3 0 R] >>", page(2), ...levels.map((i) => `<< /T (a) /Kids [${i + 5} 0 R ${i + 5} 0 R] >>`), "<< /FT /Tx /T (b) >>"]),
    circle: plainPdf(["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Count 1 /Kids [2 0 R] >>"]),
    parents: plainPdf(["<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [4 0 R] >> >>", "<< /Type /Pages /Count 1 /Kids [3 0 R] >>", page(2), "<< /FT /Tx /T (b) /Parent 5 0 R >>", "<< /T (c) /Parent 4 0 R >>"]),
  };
  for (const [name, bytes] of Object.entries(files)) {
    assert.ok(bytes.length < 4096);
    const started = performance.now();
    await assert.rejects(assertPdfWithinLimits(bytes), PdfLimitError, name);
    assert.ok(performance.now() - started < 10_000, name);
  }
  // Ein gewöhnlich verschachtelter Seitenbaum bleibt zulässig.
  await assertPdfWithinLimits(plainPdf(["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Count 2 /Kids [3 0 R 4 0 R] >>", "<< /Type /Pages /Parent 2 0 R /Count 1 /Kids [5 0 R] >>", page(2), page(3)]));
});
