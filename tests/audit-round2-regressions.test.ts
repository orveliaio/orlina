// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
// Regressionstests für Befunde aus Security-, Technik- und UI-Audit (Runde 2, 2026-12-29).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createCipheriv, randomBytes } from "node:crypto";
import { PDFDocument, PDFName, PDFString } from "pdf-lib";
import { appendPdfRevision } from "../lib/pdf-incremental";
import { inspectWordTemplate } from "../lib/meetings/word-template";
import { isPublicHost, isSafeExternalUrl } from "../lib/url-guard";
import { unzipOffice, zip } from "../lib/zip";
import { wordTemplateFixture } from "./word-template-fixture";

test("R2-BUG-01: appendPdfRevision erzeugt gültige PDF-1.5-XRef-Streams ohne Objektnummern-Kollision (pdfjs-dist-lesbar)", async () => {
  const doc = await PDFDocument.create();
  const page = doc.addPage([300, 300]);
  page.drawText("Basis", { x: 20, y: 200, size: 12 });
  const base = Buffer.from(await doc.save({ useObjectStreams: true }));
  const updated = await appendPdfRevision(base, async (d) => {
    d.catalog.set(PDFName.of("AuditR2"), PDFString.of("verified"));
    const p = d.getPage(0);
    p.drawText("Zusatz", { x: 20, y: 150, size: 12 });
  });
  // pdf-lib prüft strukturell
  const reloaded = await PDFDocument.load(updated);
  assert.equal((reloaded.catalog.get(PDFName.of("AuditR2")) as PDFString).decodeText(), "verified");
  assert.equal(reloaded.getPageCount(), 1);
  // pdfjs-dist prüft exakt wie der Browser-Viewer (erkennt /ObjStm- und /Size-Kollisionen!)
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const loadingTask = pdfjs.getDocument({ data: new Uint8Array(updated), verbosity: 0 });
  const parsed = await loadingTask.promise;
  assert.equal(parsed.numPages, 1);
  await parsed.destroy();
});

test("R2-SEC-01: Word-Vorlagenprüfung blockiert HYPERLINK mit vorgeschalteten Feldschaltern, erlaubt sichere Schalter", () => {
  const base = unzipOffice(wordTemplateFixture());
  const withInstr = (instr: string) =>
    zip(
      base.map((f) =>
        f.name === "word/document.xml"
          ? {
              ...f,
              data: Buffer.from(
                f.data
                  .toString("utf8")
                  .replace("<w:body>", `<w:body><w:p><w:r><w:instrText>${instr}</w:instrText></w:r></w:p>`),
              ),
            }
          : f,
      ),
    );

  for (const dangerous of [
    'HYPERLINK \\o "Info" "file:///etc/passwd"',
    'HYPERLINK \\t "_blank" "javascript:alert(1)"',
    'HYPERLINK \\l "bm" "file:///C:/Windows/win.ini"',
    'HYPERLINK \\h \\o "Tipp" "smb://evil.example/share"',
  ]) {
    assert.throws(() => inspectWordTemplate(withInstr(dangerous)), /Verknüpfung|Feldfunktion|Vorlage/i, `erwartet geblockt: ${dangerous}`);
  }

  for (const safe of [
    'HYPERLINK \\l "Abschnitt1"',
    'HYPERLINK \\o "Hinweis" "https://example.org/info"',
    'HYPERLINK \\t "_blank" "mailto:info@example.org"',
  ]) {
    assert.doesNotThrow(() => inspectWordTemplate(withInstr(safe)), `erwartet erlaubt: ${safe}`);
  }
});

