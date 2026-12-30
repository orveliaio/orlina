// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
// Regressionstests (Unit) für Befunde aus Security-, Technik- und UI-Audit (Runde 12, 2026-12-30).
import { test } from "node:test";
import assert from "node:assert/strict";
import { PDFArray, PDFDocument, PDFName, PDFString } from "pdf-lib";
import { locatePdfWidgets } from "../lib/pdf-widget-compat";
import { assertPdfWithinLimits } from "../lib/pdf-guard";
import { appendPdfRevision } from "../lib/pdf-incremental";
import { validateUpload } from "../lib/attachments";
import { buildWordFromTemplate, inspectWordTemplate, validateWordConfiguration } from "../lib/meetings/word-template";
import { unzipOffice, zip } from "../lib/zip";
import { wordTemplateFixture } from "./word-template-fixture";

const WORD_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const DEFAULT_SETTINGS = { publicNumbering: "arabic" as const, nonPublicNumbering: "roman" as const, firstSection: "public" as const };
const DEFAULT_TOPICS = [{ id: 1, parentId: null, section: "public" as const, number: "1", title: "Begrüßung", lines: ["Hallo"] }];

function replacePart(files: { name: string; data: Buffer }[], targetName: string, transform: (xml: string) => string) {
  return files.map((file) =>
    file.name.toLowerCase() === targetName.toLowerCase()
      ? { ...file, data: Buffer.from(transform(file.data.toString("utf8"))) }
      : file,
  );
}

test("R12-SEC-01: locatePdfWidgets ist linear bei duplizierten /Annots und assertPdfWithinLimits begrenzt /Annots", async () => {
  // 1) 400 Felder × 400 identische /Annots-Refs auf ein unzugeordnetes Widget mit 50-stufiger /Parent-Kette
  const doc = await PDFDocument.create();
  const page = doc.addPage([400, 400]);
  const form = doc.getForm();
  for (let i = 0; i < 400; i++) {
    const tf = form.createTextField(`field_${i}`);
    tf.addToPage(page, { x: 10, y: 10, width: 20, height: 10 });
  }
  let parentRef = doc.context.register(doc.context.obj({ T: PDFString.of("root") }));
  for (let depth = 0; depth < 50; depth++) {
    parentRef = doc.context.register(doc.context.obj({ T: PDFString.of(`p${depth}`), Parent: parentRef }));
  }
  const orphanWidgetRef = doc.context.register(
    doc.context.obj({ Type: PDFName.of("Annot"), Subtype: PDFName.of("Widget"), Rect: [0, 0, 10, 10], Parent: parentRef }),
  );
  const annots = page.node.Annots()!;
  for (let i = 0; i < 400; i++) annots.push(orphanWidgetRef);

  const started = performance.now();
  const located = locatePdfWidgets(doc, form.getFields());
  const elapsed = performance.now() - started;
  assert.equal(located.size, 400);
  assert.ok(elapsed < 500, `locatePdfWidgets zu langsam (${elapsed.toFixed(1)} ms)`);

  // 2) Übermäßige /Annots (> 20.000) werden durch assertPdfWithinLimits abgelehnt
  const hugeDoc = await PDFDocument.create();
  const hugePage = hugeDoc.addPage([400, 400]);
  const dummyAnnot = hugeDoc.context.register(hugeDoc.context.obj({ Type: PDFName.of("Annot"), Subtype: PDFName.of("Text"), Rect: [0, 0, 10, 10] }));
  const hugeAnnots = PDFArray.withContext(hugeDoc.context);
  for (let i = 0; i < 20_005; i++) hugeAnnots.push(dummyAnnot);
  hugePage.node.set(PDFName.of("Annots"), hugeAnnots);
  const hugeBytes = Buffer.from(await hugeDoc.save({ useObjectStreams: false }));
  await assert.rejects(() => assertPdfWithinLimits(hugeBytes), /PDF|Grenze|groß|komplex|verarbeitet/i);
});

