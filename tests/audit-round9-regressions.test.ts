// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
// Regressionstests (Unit) für Befunde aus Security-, Technik- und UI-Audit (Runde 9, 2026-12-29).
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildWordFromTemplate, inspectWordTemplate } from "../lib/meetings/word-template";
import { unzipOffice, zip } from "../lib/zip";
import { wordTemplateFixture } from "./word-template-fixture";

function withDocumentBodyPrefix(fragment: string, extraAttrs = ""): Buffer {
  const base = unzipOffice(wordTemplateFixture());
  return zip(
    base.map((f) => {
      if (f.name !== "word/document.xml") return f;
      let xml = f.data.toString("utf8");
      if (extraAttrs) xml = xml.replace("<w:document ", `<w:document ${extraAttrs} `);
      xml = xml.replace("<w:body>", `<w:body>${fragment}`);
      return { ...f, data: Buffer.from(xml) };
    }),
  );
}

test("R9-SEC-01: Case-kollidierende ZIP-Einträge ([content_types].xml, word/Settings.xml) und leere Pfadsegmente werden in unzipOffice abgelehnt", () => {
  const base = unzipOffice(wordTemplateFixture());
  const caseDupCt = zip([
    { name: "[content_types].xml", data: base.find((f) => f.name === "[Content_Types].xml")!.data },
    ...base,
  ]);
  assert.throws(() => unzipOffice(caseDupCt), /Invalid or unsupported Office ZIP/i);
  assert.throws(() => inspectWordTemplate(caseDupCt), /Invalid or unsupported Office ZIP/i);

  const caseDupSettings = zip([
    ...base,
    { name: "word/Settings.xml", data: Buffer.from('<w:settings xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:updateFields w:val="true"/></w:settings>') },
  ]);
  assert.throws(() => unzipOffice(caseDupSettings), /Invalid or unsupported Office ZIP/i);

  const emptySeg = zip([...base, { name: "word//extra.xml", data: Buffer.from("<r/>") }]);
  assert.throws(() => unzipOffice(emptySeg), /Invalid or unsupported Office ZIP/i);
});

test("R9-SEC-02: OOXML-Kontext-Zustandsmaschine blockiert fehlplatzierte Container (<w:r><w:r>, <w:p><w:hdr>, <w:sdt><w:r>, <w:p><w:p>, <w:p><w:tbl><w:r>)", () => {
  for (const xml of [
    // Verschachteltes <w:r>
    `<w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText>DD</w:instrText></w:r><w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r></w:r><w:r><w:instrText>EAUTO calc.exe</w:instrText></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>`,
    // Part-Root in <w:p>
    `<w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText>DD</w:instrText></w:r><w:hdr><w:p><w:r><w:fldChar w:fldCharType="separate"/></w:r></w:p></w:hdr><w:r><w:instrText>EAUTO calc.exe</w:instrText></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>`,
    // <w:r> direkt in <w:sdt> ohne <w:sdtContent>
    `<w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText>DD</w:instrText></w:r><w:sdt><w:r><w:fldChar w:fldCharType="separate"/></w:r></w:sdt><w:r><w:instrText>EAUTO calc.exe</w:instrText></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>`,
    // Verschachteltes <w:p> in <w:p>
    `<w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText>DD</w:instrText></w:r><w:p><w:r><w:fldChar w:fldCharType="separate"/></w:r></w:p><w:r><w:instrText>EAUTO calc.exe</w:instrText></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>`,
    // <w:tbl><w:r> in <w:p>
    `<w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText>DD</w:instrText></w:r><w:tbl><w:r><w:fldChar w:fldCharType="separate"/></w:r></w:tbl><w:r><w:instrText>EAUTO calc.exe</w:instrText></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>`,
  ]) {
    assert.throws(() => inspectWordTemplate(withDocumentBodyPrefix(xml)), /Vorlage|Inhalte/i, `erwartet geblockt: ${xml}`);
  }
});

test("R9-BUG-01: Nachverfolgt gelöschte Textboxen ohne Felder (<w:del>...<w:txbxContent>) sind erlaubt, mit Feld weiterhin geblockt", () => {
  const nsAttrs = `xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" xmlns:v="urn:schemas-microsoft-com:vml"`;
  const deletedTextboxNoField = withDocumentBodyPrefix(
    `<w:p><w:del w:id="1" w:author="a"><w:r><mc:AlternateContent>` +
      `<mc:Choice Requires="v"><w:pict><v:rect><v:textbox><w:txbxContent><w:p><w:r><w:t>Gelöschter Text</w:t></w:r></w:p></w:txbxContent></v:textbox></v:rect></w:pict></mc:Choice>` +
      `<mc:Fallback><w:t>alt</w:t></mc:Fallback>` +
      `</mc:AlternateContent></w:r></w:del></w:p>`,
    nsAttrs,
  );
  assert.doesNotThrow(() => inspectWordTemplate(deletedTextboxNoField));

  const deletedTextboxWithField = withDocumentBodyPrefix(
    `<w:p><w:del w:id="1" w:author="a"><w:r><w:pict><v:rect><v:textbox><w:txbxContent><w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText>PAGE</w:instrText></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p></w:txbxContent></v:textbox></v:rect></w:pict></w:r></w:del></w:p>`,
    nsAttrs,
  );
  assert.throws(() => inspectWordTemplate(deletedTextboxWithField), /Vorlage|Inhalte/i);
});

test("R9-BUG-02: buildWordFromTemplate verarbeitet gemischte Groß-/Kleinschreibung in [Content_Types].xml (/word/Settings.xml) ohne Absturz", () => {
  const base = unzipOffice(wordTemplateFixture());
  const mixedCase = zip(
    base.map((f) =>
      f.name === "[Content_Types].xml"
        ? { ...f, data: Buffer.from(f.data.toString("utf8").replace('PartName="/word/settings.xml"', 'PartName="/word/Settings.xml"')) }
        : f,
    ),
  );
  const info = inspectWordTemplate(mixedCase);
  const out = buildWordFromTemplate(mixedCase, info.configuration, {
    topics: [],
    settings: { publicNumbering: "arabic", nonPublicNumbering: "roman", firstSection: "public" },
    values: { SITZUNGSTITEL: "Test" },
  });
  assert.ok(out.length > 0);
});
