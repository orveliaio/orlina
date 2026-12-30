// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
// Regressionstests für Befunde aus Security-, Technik- und UI-Audit (Runde 1, 2026-12-29).
import { test } from "node:test";
import assert from "node:assert/strict";
import { PDFDocument, PDFName, PDFString } from "pdf-lib";
import { isPublicHost, isSafeExternalUrl } from "../lib/url-guard";
import { appendPdfRevision } from "../lib/pdf-incremental";
import { buildXlsx } from "../lib/xlsx";
import { unzipOffice, zip } from "../lib/zip";
import { inspectWordTemplate } from "../lib/meetings/word-template";
import { selectReportEntries } from "../lib/reports/period";
import { invoicePayment } from "../lib/e-invoice/payment";
import { wordTemplateFixture } from "./word-template-fixture";

test("R1-SEC-08: url-guard blockt Trailing-Dots, reservierte IPv4/IPv6-Bereiche und nicht-kanonische Adressen", () => {
  for (const host of [
    "localhost.",
    "db.",
    "app.local.",
    "svc.internal.",
    "192.0.2.1",
    "198.18.0.1",
    "198.51.100.5",
    "203.0.113.9",
    "192.0.0.1",
    "0177.0.0.1",
    "2130706433",
    "127.1",
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "0:0:0:0:0:ffff:10.0.0.1",
    "2001:db8::1",
    "2002:7f00:0001::1",
    "2001:0::1",
    "64:ff9b::127.0.0.1",
    "fc00::1",
    "fe80::1",
    "ff02::1",
  ]) {
    assert.equal(isPublicHost(host), false, `erwartet geblockt: ${host}`);
  }
  for (const host of ["example.com", "nextcloud.uni-beispiel.de", "93.184.216.34", "2606:2800:220:1:248:1893:25c8:1946"]) {
    assert.equal(isPublicHost(host), true, `erwartet erlaubt: ${host}`);
  }
  assert.equal(isSafeExternalUrl("https://localhost./remote.php"), false);
  assert.equal(isSafeExternalUrl("https://db./remote.php"), false);
  assert.equal(isSafeExternalUrl("https://[2001:db8::1]/remote.php"), false);
  assert.equal(isSafeExternalUrl("https://nextcloud.example.org/remote.php"), true);
});

test("R1-BUG-03: appendPdfRevision schreibt PDF-1.5-/Type /XRef-Stream bei vorherigem XRef-Stream", async () => {
  const doc = await PDFDocument.create();
  doc.addPage([300, 300]);
  // pdf-lib default (useObjectStreams: true) erzeugt einen PDF-1.5 Cross-Reference Stream.
  const base = Buffer.from(await doc.save({ useObjectStreams: true }));
  assert.ok(!base.toString("latin1").includes("\nxref\n"), "Basis-PDF nutzt XRef-Stream");
  const updated = await appendPdfRevision(base, async (d) => {
    d.catalog.set(PDFName.of("AuditMarker"), PDFString.of("ok"));
  });
  const tail = updated.subarray(base.length).toString("latin1");
  assert.match(tail, /\/Type \/XRef/, "Inkrementelle Revision nutzt XRef-Stream statt klassischer xref-Tabelle");
  assert.ok(!tail.includes("\nxref\n"), "Keine unzulässige Hybrid-xref-Tabelle");
  const reloaded = await PDFDocument.load(updated);
  assert.equal((reloaded.catalog.get(PDFName.of("AuditMarker")) as PDFString).decodeText(), "ok");
});

