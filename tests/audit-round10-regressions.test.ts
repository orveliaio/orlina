// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
// Regressionstests (Unit) für Befunde aus Security-, Technik- und UI-Audit (Runde 10, 2026-12-29).
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildWordFromTemplate, inspectWordTemplate } from "../lib/meetings/word-template";
import { unzipOffice, zip } from "../lib/zip";
import { wordTemplateFixture } from "./word-template-fixture";

function withDocumentBodyPrefix(fragment: string): Buffer {
  const base = unzipOffice(wordTemplateFixture());
  return zip(
    base.map((f) =>
      f.name === "word/document.xml"
        ? { ...f, data: Buffer.from(f.data.toString("utf8").replace("<w:body>", `<w:body>${fragment}`)) }
        : f,
    ),
  );
}

test("R10-SEC-01: <w:hyperlink> innerhalb einer offenen Feldanweisung wird geblockt, im TOC-Ergebnis (nach separate) erlaubt", () => {
  // 1) Nested-Field-Result-Injection über <w:hyperlink>
  assert.throws(
    () =>
      inspectWordTemplate(
        withDocumentBodyPrefix(
          `<w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText>DD</w:instrText></w:r><w:hyperlink w:anchor="a"><w:r><w:t>EAUTO calc.exe</w:t></w:r></w:hyperlink><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>`,
        ),
      ),
    /Vorlage|Inhalte/i,
  );

  // 2) Field-Stack-Desync über separate in <w:hyperlink>
  assert.throws(
    () =>
      inspectWordTemplate(
        withDocumentBodyPrefix(
          `<w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText>DD</w:instrText></w:r><w:hyperlink w:anchor="a"><w:r><w:fldChar w:fldCharType="separate"/></w:r></w:hyperlink><w:r><w:instrText>EAUTO calc.exe</w:instrText></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>`,
        ),
      ),
    /Vorlage|Inhalte/i,
  );

  // 3) Legitimer Hyperlink im TOC-Ergebnis (nach separate) bleibt erlaubt
  assert.doesNotThrow(() =>
    inspectWordTemplate(
      withDocumentBodyPrefix(
        `<w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText>TOC \\o "1-2" \\h</w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:hyperlink w:anchor="_Toc1"><w:r><w:t>TOP 1</w:t></w:r></w:hyperlink><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>`,
      ),
    ),
  );
});

test("R10-SEC-02: Schema-ungültiges Block-Level <w:ins><w:p> und <w:moveTo><w:p> wird geblockt, Inline-<w:ins>/<w:moveTo> in <w:p> bleibt erlaubt", () => {
  for (const tag of ["ins", "moveTo"]) {
    assert.throws(
      () =>
        inspectWordTemplate(
          withDocumentBodyPrefix(
            `<w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText>DD</w:instrText></w:r></w:p>` +
              `<w:${tag} w:id="1" w:author="a"><w:p><w:r><w:fldChar w:fldCharType="separate"/></w:r></w:p></w:${tag}>` +
              `<w:p><w:r><w:instrText>EAUTO calc.exe</w:instrText></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>`,
          ),
        ),
      /Vorlage|Inhalte/i,
    );
  }

  // Legitimes Inline-<w:ins> innerhalb <w:p> mit PAGE-Feld bleibt erlaubt
  assert.doesNotThrow(() =>
    inspectWordTemplate(
      withDocumentBodyPrefix(
        `<w:p><w:ins w:id="1" w:author="a"><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText>PAGE</w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>1</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r></w:ins></w:p>`,
      ),
    ),
  );
});

test("R10-BUG-01: numbering() und buildWordFromTemplate erhalten bestehende Definitionen bei gemischt geschriebenem word/Numbering.xml", () => {
  const base = unzipOffice(wordTemplateFixture({ numbering: true }));
  const mixed = zip(
    base.map((f) => {
      if (f.name === "word/numbering.xml") return { ...f, name: "word/Numbering.xml" };
      if (f.name === "[Content_Types].xml") {
        return { ...f, data: Buffer.from(f.data.toString("utf8").replace("/word/numbering.xml", "/word/Numbering.xml")) };
      }
      if (f.name === "word/_rels/document.xml.rels") {
        return { ...f, name: "word/_rels/Document.xml.rels", data: Buffer.from(f.data.toString("utf8").replace("numbering.xml", "Numbering.xml")) };
      }
      return f;
    }),
  );
  const info = inspectWordTemplate(mixed);
  const out = buildWordFromTemplate(mixed, info.configuration, {
    topics: [{ id: 1, parentId: null, section: "public", number: "1", title: "Begrüßung", lines: [] }],
    settings: { publicNumbering: "arabic", nonPublicNumbering: "roman", firstSection: "public" },
    values: { SITZUNGSTITEL: "Test" },
  });
  const outFiles = unzipOffice(out);
  const numPart = outFiles.find((f) => f.name.toLowerCase() === "word/numbering.xml");
  assert.ok(numPart, "word/Numbering.xml muss im Export vorhanden sein");
  const numXml = numPart.data.toString("utf8");
  assert.ok(numXml.includes('abstractNumId="0"'), "bestehendes abstractNumId=0 darf nicht überschrieben werden");
  assert.ok(numXml.includes('w:left="432"'), "bestehende Einzugsdefinition muss erhalten bleiben");
});
