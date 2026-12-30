// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
// Regressionstests (Unit) für Befunde aus Security-, Technik- und UI-Audit (Runde 13, 2026-12-30).
import { test } from "node:test";
import assert from "node:assert/strict";
import { PDFArray, PDFDocument, PDFName, PDFNumber, PDFString } from "pdf-lib";
import { locatePdfWidgets } from "../lib/pdf-widget-compat";
import { openForeignPdf } from "../lib/reports/pdf-legacy";
import { validateUpload } from "../lib/attachments";
import { sanitizeFileSegment } from "../lib/attachment-organization";

test("R13-SEC-01: locatePdfWidgets begrenzt Legacy-Abgleich O(A*K) und ruft kein PDFRawStream.toString() auf", async () => {
  // 1) 1 Feld mit 2.000 unzugeordneten /Kids × 2.000 distinkte unzugeordnete /Annots-Widgets
  const doc = await PDFDocument.create();
  const page = doc.addPage([400, 400]);
  const kids = PDFArray.withContext(doc.context);
  for (let i = 0; i < 2_000; i++) {
    const kidRef = doc.context.register(
      doc.context.obj({ Type: PDFName.of("Annot"), Subtype: PDFName.of("Widget"), Rect: [0, 0, 10, 10] }),
    );
    kids.push(kidRef);
  }
  const fieldRef = doc.context.register(
    doc.context.obj({ FT: PDFName.of("Tx"), T: PDFString.of("x"), Kids: kids }),
  );
  doc.catalog.set(PDFName.of("AcroForm"), doc.context.obj({ Fields: [fieldRef] }));

  const annots = PDFArray.withContext(doc.context);
  for (let i = 0; i < 2_000; i++) {
    const wRef = doc.context.register(
      doc.context.obj({
        Type: PDFName.of("Annot"),
        Subtype: PDFName.of("Widget"),
        FT: PDFName.of("Tx"),
        T: PDFString.of("x"),
        Rect: [0, 0, 10, 10],
      }),
    );
    annots.push(wRef);
  }
  page.node.set(PDFName.of("Annots"), annots);

  const t0 = performance.now();
  const located = locatePdfWidgets(doc, doc.getForm().getFields());
  const elapsed = performance.now() - t0;
  assert.equal(located.size, 1);
  assert.ok(elapsed < 400, `locatePdfWidgets zu langsam bei O(A*K)-Fallback (${elapsed.toFixed(1)} ms)`);

  // 2) Großer 2-MB-PDFRawStream in /V und /AP darf nicht per .toString() konkateniert werden
  const streamDoc = await PDFDocument.create();
  const sPage = streamDoc.addPage([200, 200]);
  const bigStreamRef = streamDoc.context.register(streamDoc.context.stream(new Uint8Array(2 * 1024 * 1024)));
  const sFieldRef = streamDoc.context.register(
    streamDoc.context.obj({ FT: PDFName.of("Tx"), T: PDFString.of("big"), V: bigStreamRef }),
  );
  streamDoc.catalog.set(PDFName.of("AcroForm"), streamDoc.context.obj({ Fields: [sFieldRef] }));
  const sAnnots = PDFArray.withContext(streamDoc.context);
  for (let i = 0; i < 10; i++) {
    sAnnots.push(
      streamDoc.context.register(
        streamDoc.context.obj({
          Type: PDFName.of("Annot"),
          Subtype: PDFName.of("Widget"),
          FT: PDFName.of("Tx"),
          T: PDFString.of("big"),
          V: bigStreamRef,
          AP: bigStreamRef,
          Rect: [0, 0, 10, 10],
        }),
      ),
    );
  }
  sPage.node.set(PDFName.of("Annots"), sAnnots);
  const t1 = performance.now();
  locatePdfWidgets(streamDoc, streamDoc.getForm().getFields());
  const streamElapsed = performance.now() - t1;
  assert.ok(streamElapsed < 150, `PDFRawStream.toString() darf nicht ausgelöst werden (${streamElapsed.toFixed(1)} ms)`);
});

test("R13-SEC-02: openForeignPdf flacht PDFs mit vielen indirekten Objekten schnell ab und blockt übermäßige Widget-Mengen", async () => {
  // 1) 20.000 Dummy-Objekte + 300 Textfelder ohne /P-Referenz
  const doc = await PDFDocument.create();
  const page = doc.addPage([400, 400]);
  for (let i = 0; i < 20_000; i++) doc.context.register(PDFNumber.of(i));
  const form = doc.getForm();
  for (let i = 0; i < 300; i++) {
    const tf = form.createTextField(`f${i}`);
    tf.addToPage(page, { x: 10, y: 10, width: 20, height: 10 });
    for (const w of tf.acroField.getWidgets()) w.dict.delete(PDFName.of("P"));
  }
  const bytes = Buffer.from(await doc.save({ useObjectStreams: false }));
  const t0 = performance.now();
  const opened = await openForeignPdf(bytes);
  const elapsed = performance.now() - t0;
  assert.ok(opened, "Legitimes 300-Felder-PDF muss geöffnet und abgeflacht werden");
  assert.ok(elapsed < 1500, `openForeignPdf zu langsam (${elapsed.toFixed(1)} ms)`);

  // 2) Übermäßige Widget-Anzahl (> 2.000) liefert sauber null (Hinweisseite statt Event-Loop-Blockade)
  const huge = await PDFDocument.create();
  const hPage = huge.addPage([400, 400]);
  const hForm = huge.getForm();
  for (let i = 0; i < 2_005; i++) {
    const tf = hForm.createTextField(`h${i}`);
    tf.addToPage(hPage, { x: 10, y: 10, width: 10, height: 10 });
  }
  const hugeBytes = Buffer.from(await huge.save({ useObjectStreams: false }));
  assert.equal(await openForeignPdf(hugeBytes), null);
});

test("R13-SEC-03: Punkt-führende ausführbare Namen und 120-Zeichen-Kürzung in sanitizeFileSegment legen keine Endungen frei", () => {
  const makePdf = (name: string) => new File([Buffer.from("%PDF-1.4\n")], name, { type: "application/pdf" });

  // 1) Punkt-führende Namen (.cmd, .exe, .bat, .hta) werden abgewiesen
  for (const name of [".cmd", ".exe", ".bat", ".hta", " .cmd "]) {
    assert.ok(validateUpload(makePdf(name), ["application/pdf"]), `Muss abgelehnt werden: ${name}`);
  }

  // 2) 120-Zeichen-Kürzung in sanitizeFileSegment legt weder .exe noch .hta noch .bat frei
  for (const crafted of [
    `${"a".repeat(116)}.exe!`,
    `${"a".repeat(116)}.hta (1)`,
    `${"a".repeat(116)}.bat.12345678901`,
  ]) {
    const seg = sanitizeFileSegment(crafted);
    assert.ok(!/\.(exe|hta|bat)$/i.test(seg), `sanitizeFileSegment darf keine Endung freilegen: ${seg}`);
  }

  // 3) Normale lange PDF-Namen behalten .pdf
  const longPdf = `${"a".repeat(140)}.pdf`;
  assert.ok(sanitizeFileSegment(longPdf).endsWith(".pdf"));
  assert.equal(validateUpload(makePdf(longPdf), ["application/pdf"]), null);
});
