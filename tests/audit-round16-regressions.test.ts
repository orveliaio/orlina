// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
// Unit-Regressionstests für Runde 16 (gezielte Diff-Gegenprüfung von Runde 15, 2026-12-30).
import { test } from "node:test";
import assert from "node:assert/strict";
import { PDFArray, PDFBool, PDFDocument, PDFName, PDFString } from "pdf-lib";
import { applyPdfEdits, APP_TEXT_KEY, readPdfFields, refreshFieldAppearances } from "../lib/pdf-edit";
import { sanitizeFileSegment, sanitizeSegment } from "../lib/attachment-organization";

test("R16-BUG-02: safeDefaultAppearanceFontSize behält volle IEEE-754-Schriftgrößen bei Freitexten und Mehrzeilenfeldern", async () => {
  const doc = await PDFDocument.create();
  const page = doc.addPage([595.28, 841.89]);
  const form = doc.getForm();
  const multi = form.createTextField("multi_float");
  multi.enableMultiline();
  multi.addToPage(page, { x: 20, y: 20, width: 200, height: 80 });
  multi.acroField.dict.set(PDFName.of("DA"), PDFString.of("/Helv 9.333333333333334 Tf 0 g"));
  const basePdf = Buffer.from(await doc.save({ updateFieldAppearances: false }));

  // 1) Orlinas eigener Freitext mit 24/1123 ≈ 17.992306 pt darf beim erneuten Einlesen nicht auf 12 pt schrumpfen
  const withText = await applyPdfEdits(basePdf, {
    texts: [{ page: 0, xRatio: 0.1, yRatio: 0.1, text: "Ueberschrift", sizeRatio: 24 / 1123 }],
  });
  const fields = await readPdfFields(withText.pdf);
  const freeText = fields.find((f) => f.appText);
  assert.ok(freeText && freeText.sizeRatio != null);
  const readPt = freeText.sizeRatio * 841.89;
  assert.ok(readPt > 17 && readPt < 19, `Freitext-Schriftgröße muss ~17.99 pt bleiben, war ${readPt}`);

  // 2) Mehrzeilenfeld mit 9.333333333333334 pt darf beim Bearbeiten nicht auf 11 pt zurückgesetzt werden
  const editedMulti = await applyPdfEdits(basePdf, {
    fields: [{ name: "multi_float", value: "Zeile 1\nZeile 2" }],
  });
  const reloaded = await PDFDocument.load(editedMulti.pdf);
  const da = reloaded.getForm().getTextField("multi_float").acroField.getDefaultAppearance() ?? "";
  assert.ok(/9\.33/.test(da), `Gültige Mehrzeilen-Schriftgröße 9.33 pt muss erhalten bleiben, DA war: ${da}`);
});

test("R16-SEC-01: colorRegex-O(N^5)-ReDoS (<512 B), Widget-Level-/DA und OrlinaFreeText-/DA blockieren nicht", async () => {
  const doc = await PDFDocument.create();
  const page = doc.addPage([400, 400]);
  const form = doc.getForm();

  // 1) Feld-level /DA unter 512 Bytes mit 120 Ziffern (triggert pdf-lib's O(N^5) colorRegex)
  const f1 = form.createTextField("f_color_redos");
  f1.addToPage(page, { x: 10, y: 10, width: 100, height: 16 });
  f1.acroField.dict.set(PDFName.of("DA"), PDFString.of("1".repeat(120)));

  // 2) Sauberes Feld-/DA, aber bösartiges Widget-Level-/DA auf /Kids[0]
  const f2 = form.createTextField("f_widget_da");
  f2.addToPage(page, { x: 10, y: 40, width: 100, height: 16 });
  f2.acroField.dict.set(PDFName.of("DA"), PDFString.of("/Helv 11 Tf 0 g"));
  const w2 = f2.acroField.getWidgets()[0];
  w2.dict.set(PDFName.of("DA"), PDFString.of("1".repeat(120)));

  // 3) OrlinaFreeText mit bösartigem /DA für edits.texts
  const f3 = form.createTextField("Text 1");
  f3.addToPage(page, { x: 10, y: 80, width: 100, height: 16 });
  f3.acroField.dict.set(PDFName.of(APP_TEXT_KEY), PDFBool.True);
  f3.acroField.dict.set(PDFName.of("DA"), PDFString.of(`/Helv 11 Tf ${"1".repeat(120)}`));

  const bytes = Buffer.from(await doc.save({ updateFieldAppearances: false }));
  const start = Date.now();
  const edited = await applyPdfEdits(bytes, {
    fields: [
      { name: "f_color_redos", value: "A" },
      { name: "f_widget_da", value: "B" },
    ],
    texts: [{ name: "Text 1", page: 0, xRatio: 0.1, yRatio: 0.2, text: "Aktualisiert" }],
  });
  // Auch der signPdf-Pfad (refreshFieldAppearances ohne priorityFields) bleibt schnell
  const reloaded = await PDFDocument.load(bytes);
  refreshFieldAppearances(reloaded.getForm());
  const elapsed = Date.now() - start;
  assert.equal(edited.failed.length, 0);
  assert.ok(elapsed < 1000, `Erwartet schnelle Ausführung ohne colorRegex-ReDoS, dauerte ${elapsed} ms`);
});

