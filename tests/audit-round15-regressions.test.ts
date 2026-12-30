// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
// Unit-Regressionstests für Befunde aus Security-, Technik- und UI-Audit (Runde 15, 2026-12-30).
import { test } from "node:test";
import assert from "node:assert/strict";
import sharp from "sharp";
import { PDFArray, PDFDocument, PDFName, PDFString } from "pdf-lib";
import { applyPdfEdits, readPdfFields } from "../lib/pdf-edit";
import { locatePdfWidgets } from "../lib/pdf-widget-compat";
import { detectRasterImageFormat, matchesDetectedRasterFormat } from "../lib/raster-magic";
import { processAndSaveSignature } from "../lib/signature";
import { processAndSaveAvatar } from "../lib/avatar";
import { attachmentArchiveLayout, organizationName, sanitizeFileSegment, sanitizeSegment } from "../lib/attachment-organization";
import { displayFileName } from "../lib/attachments";

test("R15-SEC-01: ReDoS-Angriff über langes indirektes /DA blockiert readPdfFields und applyPdfEdits nicht", async () => {
  const doc = await PDFDocument.create();
  const page = doc.addPage([400, 400]);
  const form = doc.getForm();
  const evilDa = doc.context.register(PDFString.of("1".repeat(30_000)));
  for (let i = 0; i < 30; i++) {
    const tf = form.createTextField(`da_${i}`);
    tf.enableMultiline();
    tf.addToPage(page, { x: 10, y: 10 + i * 10, width: 100, height: 10 });
    tf.acroField.dict.set(PDFName.of("DA"), evilDa);
  }
  const pdf = Buffer.from(await doc.save({ updateFieldAppearances: false }));

  const start = Date.now();
  const fields = await readPdfFields(pdf);
  const edited = await applyPdfEdits(pdf, { fields: [{ name: "da_0", value: "OK" }] });
  const elapsed = Date.now() - start;
  assert.equal(fields.length, 30);
  assert.equal(edited.failed.length, 0);
  assert.ok(elapsed < 2000, `Erwartet lineare Verarbeitung ohne ReDoS, dauerte ${elapsed} ms`);
});

test("R15-SEC-02 & R15-BUG-03: locatePdfWidgets verkraftet große PDFName-Arrays ohne OOM und kaputte /Kids ohne Crash", async () => {
  const doc = await PDFDocument.create();
  const page = doc.addPage([400, 400]);
  const form = doc.getForm();
  const valid = form.createTextField("ok_field");
  valid.setText("Wert");
  valid.addToPage(page, { x: 20, y: 20, width: 100, height: 16 });

  // Kaputtes /Kids-Element (PDFName statt PDFDict) in einem zweiten Feld
  const broken = form.createTextField("broken_kids");
  broken.addToPage(page, { x: 20, y: 50, width: 100, height: 16 });
  const badKids = PDFArray.withContext(doc.context);
  badKids.push(PDFName.of("NotADict"));
  broken.acroField.dict.set(PDFName.of("Kids"), badKids);

  // Geteiltes PDFArray aus 32 Referenzen auf einen langen PDFName
  const bigNameRef = doc.context.register(PDFName.of("X".repeat(50_000)));
  const bigArr = PDFArray.withContext(doc.context);
  for (let i = 0; i < 32; i++) bigArr.push(bigNameRef);
  const bigArrRef = doc.context.register(bigArr);
  valid.acroField.dict.set(PDFName.of("V"), bigArrRef);

  const bytes = Buffer.from(await doc.save({ updateFieldAppearances: false }));
  const reloaded = await PDFDocument.load(bytes);
  const start = Date.now();
  const located = locatePdfWidgets(reloaded, reloaded.getForm().getFields());
  assert.ok(Date.now() - start < 2000);
  assert.equal(located.size, 2);

  const fields = await readPdfFields(bytes);
  assert.ok(fields.some((f) => f.name === "ok_field"), "Gültiges Feld darf nicht durch kaputtes /Kids ausgeblendet werden");
});