test("R1-BUG-04: buildXlsx dedupliziert Blattnamen case-insensitiv und bereinigt Rand-Apostrophe", () => {
  const buf = buildXlsx([
    { name: "'Plan'", columns: [{ header: "A" }], rows: [{ cells: ["1"] }] },
    { name: "plan", columns: [{ header: "A" }], rows: [{ cells: ["2"] }] },
    { name: "   ", columns: [{ header: "A" }], rows: [{ cells: ["3"] }] },
    { name: "A".repeat(40), columns: [{ header: "A" }], rows: [{ cells: ["4"] }] },
    { name: "A".repeat(40), columns: [{ header: "A" }], rows: [{ cells: ["5"] }] },
  ]);
  const workbook = unzipOffice(Buffer.from(buf)).find((f) => f.name === "xl/workbook.xml")!.data.toString("utf8");
  const names = [...workbook.matchAll(/<sheet name="([^"]+)"/g)].map((m) => m[1]);
  assert.equal(names.length, 5);
  assert.equal(new Set(names.map((n) => n.toLowerCase())).size, 5, `Eindeutige Blattnamen: ${names.join(", ")}`);
  for (const name of names) {
    assert.ok(name.length >= 1 && name.length <= 31, `Länge ok: ${name}`);
    assert.ok(!name.startsWith("'") && !name.endsWith("'"), `Keine Rand-Apostrophe: ${name}`);
  }
});

test("R1-SEC-11: Word-Vorlagenprüfung erkennt case-variante Content-Types und blockiert IMPORT/RD/EMBED/unsichere HYPERLINK-Felder", () => {
  const base = unzipOffice(wordTemplateFixture());
  const withMacroCase = zip(
    base.map((f) =>
      f.name === "[Content_Types].xml"
        ? {
            ...f,
            data: Buffer.from(
              f.data
                .toString("utf8")
                .replace(
                  "</Types>",
                  '<Override PartName="/Word/Document.XML" ContentType="application/vnd.ms-word.document.macroEnabled.main+xml"/></Types>',
                ),
            ),
          }
        : f,
    ),
  );
  assert.throws(() => inspectWordTemplate(withMacroCase), /Makros|Vorlage|Inhaltstyp/i);

  for (const instr of ['IMPORT "C:\\secret.txt"', 'RD "other.docx"', 'EMBED Excel.Sheet.12', 'HYPERLINK "file:///etc/passwd"']) {
    const injected = zip(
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
    assert.throws(() => inspectWordTemplate(injected), /Verknüpfung|Feldfunktion|Vorlage/i, `erwartet geblockt: ${instr}`);
  }
});

test("R1-BUG-02: Undatierte Korrekturbuchung lässt die bezahlte Vorgängerbuchung im Zeitraum nicht verschwinden", () => {
  const rows = [
    { id: 1, bookingDate: "2026-03-10", createdAt: new Date("2026-03-10T12:00:00Z"), correctsId: null, state: "posted" },
    { id: 2, bookingDate: null, createdAt: new Date("2026-03-15T12:00:00Z"), correctsId: 1, state: "posted" },
  ];
  const march = selectReportEntries(rows, 2026, 3);
  assert.deepEqual(march.effective.map((e) => e.id), [1]);
  assert.deepEqual(march.undated.map((e) => e.id), [2]);
  const year = selectReportEntries(rows, 2026, null);
  assert.deepEqual(year.cumulative.map((e) => e.id), [1]);
});

test("R1-BUG-09: Negative dueCents oder totalCents werden als Gutschrift/Guthaben erkannt statt still verrechnet", () => {
  const base = {
    version: 1 as const,
    format: "XRechnung",
    embedded: false,
    number: "RE-1",
    issueDate: "2026-03-01",
    dueDate: "",
    typeCode: "380",
    seller: "Lieferant",
    sellerTaxId: "",
    buyer: "Käufer",
    payee: "",
    currency: "EUR",
    totalCents: 10000,
    dueCents: 10000,
    credit: false,
    directDebit: false,
    remittance: "RE-1",
    buyerReference: "",
    warnings: [],
    accounts: [{ holder: "Lieferant", iban: "DE89370400440532013000", bic: "" }],
  };
  const negativeDue = invoicePayment([
    base,
    { ...base, number: "RE-2", remittance: "RE-2", totalCents: 5000, dueCents: -2000 },
  ]);
  assert.equal(negativeDue?.transfer, null);
  assert.match(negativeDue?.reason ?? "", /Gutschrift|Guthaben/i);
});