test("R16-SEC-02: refreshFieldAppearances, selectChoice und selectRadio bleiben bei /Opt- und /Kids-Duplikaten begrenzt", async () => {
  const doc = await PDFDocument.create();
  const page = doc.addPage([400, 400]);
  const form = doc.getForm();

  // Normales Zielfeld
  const normal = form.createTextField("normal");
  normal.addToPage(page, { x: 10, y: 10, width: 100, height: 16 });

  // Unberührte PDFOptionList mit 250× 20-KB-String in /Opt
  const optList = form.createOptionList("big_list");
  optList.addToPage(page, { x: 10, y: 40, width: 100, height: 40 });
  const bigStr = doc.context.register(PDFString.of("L".repeat(20_000)));
  const bigOpt = PDFArray.withContext(doc.context);
  for (let i = 0; i < 250; i++) bigOpt.push(bigStr);
  optList.acroField.dict.set(PDFName.of("Opt"), bigOpt);

  // Textfeld mit 1.500 duplizierten /Kids-Referenzen
  const dupKids = form.createTextField("dup_kids");
  dupKids.addToPage(page, { x: 10, y: 100, width: 100, height: 16 });
  const widgetRef = doc.context.getObjectRef(dupKids.acroField.getWidgets()[0].dict)!;
  const kidsArr = PDFArray.withContext(doc.context);
  for (let i = 0; i < 1500; i++) kidsArr.push(widgetRef);
  dupKids.acroField.dict.set(PDFName.of("Kids"), kidsArr);

  // Dropdown mit 600× 20-KB-String in /Opt für selectChoice
  const dd = form.createDropdown("big_dd");
  dd.addToPage(page, { x: 10, y: 130, width: 100, height: 16 });
  const ddOpt = PDFArray.withContext(doc.context);
  for (let i = 0; i < 600; i++) ddOpt.push(bigStr);
  dd.acroField.dict.set(PDFName.of("Opt"), ddOpt);

  // RadioGroup mit 1.000 duplizierten /Kids für selectRadio
  const rg = form.createRadioGroup("big_radio");
  rg.addOptionToPage("Ja", page, { x: 10, y: 160, width: 14, height: 14 });
  const rWidgetRef = doc.context.getObjectRef(rg.acroField.getWidgets()[0].dict)!;
  const rKids = PDFArray.withContext(doc.context);
  for (let i = 0; i < 1000; i++) rKids.push(rWidgetRef);
  rg.acroField.dict.set(PDFName.of("Kids"), rKids);

  const bytes = Buffer.from(await doc.save({ updateFieldAppearances: false }));
  const start = Date.now();
  const res = await applyPdfEdits(bytes, {
    fields: [
      { name: "normal", value: "OK" },
      { name: "big_dd", value: "X" },
      { name: "big_radio", value: "Unbekannt" },
    ],
  });
  const elapsed = Date.now() - start;
  assert.ok(elapsed < 1500, `Erwartet schnelle Ausführung ohne /Opt-/Kids-Amplifikation, dauerte ${elapsed} ms`);
  assert.ok(res.pdf.length < 150_000, `Ausgabe-PDF darf nicht aufgebläht werden (war ${res.pdf.length} B)`);
  assert.ok(res.failed.includes("big_dd"), "Überlanges Dropdown muss sauber abgewiesen werden");
  assert.ok(res.failed.includes("big_radio"), "Unbekannte Radio-Option muss sauber abgewiesen werden");
});

test("R16-SEC-03: defangWindowsReserved und sanitizeFileSegment legen keine Endungen frei und entfernen Trailing Dots/Spaces", () => {
  // 120-Zeichen-Name mit Windows-Gerätenamen und maskiertem .exe!
  const conExe = `CON.${"a".repeat(111)}.exe!`;
  assert.equal(conExe.length, 120);
  const cleanedConExe = sanitizeFileSegment(conExe);
  assert.ok(!/\.exe\b/i.test(cleanedConExe), `Endung darf nicht freigelegt werden: ${cleanedConExe}`);
  assert.ok(cleanedConExe.startsWith("_CON."), cleanedConExe);
  assert.ok(cleanedConExe.endsWith("_exe"), cleanedConExe);

  // Trailing Dot / Space nach 119-Zeichen-Kürzung durch defangWindowsReserved
  const conDot = sanitizeSegment(`CON.${"a".repeat(114)}.x`);
  assert.ok(!/[.\s]$/.test(conDot), conDot);
  const conSpace = sanitizeSegment(`CON.${"a".repeat(114)} x`);
  assert.ok(!/[.\s]$/.test(conSpace), conSpace);
  const conFileDot = sanitizeFileSegment(`CON.${"a".repeat(114)}.!`);
  assert.ok(!/[.\s]$/.test(conFileDot), conFileDot);

  // Ungekürzte Namen mit Trailing-Dot/Space
  assert.equal(sanitizeFileSegment("bericht ."), "bericht");
  assert.equal(sanitizeFileSegment("CON ."), "_CON");
  const maskedExeDot = sanitizeFileSegment("rechnung.exe .");
  assert.ok(!/\.exe\b/i.test(maskedExeDot) && !/[.\s]$/.test(maskedExeDot), maskedExeDot);
});
