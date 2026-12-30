// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
// Regressionstests (Unit) für Befunde aus Security-, Technik- und UI-Audit (Runde 4, 2026-12-29).
import { test } from "node:test";
import assert from "node:assert/strict";
import { inspectWordTemplate } from "../lib/meetings/word-template";
import { unzipOffice, zip } from "../lib/zip";
import { wordTemplateFixture } from "./word-template-fixture";

function withDocumentBodyPrefix(fragment: string): Buffer {
  const base = unzipOffice(wordTemplateFixture());
  return zip(
    base.map((f) =>
      f.name === "word/document.xml"
        ? {
            ...f,
            data: Buffer.from(
              f.data.toString("utf8").replace("<w:body>", `<w:body>${fragment}`),
            ),
          }
        : f,
    ),
  );
}

test("R4-SEC-01: Word-HYPERLINK-Parser lehnt Single-Quote-Tarnung und eingebettete doppelte Anführungszeichen ab", () => {
  const withInstr = (instr: string) =>
    withDocumentBodyPrefix(`<w:p><w:r><w:instrText>${instr}</w:instrText></w:r></w:p>`);

  for (const dangerous of [
    `HYPERLINK \\l 'bm "file://evil.example/share/x.docx" \\o '`,
    `HYPERLINK 'https://safe.example' "file:///etc/passwd"`,
    `HYPERLINK foo"file:///etc/passwd"`,
  ]) {
    assert.throws(
      () => inspectWordTemplate(withInstr(dangerous)),
      /Verknüpfung|Feldfunktion|Vorlage/i,
      `erwartet geblockt: ${dangerous}`,
    );
  }
});

test("R4-SEC-02: Verschachtelte fldChar in offenen Instruktionen werden geblockt, TOC-Ergebnis-PAGEREF bleibt erlaubt", () => {
  // Angriff: { DD{ QUOTE "EAUTO" } ... } — verschachteltes begin VOR separate
  const nestedInInstr = withDocumentBodyPrefix(
    `<w:p>` +
      `<w:r><w:fldChar w:fldCharType="begin"/></w:r>` +
      `<w:r><w:instrText>DD</w:instrText></w:r>` +
      `<w:r><w:fldChar w:fldCharType="begin"/></w:r>` +
      `<w:r><w:instrText>QUOTE "EAUTO"</w:instrText></w:r>` +
      `<w:r><w:fldChar w:fldCharType="end"/></w:r>` +
      `<w:r><w:instrText> calc.exe</w:instrText></w:r>` +
      `<w:r><w:fldChar w:fldCharType="separate"/></w:r>` +
      `<w:r><w:t>x</w:t></w:r>` +
      `<w:r><w:fldChar w:fldCharType="end"/></w:r>` +
      `</w:p>`,
  );
  assert.throws(() => inspectWordTemplate(nestedInInstr), /Feldfunktion|Vorlage|Inhalte/i);

  // Angriff: HYPERLINK mit verschachteltem QUOTE für Ziel-URL
  const nestedHyperlink = withDocumentBodyPrefix(
    `<w:p>` +
      `<w:r><w:fldChar w:fldCharType="begin"/></w:r>` +
      `<w:r><w:instrText>HYPERLINK </w:instrText></w:r>` +
      `<w:r><w:fldChar w:fldCharType="begin"/></w:r>` +
      `<w:r><w:instrText>QUOTE "file:///etc/passwd"</w:instrText></w:r>` +
      `<w:r><w:fldChar w:fldCharType="end"/></w:r>` +
      `<w:r><w:fldChar w:fldCharType="separate"/></w:r>` +
      `<w:r><w:t>Link</w:t></w:r>` +
      `<w:r><w:fldChar w:fldCharType="end"/></w:r>` +
      `</w:p>`,
  );
  assert.throws(() => inspectWordTemplate(nestedHyperlink), /Feldfunktion|Vorlage|Inhalte/i);

  // Legitim: TOC-Feld mit PAGEREF im Ergebnis (NACH separate)
  const validTocWithPageref = withDocumentBodyPrefix(
    `<w:p>` +
      `<w:r><w:fldChar w:fldCharType="begin"/></w:r>` +
      `<w:r><w:instrText>TOC \\o "1-3" \\h \\z \\u</w:instrText></w:r>` +
      `<w:r><w:fldChar w:fldCharType="separate"/></w:r>` +
      `<w:r><w:t>Abschnitt 1 </w:t></w:r>` +
      `<w:r><w:fldChar w:fldCharType="begin"/></w:r>` +
      `<w:r><w:instrText>PAGEREF _Toc123 \\h</w:instrText></w:r>` +
      `<w:r><w:fldChar w:fldCharType="separate"/></w:r>` +
      `<w:r><w:t>1</w:t></w:r>` +
      `<w:r><w:fldChar w:fldCharType="end"/></w:r>` +
      `<w:r><w:fldChar w:fldCharType="end"/></w:r>` +
      `</w:p>`,
  );
  assert.doesNotThrow(() => inspectWordTemplate(validTocWithPageref));
});
