// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
// Regressionstests (Unit) für Befunde aus Security-, Technik- und UI-Audit (Runde 11, 2026-12-30).
import { test } from "node:test";
import assert from "node:assert/strict";
import { crc32, deflateRawSync } from "node:zlib";
import { buildWordFromTemplate, inspectWordTemplate } from "../lib/meetings/word-template";
import { unzipOffice, zip } from "../lib/zip";
import { wordTemplateFixture } from "./word-template-fixture";

const WORD_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const REL_NS = "http://schemas.openxmlformats.org/package/2006/relationships";
const DEFAULT_SETTINGS = { publicNumbering: "arabic" as const, nonPublicNumbering: "roman" as const, firstSection: "public" as const };
const DEFAULT_TOPICS = [{ id: 1, parentId: null, section: "public" as const, number: "1", title: "Begrüßung", lines: ["Willkommen"] }];

function replacePart(files: { name: string; data: Buffer }[], targetName: string, transform: (xml: string) => string) {
  return files.map((file) =>
    file.name.toLowerCase() === targetName.toLowerCase()
      ? { ...file, data: Buffer.from(transform(file.data.toString("utf8"))) }
      : file,
  );
}

function withDocumentBodyPrefix(fragment: string): Buffer {
  const base = unzipOffice(wordTemplateFixture());
  return zip(replacePart(base, "word/document.xml", (xml) => xml.replace("<w:body>", `<w:body>${fragment}`)));
}

test("R11-SEC-01: Percent-encodierte ZIP-Namen umgehen weder xmlFiles- noch Makro-/ActiveX-/Embeddings-Prüfungen", () => {
  const base = unzipOffice(wordTemplateFixture());

  // 1) Percent-encodierte .rels-Endung mit externer Vorlagen-Relationship
  const badRels = zip([
    ...base,
    {
      name: "word/_rels/settings.xml.%72els",
      data: Buffer.from(
        `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="${REL_NS}"><Relationship Id="rId9" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/attachedTemplate" Target="https://evil.example/a.dotm" TargetMode="External"/></Relationships>`,
      ),
    },
  ]);
  assert.throws(() => inspectWordTemplate(badRels), /Vorlage|Inhalte|Struktur/i);

  // 2) Percent-encodierte .xml-Endung mit DDEAUTO-Feld
  const badHeader = zip([
    ...base,
    {
      name: "word/header2.%78ml",
      data: Buffer.from(
        `<?xml version="1.0" encoding="UTF-8"?><w:hdr xmlns:w="${WORD_NS}"><w:p><w:fldSimple w:instr="DDEAUTO cmd /c calc"/></w:p></w:hdr>`,
      ),
    },
  ]);
  assert.throws(() => inspectWordTemplate(badHeader), /Vorlage|Inhalte|Struktur/i);

  // 3) Percent-encodierte Makro-, Embeddings- und ActiveX-Pfade
  for (const name of ["word/vba%50roject.bin", "word/%65mbeddings/oleObject1.bin", "word/%61ctiveX/activeX1.xml"]) {
    assert.throws(
      () => inspectWordTemplate(zip([...base, { name, data: Buffer.from("payload") }])),
      /Makros|ActiveX|Objekte|Struktur/i,
      name,
    );
  }

  // 4) Percent-encodierte Pfadtrenner (%2f) werden abgewiesen
  assert.throws(
    () => inspectWordTemplate(zip([...base, { name: "word/media%2fimage1.png", data: Buffer.from("x") }])),
    /Struktur/i,
  );
});