test("R2-SEC-03: url-guard blockt 3-stellige Oktal-IPv4-Oktette und Embedded-Credentials", () => {
  for (const host of ["012.0.0.1", "010.0.0.1", "10.0.0.01", "::ffff:012.0.0.1"]) {
    assert.equal(isPublicHost(host), false, `erwartet geblockt: ${host}`);
  }
  for (const url of [
    "https://user:pass@example.org/remote.php",
    "https://user@example.org/remote.php",
    "https://012.0.0.1/remote.php",
  ]) {
    assert.equal(isSafeExternalUrl(url), false, `erwartet geblockt: ${url}`);
  }
  assert.equal(isSafeExternalUrl("https://example.org/remote.php"), true);
});

test("R2-SEC-12: decryptSecret lehnt verkürzte GCM-Auth-Tags und ungültige IV-Längen ab", async () => {
  process.env.ENCRYPTION_KEY ||= "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  const { encryptSecret, decryptSecret } = await import("../lib/crypto");
  const encrypted = encryptSecret("geheim");
  assert.equal(decryptSecret(encrypted), "geheim");

  // Verkürzter 4-Byte-GCM-Tag (Node ohne authTagLength würde ihn ggf. akzeptieren)
  const key = Buffer.from(process.env.ENCRYPTION_KEY, "hex");
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const data = Buffer.concat([cipher.update("geheim", "utf8"), cipher.final()]);
  const fullTag = cipher.getAuthTag();
  const shortTag = fullTag.subarray(0, 4);
  const forged = `${iv.toString("base64")}:${shortTag.toString("base64")}:${data.toString("base64")}`;
  assert.throws(() => decryptSecret(forged), /Ungültiger verschlüsselter Wert/i);

  // Ungültige IV-Länge (16 statt 12 Bytes)
  const wrongIv = `${randomBytes(16).toString("base64")}:${fullTag.toString("base64")}:${data.toString("base64")}`;
  assert.throws(() => decryptSecret(wrongIv), /Ungültiger verschlüsselter Wert/i);
});

test("R2-SEC-13: absPath blockt Pfad-Ausbruch über .. und Präfix-Kollisionen", async () => {
  const { absPath } = await import("../lib/attachments");
  assert.throws(() => absPath("../etc/passwd"), /Ungültiger Dateipfad/i);
  assert.throws(() => absPath("cards/../../secret"), /Ungültiger Dateipfad/i);
  assert.doesNotThrow(() => absPath("cards/1/test.pdf"));
});

test("R2-BUG-15: sweepCutoff rechnet exakt in Europe/Berlin (Winter- und Sommerzeit)", async () => {
  const { sweepCutoff } = await import("../lib/done-archive");
  // Winterzeit (CET = UTC+1): 2026-01-15 04:00 Berlin = 03:00Z
  const winterAfter = sweepCutoff("04:00", new Date("2026-01-15T03:05:00Z"));
  assert.equal(winterAfter?.toISOString(), "2026-01-15T03:00:00.000Z");
  const winterBefore = sweepCutoff("04:00", new Date("2026-01-15T02:55:00Z"));
  assert.equal(winterBefore?.toISOString(), "2026-01-14T03:00:00.000Z");

  // Sommerzeit (CEST = UTC+2): 2026-07-15 04:00 Berlin = 02:00Z
  const summerAfter = sweepCutoff("04:00", new Date("2026-07-15T02:05:00Z"));
  assert.equal(summerAfter?.toISOString(), "2026-07-15T02:00:00.000Z");
  const summerBefore = sweepCutoff("04:00", new Date("2026-07-15T01:55:00Z"));
  assert.equal(summerBefore?.toISOString(), "2026-07-14T02:00:00.000Z");

  // Zeitumstellung auf Sommerzeit (2026-03-29): 04:00 Berlin = 02:00Z, Vortag 04:00 Berlin = 03:00Z
  const dstBefore = sweepCutoff("04:00", new Date("2026-03-29T01:50:00Z"));
  assert.equal(dstBefore?.toISOString(), "2026-03-28T03:00:00.000Z");
  const dstAfter = sweepCutoff("04:00", new Date("2026-03-29T02:10:00Z"));
  assert.equal(dstAfter?.toISOString(), "2026-03-29T02:00:00.000Z");
});