test("R12-SEC-02: validateUpload lehnt ausführbare Endungen auch mit Whitespace, Zero-Width, Punkt oder >8 Zeichen ab", () => {
  const makePdf = (name: string) => new File([Buffer.from("%PDF-1.4\n")], name, { type: "application/pdf" });

  for (const badName of [
    "Rechnung.exe ",
    "Rechnung.bat\u200B",
    "Rechnung.html\t",
    "Rechnung.exe.",
    "Rechnung.powershell",
    "Rechnung.pif\u202E",
    "Rechnung.pdf.cmd ",
  ]) {
    const err = validateUpload(makePdf(badName), ["application/pdf"]);
    assert.ok(err, `Muss abgelehnt werden: ${JSON.stringify(badName)}`);
  }

  for (const okName of ["Rechnung.pdf", "Rechnung.PDF ", "Vertrag 12.01.2027", "OhneEndung"]) {
    assert.equal(validateUpload(makePdf(okName), ["application/pdf"]), null, `Muss erlaubt bleiben: ${okName}`);
  }
});

test("R12-SEC-03: Word-Prüfung blockiert mailMerge, odso, attachedTemplate, subDoc, frameset, HTMLCONTROL und RibbonX/relative Rel-Typen", () => {
  const base = unzipOffice(wordTemplateFixture());

  // 1) Gefährliche Elemente in settings.xml / document.xml
  for (const settingsFrag of [
    '<w:mailMerge><w:connectString w:val="DSN=evil"/><w:query w:val="SELECT 1"/></w:mailMerge>',
    "<w:odso><w:udl w:val=\"evil.udl\"/></w:odso>",
    '<w:attachedTemplate r:id="rId1"/>',
    "<w:frameset/>",
  ]) {
    const bad = zip(
      replacePart(base, "word/settings.xml", (xml) =>
        xml
          .replace("<w:settings ", '<w:settings xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ')
          .replace("</w:settings>", `${settingsFrag}</w:settings>`),
      ),
    );
    assert.throws(() => inspectWordTemplate(bad), /Vorlage|Inhalte/i, settingsFrag);
  }

  const withSubDoc = zip(
    replacePart(base, "word/document.xml", (xml) =>
      xml
        .replace("<w:document ", '<w:document xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ')
        .replace("<w:body>", '<w:body><w:p><w:subDoc r:id="rId1"/></w:p>'),
    ),
  );
  assert.throws(() => inspectWordTemplate(withSubDoc), /Vorlage|Inhalte/i);

  const withHtmlControl = zip(
    replacePart(base, "word/document.xml", (xml) => xml.replace("<w:body>", '<w:body><w:p><w:fldSimple w:instr="HTMLCONTROL Forms.HTML:Text.1"/></w:p>')),
  );
  assert.throws(() => inspectWordTemplate(withHtmlControl), /Vorlage|Inhalte/i);

  // 2) Relative/interne gefährliche Relationship-Typen
  for (const relType of [
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships/attachedTemplate",
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships/subDocument",
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships/frame",
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships/mailMergeSource",
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships/mailMergeHeaderSource",
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships/externalLinkPath",
    "http://schemas.microsoft.com/office/2007/relationships/ui/extensibility",
    "http://schemas.microsoft.com/office/2006/relationships/ui/userCustomization",
  ]) {
    const badRel = zip(
      replacePart(base, "word/_rels/document.xml.rels", (xml) =>
        xml.replace("</Relationships>", `<Relationship Id="rBad" Type="${relType}" Target="customUI/x.xml"/></Relationships>`),
      ),
    );
    assert.throws(() => inspectWordTemplate(badRel), /Vorlage|Inhalte/i, relType);
  }
});

test("R12-BUG-06: validateReplacementBoundary erkennt direkte <w:body>-Kind-Textmarken (bookmarkStart/End)", () => {
  const base = unzipOffice(wordTemplateFixture({ placeholder: false }));
  const wrapped = zip(
    replacePart(base, "word/document.xml", (xml) =>
      xml
        .replace("<w:body>", '<w:body><w:bookmarkStart w:id="77" w:name="Wrap"/>')
        .replace("<w:sectPr>", '<w:bookmarkEnd w:id="77"/><w:sectPr>'),
    ),
  );
  const info = inspectWordTemplate(wrapped);
  assert.throws(
    () => validateWordConfiguration(wrapped, { ...info.configuration, insertion: "replace", start: 0, end: 2 }),
    /Textmarken|zerschneiden/i,
  );
});