test("R11-SEC-02: Überlappende ZIP-Local-Entry-Bereiche werden vor Dekompression abgelehnt", () => {
  // Handgefertigtes ZIP mit zwei Central-Directory-Einträgen, deren Local-Ranges sich überlappen
  // (Eintrag 1 deklariert eine compressed-Länge, die den Local Header von Eintrag 2 überdeckt).
  const payload1 = deflateRawSync(Buffer.from("hello"));
  const payload2 = deflateRawSync(Buffer.from("world"));
  const name1 = Buffer.from("a.txt", "utf8");
  const name2 = Buffer.from("b.txt", "utf8");

  const makeLocal = (name: Buffer, comp: Buffer, raw: Buffer) => {
    const hdr = Buffer.alloc(30);
    hdr.writeUInt32LE(0x04034b50, 0);
    hdr.writeUInt16LE(20, 4);
    hdr.writeUInt16LE(0x0800, 6);
    hdr.writeUInt16LE(8, 8);
    hdr.writeUInt32LE(crc32(raw), 14);
    hdr.writeUInt32LE(comp.length, 18);
    hdr.writeUInt32LE(raw.length, 22);
    hdr.writeUInt16LE(name.length, 26);
    return Buffer.concat([hdr, name, comp]);
  };

  const entry1 = makeLocal(name1, payload1, Buffer.from("hello"));
  const entry2 = makeLocal(name2, payload2, Buffer.from("world"));
  const local2Offset = entry1.length;

  const makeCd = (name: Buffer, compLen: number, raw: Buffer, localOffset: number) => {
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0x0800, 8);
    cd.writeUInt16LE(8, 10);
    cd.writeUInt32LE(crc32(raw), 16);
    cd.writeUInt32LE(compLen, 20);
    cd.writeUInt32LE(raw.length, 24);
    cd.writeUInt16LE(name.length, 28);
    cd.writeUInt32LE(localOffset, 42);
    return Buffer.concat([cd, name]);
  };

  // Eintrag 1 überlappt in den Bereich von Eintrag 2 (+10 Bytes)
  const cd1 = makeCd(name1, payload1.length + 10, Buffer.from("hello"), 0);
  const cd2 = makeCd(name2, payload2.length, Buffer.from("world"), local2Offset);
  const cdBuf = Buffer.concat([cd1, cd2]);
  const cdOffset = entry1.length + entry2.length;

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(2, 8);
  eocd.writeUInt16LE(2, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(cdOffset, 16);

  const overlapping = Buffer.concat([entry1, entry2, cdBuf, eocd]);
  assert.throws(() => unzipOffice(overlapping), /Invalid or unsupported Office ZIP/);
});

test("R11-SEC-03: Ungetrimmte Relationship-Attribute, unbekannter TargetMode und ActiveX/VBA-Rel-Typen werden blockiert", () => {
  const base = unzipOffice(wordTemplateFixture());
  const withRel = (relTag: string) =>
    zip(replacePart(base, "word/_rels/document.xml.rels", (xml) => xml.replace("</Relationships>", `${relTag}</Relationships>`)));

  const cases = [
    '<Relationship Id="rId90" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/attachedTemplate" Target=" https://evil.example/t.dotm" TargetMode=" External "/>',
    '<Relationship Id="rId91" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target=" javascript:alert(1)" TargetMode="External"/>',
    '<Relationship Id="rId92" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/oleObject " Target="embeddings/x.bin"/>',
    '<Relationship Id="rId93" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://example.org" TargetMode="Remote"/>',
    '<Relationship Id="rId94" Type="http://schemas.microsoft.com/office/2006/relationships/activeXControl" Target="activeX/a.xml"/>',
    '<Relationship Id="rId95" Type="http://schemas.microsoft.com/office/2006/relationships/wordVbaData" Target="vbaData.xml"/>',
    '<Relationship Id="rId96" Type="http://schemas.microsoft.com/office/2006/relationships/attachedToolbars" Target="toolbars.bin"/>',
    '<Relationship Id="rId97" Type="http://schemas.microsoft.com/office/2006/relationships/keyMapCustomizations" Target="keyMap.xml"/>',
    '<Relationship Id="rId98" Type="http://schemas.microsoft.com/office/2011/relationships/webextension" Target="webextensions/w.xml"/>',
  ];
  for (const relTag of cases) {
    assert.throws(() => inspectWordTemplate(withRel(relTag)), /Vorlage|Inhalte/i, relTag);
  }
});