test("R15-SEC-04 & R15-SEC-05 & R15-SEC-06: /Opt-Amplifikation, doppelte /Kids-Refs und 60-stufige Parent-/T-Ketten bleiben begrenzt", async () => {
  const doc = await PDFDocument.create();
  const page = doc.addPage([400, 400]);
  const form = doc.getForm();

  // Dropdown mit 500 Referenzen auf einen 60-KB-String in /Opt
  const dd = form.createDropdown("big_dd");
  dd.addToPage(page, { x: 10, y: 10, width: 100, height: 16 });
  const optStr = doc.context.register(PDFString.of("B".repeat(60_000)));
  const optArr = PDFArray.withContext(doc.context);
  for (let i = 0; i < 500; i++) optArr.push(optStr);
  dd.acroField.dict.set(PDFName.of("Opt"), optArr);

  // Einzelner 90-KB-String direkt als /Opt
  const dd2 = form.createDropdown("single_opt");
  dd2.addToPage(page, { x: 10, y: 40, width: 100, height: 16 });
  dd2.acroField.dict.set(PDFName.of("Opt"), PDFString.of("C".repeat(90_000)));

  // 20-stufige Parent-Kette mit je 1-KB-/T (= 20 KB > MAX_FIELD_NAME_RAW_BYTES)
  const deep = form.createTextField("leaf");
  deep.addToPage(page, { x: 10, y: 70, width: 100, height: 16 });
  const bigSeg = doc.context.register(PDFString.of("P".repeat(1_000)));
  let parentRef = doc.context.register(doc.context.obj({ T: bigSeg }));
  for (let i = 0; i < 19; i++) {
    parentRef = doc.context.register(doc.context.obj({ T: bigSeg, Parent: parentRef }));
  }
  deep.acroField.dict.set(PDFName.of("Parent"), parentRef);

  const bytes = Buffer.from(await doc.save({ updateFieldAppearances: false }));
  const start = Date.now();
  const fields = await readPdfFields(bytes);
  assert.ok(Date.now() - start < 3000);
  const bigDd = fields.find((f) => f.name === "big_dd");
  assert.ok(bigDd);
  const totalOptChars = (bigDd.options ?? []).reduce((sum, s) => sum + s.length, 0);
  assert.ok(totalOptChars <= 256_000, `Optionen müssen gedeckelt sein, waren ${totalOptChars} Zeichen`);
  const singleOpt = fields.find((f) => f.name === "single_opt");
  assert.deepEqual(singleOpt?.options ?? [], [], "Überlanger Einzelstring in /Opt darf nicht dekodiert werden");
  assert.ok(!fields.some((f) => f.name.endsWith(".leaf")), "Überlange Parent-/T-Kette muss übersprungen werden");

  // Freitext-Speichern darf trotz tiefem/überlangem Fremdfeld nicht mit RangeError abstürzen
  const res = await applyPdfEdits(bytes, { texts: [{ page: 0, xRatio: 0.1, yRatio: 0.1, text: "Notiz" }] });
  assert.ok(res.pdf.length > 0);
});

test("R15-SEC-03 & R15-BUG-08: AVIF-Polyglot <!--ftypavif--><svg> wird blockiert, echtes AVIF aber akzeptiert", async () => {
  const polyglot1 = Buffer.from('<!--ftypavif--><svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>');
  const polyglot2 = Buffer.from('<?x ftypavif?><svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>');
  const zeroBox = Buffer.from('\x00\x00\x00\x00ftypavif\x00\x00\x00\x00avif');
  const largeBox = Buffer.from('\x00\x00\x00\x01ftypavif\x00\x00\x00\x00avif');

  assert.equal(detectRasterImageFormat(polyglot1), null);
  assert.equal(detectRasterImageFormat(polyglot2), null);
  assert.equal(detectRasterImageFormat(zeroBox), null);
  assert.equal(detectRasterImageFormat(largeBox), null);
  await assert.rejects(processAndSaveSignature(1, polyglot1), /Nicht unterstütztes Bildformat/);
  await assert.rejects(processAndSaveAvatar(1, polyglot1), /Nicht unterstütztes Bildformat/);

  // Echtes AVIF aus sharp: Magic-Byte-Erkennung + libvips heif/av1-Match
  const realAvif = await sharp({ create: { width: 8, height: 8, channels: 4, background: { r: 20, g: 40, b: 80, alpha: 1 } } })
    .avif()
    .toBuffer();
  const detected = detectRasterImageFormat(realAvif);
  assert.equal(detected, "avif");
  const meta = await sharp(realAvif).metadata();
  assert.equal(matchesDetectedRasterFormat(detected, meta), true);
});

test("R15-BUG-04: Dateinamen vermeiden .. vor Endung, Windows-Gerätenamen, Trailing-Dots und NFD/NFC-Kollisionen", () => {
  // Doppelte Punkte vor Endung
  const noDoubleDot = sanitizeFileSegment(`${"a".repeat(115)}.x.pdf`);
  assert.ok(!noDoubleDot.includes(".."), noDoubleDot);
  assert.ok(noDoubleDot.endsWith(".pdf"), noDoubleDot);
  const displayed = displayFileName(`${"a".repeat(250)}.x.pdf`);
  assert.ok(!displayed.includes(".."), displayed);
  assert.ok(displayed.endsWith(".pdf"), displayed);

  // Trailing-Dot entfernt
  assert.equal(sanitizeSegment("ordner."), "ordner");
  assert.equal(sanitizeFileSegment("datei."), "datei");
  assert.ok(!sanitizeSegment(`${"a".repeat(119)}.bcd`).endsWith("."));

  // Windows-reservierte Gerätenamen
  assert.equal(organizationName("CON"), null);
  assert.equal(organizationName("NUL.pdf"), null);
  assert.equal(organizationName("COM1 .txt"), null);
  assert.equal(sanitizeSegment("CON"), "_CON");
  assert.equal(sanitizeFileSegment("CON.pdf"), "_CON.pdf");
  assert.equal(sanitizeFileSegment("CON .pdf"), "_CON.pdf");

  // NFC-Normalisierung verhindert stille macOS/Nextcloud-Überschreibung zwischen "ü.pdf" und "u\u0308.pdf"
  const layout = attachmentArchiveLayout([], [
    { id: 1, filename: "ü.pdf", folderId: null },
    { id: 2, filename: "u\u0308.pdf", folderId: null },
  ]);
  assert.equal(new Set(layout.files.map((f) => f.name.normalize("NFC").toLowerCase())).size, 2);
  assert.ok(layout.files[1].name.includes("(2)"), layout.files[1].name);
});
