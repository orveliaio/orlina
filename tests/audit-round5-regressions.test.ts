// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
// Regressionstests (Unit) für Befunde aus Security-, Technik- und UI-Audit (Runde 5, 2026-12-29).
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

test("R5-SEC-01: <w:fldSimple> innerhalb einer offenen <w:fldChar>-Feldanweisung wird blockiert, nach separate erlaubt", () => {
  // Angriff: DD + <w:fldSimple w:instr='QUOTE "EAUTO"'/> vor separate
  const nestedSimpleInInstr = withDocumentBodyPrefix(
    `<w:p>` +
      `<w:r><w:fldChar w:fldCharType="begin"/></w:r>` +
      `<w:r><w:instrText>DD</w:instrText></w:r>` +
      `<w:fldSimple w:instr="QUOTE &quot;EAUTO&quot;"><w:r><w:t>EAUTO</w:t></w:r></w:fldSimple>` +
      `<w:r><w:instrText> calc.exe</w:instrText></w:r>` +
      `<w:r><w:fldChar w:fldCharType="end"/></w:r>` +
      `</w:p>`,
  );
  assert.throws(() => inspectWordTemplate(nestedSimpleInInstr), /Feldfunktion|Vorlage|Inhalte/i);

  // Angriff: HYPERLINK + <w:fldSimple w:instr='QUOTE "file:///etc/passwd"'/>
  const nestedSimpleHyperlink = withDocumentBodyPrefix(
    `<w:p>` +
      `<w:r><w:fldChar w:fldCharType="begin"/></w:r>` +
      `<w:r><w:instrText>HYPERLINK </w:instrText></w:r>` +
      `<w:fldSimple w:instr="QUOTE &quot;file:///etc/passwd&quot;"><w:r><w:t>x</w:t></w:r></w:fldSimple>` +
      `<w:r><w:instrText> \\l "bm"</w:instrText></w:r>` +
      `<w:r><w:fldChar w:fldCharType="end"/></w:r>` +
      `</w:p>`,
  );
  assert.throws(() => inspectWordTemplate(nestedSimpleHyperlink), /Feldfunktion|Vorlage|Inhalte/i);

  // Legitim: <w:fldSimple> nach separate im TOC-Ergebnis bleibt erlaubt
  const validSimpleAfterSeparate = withDocumentBodyPrefix(
    `<w:p>` +
      `<w:r><w:fldChar w:fldCharType="begin"/></w:r>` +
      `<w:r><w:instrText>TOC \\o "1-3" \\h</w:instrText></w:r>` +
      `<w:r><w:fldChar w:fldCharType="separate"/></w:r>` +
      `<w:fldSimple w:instr="PAGEREF _Toc1 \\h"><w:r><w:t>1</w:t></w:r></w:fldSimple>` +
      `<w:r><w:fldChar w:fldCharType="end"/></w:r>` +
      `</w:p>`,
  );
  assert.doesNotThrow(() => inspectWordTemplate(validSimpleAfterSeparate));
});