test("R11-SEC-04: <w:sdt> innerhalb einer offenen Feldanweisung wird geblockt, außerhalb erlaubt", () => {
  assert.throws(
    () =>
      inspectWordTemplate(
        withDocumentBodyPrefix(
          `<w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText>DD</w:instrText></w:r><w:sdt><w:sdtContent><w:r><w:fldChar w:fldCharType="separate"/></w:r></w:sdtContent></w:sdt><w:r><w:instrText>EAUTO calc</w:instrText></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>`,
        ),
      ),
    /Vorlage|Inhalte/i,
  );
  // Außerhalb offener Feldanweisungen bleibt <w:sdt> erlaubt
  assert.doesNotThrow(() =>
    inspectWordTemplate(
      withDocumentBodyPrefix(
        `<w:sdt><w:sdtPr><w:alias w:val="Ort"/><w:text/></w:sdtPr><w:sdtContent><w:p><w:r><w:t>Raum 1</w:t></w:r></w:p></w:sdtContent></w:sdt>`,
      ),
    ),
  );
});

test("R11-BUG-01: Self-closing <Relationships/> erweitert sauber; fehlende/kaputte Kern-Parts scheitern bereits bei inspectWordTemplate", () => {
  const base = unzipOffice(wordTemplateFixture());
  const selfClosingRels = zip(
    replacePart(base, "word/_rels/document.xml.rels", () => `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="${REL_NS}"/>`),
  );
  const info = inspectWordTemplate(selfClosingRels);
  const out = buildWordFromTemplate(selfClosingRels, info.configuration, {
    topics: [{ id: 1, parentId: null, section: "public", number: "1", title: "Link-TOP", lines: [{ text: "Karte", href: "https://example.org/card/1" }] }],
    settings: DEFAULT_SETTINGS,
    values: {},
  });
  const relXml = unzipOffice(out).find((f) => f.name.toLowerCase() === "word/_rels/document.xml.rels")!.data.toString("utf8");
  assert.ok(relXml.includes("relationships/numbering"), "numbering-Beziehung muss angehängt werden");
  assert.ok(relXml.includes("relationships/settings"), "settings-Beziehung muss angehängt werden");
  assert.ok(relXml.includes("https://example.org/card/1"), "Kartenlink-Beziehung muss angehängt werden");

  // Fehlende document.xml.rels schlägt schon bei inspectWordTemplate fehl
  const missingRels = zip(base.filter((f) => f.name.toLowerCase() !== "word/_rels/document.xml.rels"));
  assert.throws(() => inspectWordTemplate(missingRels), /Vorlagenbestandteil fehlt/i);

  // Falsches Root-Element in word/settings.xml schlägt schon bei inspectWordTemplate fehl
  const wrongSettings = zip(
    base.some((f) => f.name.toLowerCase() === "word/settings.xml")
      ? replacePart(base, "word/settings.xml", () => `<?xml version="1.0"?><w:wrong xmlns:w="${WORD_NS}"/>`)
      : [...base, { name: "word/settings.xml", data: Buffer.from(`<?xml version="1.0"?><w:wrong xmlns:w="${WORD_NS}"/>`) }],
  );
  assert.throws(() => inspectWordTemplate(wrongSettings), /Struktur/i);
});