test("R12-BUG-07: walkTocFields behandelt angrenzende TOCs im selben Block, erhält <w:sectPr> und isoliert Textbox-TOCs", () => {
  const base = unzipOffice(wordTemplateFixture({ placeholder: true }));
  // 1) Zwei TOCs teilen sich Block 1, plus <w:sectPr> im letzten TOC-Absatz, plus TOC in einer Textbox
  const tocBlock =
    `<w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText>TOC \\o "1-2"</w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>ALT 1</w:t></w:r></w:p>` +
    `<w:p><w:r><w:fldChar w:fldCharType="end"/></w:r><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText>TOC \\o "1-2"</w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>ALT 2</w:t></w:r></w:p>` +
    `<w:p><w:pPr><w:sectPr><w:pgSz w:w="16838" w:h="11906"/></w:sectPr></w:pPr><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>` +
    `<w:p><w:r><w:t>Kasten-Anker</w:t></w:r><w:r><w:pict><v:shape xmlns:v="urn:schemas-microsoft-com:vml"><v:textbox><w:txbxContent><w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText>TOC \\o "1-2"</w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>BOX-TOC</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p></w:txbxContent></v:textbox></v:shape></w:pict></w:r></w:p>`;
  const tpl = zip(replacePart(base, "word/document.xml", (xml) => xml.replace("<w:body>", `<w:body>${tocBlock}`)));
  const info = inspectWordTemplate(tpl);
  const out = buildWordFromTemplate(tpl, info.configuration, {
    topics: DEFAULT_TOPICS,
    settings: DEFAULT_SETTINGS,
    values: {},
  });
  const docXml = unzipOffice(out).find((f) => f.name === "word/document.xml")!.data.toString("utf8");
  assert.ok(!docXml.includes("ALT 1") && !docXml.includes("ALT 2"), "Angrenzende TOCs müssen ersetzt werden");
  assert.ok(docXml.includes('w:w="16838" w:h="11906"'), "Abschnittswechsel (<w:sectPr>) aus ersetztem TOC-Absatz muss erhalten bleiben");
  assert.ok(docXml.includes("Kasten-Anker"), "Textbox-TOC darf den umgebenden Absatz nicht zerstören");
});

test("R12-BUG-09: _rels/.rels muss officeDocument auf word/document.xml verweisen", () => {
  const base = unzipOffice(wordTemplateFixture());
  const wrongTarget = zip([
    ...replacePart(base, "_rels/.rels", (xml) => xml.replace('Target="word/document.xml"', 'Target="word/document2.xml"')),
    { name: "word/document2.xml", data: Buffer.from(`<w:document xmlns:w="${WORD_NS}"><w:body><w:p><w:r><w:t>Fake</w:t></w:r></w:p></w:body></w:document>`) },
  ]);
  assert.throws(() => inspectWordTemplate(wrongTarget), /Word-Format|DOCX|Struktur/i);
});

test("R12-BUG-10: appendPdfRevision erhält nicht-ASCII-Bytes in klassischem xref-/ID unverändert (Latin-1 statt UTF-8)", async () => {
  const doc = await PDFDocument.create();
  doc.addPage([200, 200]);
  const baseBytes = Buffer.from(await doc.save({ useObjectStreams: false }));
  // Klassischen Trailer um ein Literal-/ID mit Bytes >= 0x80 ergänzen
  const rawIdBytes = Buffer.from([0x28, 0x80, 0x9f, 0xfe, 0xff, 0x29]); // (\x80\x9f\xfe\xff)
  const trailerIdx = baseBytes.lastIndexOf(Buffer.from("trailer\n<<", "latin1"));
  assert.ok(trailerIdx > 0);
  const patched = Buffer.concat([
    baseBytes.subarray(0, trailerIdx + "trailer\n<<".length),
    Buffer.from(" /ID [", "latin1"),
    rawIdBytes,
    Buffer.from(" ", "latin1"),
    rawIdBytes,
    Buffer.from("]", "latin1"),
    baseBytes.subarray(trailerIdx + "trailer\n<<".length),
  ]);
  const revised = await appendPdfRevision(patched, async (pdfDoc) => {
    pdfDoc.getPages()[0].node.set(PDFName.of("Rotate"), pdfDoc.context.obj(0));
  });
  const appendedTail = revised.subarray(patched.length);
  assert.ok(appendedTail.includes(rawIdBytes), "Inkrementeller Trailer muss die exakten Latin-1-Bytes der /ID bewahren");
});
