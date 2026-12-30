// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
// Unit-Regressionstests für Befunde aus Security-, Technik- und UI-Audit (Runde 14, 2026-12-30).
import { test } from "node:test";
import assert from "node:assert/strict";
import { gzipSync } from "node:zlib";
import { PDFDocument, PDFName, PDFString } from "pdf-lib";
import { locatePdfWidgets } from "../lib/pdf-widget-compat";
import { readPdfFields } from "../lib/pdf-edit";
import { archiveConflictName, sanitizeFileSegment } from "../lib/attachment-organization";
import { displayFileName } from "../lib/attachments";
import { detectRasterImageFormat } from "../lib/raster-magic";
import { processAndSaveSignature } from "../lib/signature";
import { processAndSaveAvatar } from "../lib/avatar";

test("R14-SEC-01: locatePdfWidgets und readPdfFields bleiben bei geteilten Riesen-PDFStrings schnell und speichersicher", async () => {
  const doc = await PDFDocument.create();
  const page = doc.addPage([400, 400]);
  const form = doc.getForm();
  // Ein einzelner 120-KB-String als indirektes Objekt, referenziert von 250 Textfeldern (/V).
  const hugeValueRef = doc.context.register(PDFString.of("A".repeat(120_000)));
  for (let i = 0; i < 250; i++) {
    const tf = form.createTextField(`f_${i}`);
    tf.addToPage(page, { x: 10, y: 10 + (i % 20) * 15, width: 100, height: 12 });
    tf.acroField.dict.set(PDFName.of("V"), hugeValueRef);
  }
  // Zusätzlich ein normales Feld mit kleinem Wert.
  const normal = form.createTextField("normal_field");
  normal.setText("Hallo");
  normal.addToPage(page, { x: 200, y: 200, width: 100, height: 16 });

  const pdfBytes = Buffer.from(await doc.save());

  const start = Date.now();
  const reloaded = await PDFDocument.load(pdfBytes);
  const located = locatePdfWidgets(reloaded, reloaded.getForm().getFields());
  assert.equal(located.size, 251);

  const meta = await readPdfFields(pdfBytes);
  const elapsedMs = Date.now() - start;
  assert.ok(elapsedMs < 5000, `Erwartet schnelle Verarbeitung ohne String-Explosion, dauerte ${elapsedMs} ms`);
  const normalMeta = meta.find((f) => f.name === "normal_field");
  assert.ok(normalMeta, "Normales Feld muss weiterhin gelesen werden");
  assert.equal(normalMeta.value, "Hallo");
  assert.equal(normalMeta.readOnly, false);

  const hugeMeta = meta.find((f) => f.name === "f_0");
  assert.ok(hugeMeta, "Überlanges Feld bleibt als Metadatum sichtbar");
  assert.equal(hugeMeta.value, "", "Überlanger Rohwert darf nicht in den Speicher expandiert werden");
  assert.equal(hugeMeta.readOnly, true, "Überlanges Feld wird als readOnly geschützt");
});

test("R14-SEC-03: sanitizeFileSegment und displayFileName entschärfen maskierte Endungen nach Kürzung (inkl. Trailing-Punkt & Unicode-Formatzeichen)", () => {
  const dotMasked = `${"a".repeat(115)}.exe.!`;
  const cleanedDot = sanitizeFileSegment(dotMasked);
  assert.ok(!/\.exe\b/i.test(cleanedDot), `Endung darf nicht freigelegt werden: ${cleanedDot}`);
  assert.ok(cleanedDot.endsWith("_exe"), cleanedDot);

  const bidiMasked = `${"a".repeat(115)}.exe\u200E!`;
  const cleanedBidi = sanitizeFileSegment(bidiMasked);
  assert.ok(!/\.exe\b/i.test(cleanedBidi), `Endung mit Bidi-Steuerzeichen darf nicht freigelegt werden: ${cleanedBidi}`);
  assert.ok(cleanedBidi.endsWith("_exe"), cleanedBidi);

  // Bestehendes Verhalten aus attachment-organization.test.ts: normale Sätze bleiben bei exakt 120 Zeichen.
  const prose = `${"Satz. ".repeat(30)}Ende ohne Endung`;
  assert.equal(sanitizeFileSegment(prose).length, 120);

  // displayFileName (255-Byte-Kürzung nach Präfix wie „Einnahmebeleg1_“):
  const prefixed = `Einnahmebeleg1_${"a".repeat(236)}.exe!`;
  assert.ok(Buffer.byteLength(prefixed) > 255);
  const displayed = displayFileName(prefixed);
  assert.ok(Buffer.byteLength(displayed) <= 255);
  assert.ok(!/\.exe$/i.test(displayed), `displayFileName darf kein .exe am Ende freilegen: ${displayed}`);
  assert.ok(displayed.endsWith("_exe"), displayed);
});

test("R14-SEC-04: Magic-Byte-Prüfung blockt SVG und SVGZ vor sharp in Signature/Avatar", async () => {
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>');
  const svgz = gzipSync(svg);
  const xml = Buffer.from('<?xml version="1.0"?><!DOCTYPE svg><svg/>');

  assert.equal(detectRasterImageFormat(svg), null);
  assert.equal(detectRasterImageFormat(svgz), null);
  assert.equal(detectRasterImageFormat(xml), null);

  assert.equal(detectRasterImageFormat(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00])), "png");
  assert.equal(detectRasterImageFormat(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), "jpeg");
  assert.equal(detectRasterImageFormat(Buffer.from("RIFF\x00\x00\x00\x00WEBP")), "webp");
  assert.equal(detectRasterImageFormat(Buffer.from("GIF89a\x01\x00")), "gif");
  assert.equal(detectRasterImageFormat(Buffer.from([0x49, 0x49, 0x2a, 0x00])), "tiff");
  assert.equal(detectRasterImageFormat(Buffer.from("\x00\x00\x00\x18ftypavif\x00\x00\x00\x00mif1avif")), "avif");

  await assert.rejects(processAndSaveSignature(1, svg), /Nicht unterstütztes Bildformat/);
  await assert.rejects(processAndSaveSignature(1, svgz), /Nicht unterstütztes Bildformat/);
  await assert.rejects(processAndSaveAvatar(1, svg), /Nicht unterstütztes Bildformat/);
  await assert.rejects(processAndSaveAvatar(1, svgz), /Nicht unterstütztes Bildformat/);
});

test("R14-BUG-06: Kassenbuch-ZIP-Dateinamen bleiben Windows-portabel und innerhalb von 255 UTF-8-Bytes", () => {
  const nastyTitle = `Sitzung: <A*B?> "Protokoll" | ${"ÄÖÜ€".repeat(80)}`;
  const protocolName = sanitizeFileSegment(`2026-12-30_${nastyTitle}_Ergebnisprotokoll.pdf`);
  assert.ok(Buffer.byteLength(protocolName, "utf8") <= 255);
  assert.ok(!/[\\/:*?"<>|]/.test(protocolName), protocolName);
  assert.ok(protocolName.endsWith(".pdf"), protocolName);

  const zipEntry = sanitizeFileSegment(`Früherer-Stand_source-99999_${protocolName}`);
  const conflicted = archiveConflictName(zipEntry, 1);
  assert.ok(Buffer.byteLength(zipEntry, "utf8") <= 255);
  assert.ok(Buffer.byteLength(conflicted, "utf8") <= 255);
  assert.ok(!/[\\/:*?"<>|]/.test(conflicted), conflicted);
  assert.ok(conflicted.endsWith(".pdf"), conflicted);
});