test("R11-BUG-02: XML-Kommentare, >-Zeichen in Attributen, Präfix mit Bindestrich und umgebundenes xmlns:w werden sauber behandelt", () => {
  const base = unzipOffice(wordTemplateFixture({ placeholder: true }));
  // 1) XML-Kommentare + Präfix `w-1:` + Attribut mit `>` + Kommentar vor </w:settings>
  const settingsWithComment = `<?xml version="1.0"?><w:settings xmlns:w="${WORD_NS}"><!-- </w:settings> --></w:settings>`;
  const trickyBase = base.map((file) => {
    if (file.name === "word/document.xml") {
      const xml = file.data
        .toString("utf8")
        .replace(/<w:document\b[^>]*>/, `<!-- <w:document> --><w-1:document xmlns:w-1="${WORD_NS}">`)
        .replace(/<\/w:document>/, "</w-1:document>")
        .replace(/<(\/?)w:/g, "<$1w-1:")
        .replace(/ w:/g, " w-1:")
        .replace("<w-1:t>{{ORT}}</w-1:t>", '<w-1:t xml:space="preserve" w-1:note="a>b">{{SITZUNGSTITEL}}</w-1:t>');
      return { ...file, data: Buffer.from(xml) };
    }
    if (file.name === "word/_rels/document.xml.rels") {
      return { ...file, data: Buffer.from(file.data.toString("utf8").replace("</Relationships>", "<!-- </Relationships> --></Relationships>")) };
    }
    if (file.name.toLowerCase() === "word/settings.xml") {
      return { ...file, data: Buffer.from(settingsWithComment) };
    }
    return file;
  });
  const tricky = zip(
    trickyBase.some((f) => f.name.toLowerCase() === "word/settings.xml")
      ? trickyBase
      : [...trickyBase, { name: "word/settings.xml", data: Buffer.from(settingsWithComment) }],
  );
  const info = inspectWordTemplate(tricky);
  const out = buildWordFromTemplate(tricky, info.configuration, {
    topics: [{ id: 1, parentId: null, section: "public", number: "1", title: "TOP 1", lines: [{ text: "Link", href: "https://example.org/1" }] }],
    settings: DEFAULT_SETTINGS,
    values: { SITZUNGSTITEL: "Jahreshauptversammlung" },
  });
  const outFiles = unzipOffice(out);
  const docXml = outFiles.find((f) => f.name === "word/document.xml")!.data.toString("utf8");
  assert.ok(docXml.includes("Jahreshauptversammlung"), "Platzhalter trotz `>` im Attribut ersetzt");
  assert.ok(!docXml.includes("{{SITZUNGSTITEL}}"));
  assert.ok(docXml.includes('w-1:note="a>b"'), "Attribut mit `>` bleibt unbeschädigt");
  const settingsXml = outFiles.find((f) => f.name === "word/settings.xml")!.data.toString("utf8");
  assert.ok(settingsXml.includes('<w:updateFields w:val="false"/><!-- </w:settings> -->') === false && settingsXml.includes('<w:updateFields w:val="false"/></w:settings>'));

  // 2) Umgebundenes xmlns:w auf fremden Namespace wird sofort abgelehnt
  const reboundW = zip(
    replacePart(base, "word/document.xml", (xml) =>
      xml
        .replace(/<w:document\b[^>]*>/, `<d:document xmlns:d="${WORD_NS}" xmlns:w="urn:not-word">`)
        .replace(/<\/w:document>/, "</d:document>")
        .replace(/<(\/?)w:/g, "<$1d:")
        .replace(/ w:/g, " d:"),
    ),
  );
  assert.throws(() => inspectWordTemplate(reboundW), /Word-Format|DOCX/i);
});

test("R11-BUG-03: Nicht-numerische/extreme abstractNumId, numId und bookmarkStart-IDs erzeugen valide eindeutige 32-Bit-IDs", () => {
  const base = unzipOffice(wordTemplateFixture({ numbering: true }));
  const brokenIds = zip(
    base.map((file) => {
      if (file.name === "word/numbering.xml") {
        return {
          ...file,
          data: Buffer.from(
            file.data
              .toString("utf8")
              .replace('abstractNumId="0"', 'abstractNumId="abc"')
              .replace('numId="1"', 'numId="xyz"'),
          ),
        };
      }
      if (file.name === "word/document.xml") {
        return {
          ...file,
          data: Buffer.from(
            file.data
              .toString("utf8")
              .replace(
                "<w:body>",
                '<w:body><w:p><w:bookmarkStart w:id="1e309" w:name="Orlina1_TOP1"/><w:bookmarkStart w:id="2147483647" w:name="MaxBm"/><w:r><w:t>x</w:t></w:r><w:bookmarkEnd w:id="1e309"/><w:bookmarkEnd w:id="2147483647"/></w:p>',
              ),
          ),
        };
      }
      return file;
    }),
  );
  const info = inspectWordTemplate(brokenIds);
  const out = buildWordFromTemplate(brokenIds, info.configuration, {
    topics: DEFAULT_TOPICS,
    settings: DEFAULT_SETTINGS,
    values: {},
  });
  const outFiles = unzipOffice(out);
  const numXml = outFiles.find((f) => f.name === "word/numbering.xml")!.data.toString("utf8");
  const docXml = outFiles.find((f) => f.name === "word/document.xml")!.data.toString("utf8");
  assert.ok(!numXml.includes("NaN") && !numXml.includes("Infinity"), "numbering.xml darf kein NaN/Infinity enthalten");
  assert.ok(!docXml.includes("NaN") && !docXml.includes("Infinity"), "document.xml darf kein NaN/Infinity enthalten");
  assert.ok(!docXml.includes('w:id="2147483648"'), "Bookmark-ID darf 32-Bit-Grenze nicht überschreiten");
  assert.equal((docXml.match(/w:name="Orlina1_TOP1"/g) ?? []).length, 1, "Bestehender Bookmark-Name darf nicht kollidieren");
});

test("R11-BUG-04: Verschachtelte Metadaten-<w:sdt> und Sitzungstitel {{TAGESORDNUNG}} crashen den Export nicht", () => {
  const base = unzipOffice(wordTemplateFixture({ placeholder: true }));
  const nestedAndTitle = zip(
    replacePart(base, "word/document.xml", (xml) =>
      xml.replace(
        "<w:body>",
        `<w:body><w:p><w:r><w:t>{{SITZUNGSTITEL}}</w:t></w:r></w:p>` +
          `<w:sdt><w:sdtPr><w:alias w:val="Ort"/><w:text/><w:showingPlcHdr/></w:sdtPr><w:sdtContent>` +
          `<w:sdt><w:sdtPr><w:alias w:val="Datum"/><w:text/></w:sdtPr><w:sdtContent><w:p><w:r><w:rPr><w:rStyle w:val="PlaceholderText"/></w:rPr><w:t>Platzhalter</w:t></w:r></w:p></w:sdtContent></w:sdt>` +
          `</w:sdtContent></w:sdt>`,
      ),
    ),
  );
  const info = inspectWordTemplate(nestedAndTitle);
  assert.equal(info.configuration.insertion, "placeholder");
  const out = buildWordFromTemplate(nestedAndTitle, info.configuration, {
    topics: DEFAULT_TOPICS,
    settings: DEFAULT_SETTINGS,
    values: { SITZUNGSTITEL: "{{TAGESORDNUNG}}", ORT: "Sitzungssaal", DATUM: "01.01.2027" },
  });
  const docXml = unzipOffice(out).find((f) => f.name === "word/document.xml")!.data.toString("utf8");
  assert.ok(docXml.includes("Sitzungssaal"), "Äußeres SDT befüllt");
  assert.ok(docXml.includes("<w:t>{{TAGESORDNUNG}}</w:t>") || docXml.includes(">>{{TAGESORDNUNG}}") || docXml.includes("{{TAGESORDNUNG}}</w:t>"), "Sitzungstitel {{TAGESORDNUNG}} bleibt erhalten");
  assert.ok(docXml.includes("Begrüßung"), "Originaler Platzhalterabsatz wurde durch TOPs ersetzt");
});

test("R11-BUG-05: Über mehrere <w:instrText>-Runs gesplittetes TOC wird ersetzt, Abbildungsverzeichnis (\\c) bleibt erhalten", () => {
  const base = unzipOffice(wordTemplateFixture({ placeholder: true }));
  const splitToc = zip(
    replacePart(base, "word/document.xml", (xml) =>
      xml.replace(
        "<w:body>",
        `<w:body>` +
          `<w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> TOC </w:instrText></w:r><w:r><w:instrText xml:space="preserve">\\o "1-2" \\h </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>VERALTETER MUSTER-TOP</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>` +
          `<w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> TOC </w:instrText></w:r><w:r><w:instrText xml:space="preserve">\\c "Abbildung" </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>ABBILDUNG 1 BLEIBT</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>`,
      ),
    ),
  );
  const info = inspectWordTemplate(splitToc);
  const out = buildWordFromTemplate(splitToc, info.configuration, {
    topics: DEFAULT_TOPICS,
    settings: DEFAULT_SETTINGS,
    values: {},
  });
  const docXml = unzipOffice(out).find((f) => f.name === "word/document.xml")!.data.toString("utf8");
  assert.ok(!docXml.includes("VERALTETER MUSTER-TOP"), "Aufgespaltenes Inhaltsverzeichnis muss ersetzt werden");
  assert.ok(docXml.includes("1 Begrüßung"), "Aktuelle TOPs müssen im TOC-Cache stehen");
  assert.ok(docXml.includes("ABBILDUNG 1 BLEIBT"), "Aufgespaltenes Abbildungsverzeichnis (\\c) darf nicht überschrieben werden");
});
