// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
// Regressionstests für Befunde aus Security-, Technik- und UI-Audit (Runde 3, 2026-12-29).
import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import forge from "node-forge";
import { PDFDocument, PDFName, PDFString } from "pdf-lib";
import { inspectWordTemplate } from "../lib/meetings/word-template";
import { unzipOffice, zip } from "../lib/zip";
import { wordTemplateFixture } from "./word-template-fixture";
import { signPdf, signPdfIncremental } from "../lib/sign";
import { appendPdfRevision } from "../lib/pdf-incremental";
import { typeLabel, unitLabel, paymentLabel, vatLabel, taxPointLabel, noteParts } from "../lib/e-invoice/codes";
import { decodeXml, EInvoiceError } from "../lib/e-invoice/xml";
import { CertError, MAX_CERT_PASSPHRASE_LENGTH, openP12 } from "../lib/cert";

function makeTestP12(passphrase = "test-pass"): Buffer {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  const key = forge.pki.privateKeyFromPem(privateKey);
  const cert = forge.pki.createCertificate();
  cert.publicKey = forge.pki.publicKeyFromPem(publicKey);
  cert.serialNumber = `01${randomBytes(8).toString("hex")}`;
  cert.validity.notBefore = new Date(Date.now() - 60_000);
  cert.validity.notAfter = new Date(Date.now() + 86_400_000);
  const attrs = [{ name: "commonName", value: "Audit Test Signer" }];
  cert.setSubject(attrs);
  cert.setIssuer(attrs);
  cert.sign(key, forge.md.sha256.create());
  const p12Asn1 = forge.pkcs12.toPkcs12Asn1(key, [cert], passphrase, { algorithm: "3des" });
  return Buffer.from(forge.asn1.toDer(p12Asn1).getBytes(), "binary");
}

test("R3-SEC-01: Word-HYPERLINK-Parser hat kein ReDoS und unterstützt \\* MERGEFORMAT sicher", () => {
  const base = unzipOffice(wordTemplateFixture());
  const withInstr = (instr: string) =>
    zip(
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

  // Pathologisches Muster mit 120 Backslashes darf nicht exponentiell backtracken (< 200 ms).
  const evil = `HYPERLINK "${"\\".repeat(120)}`;
  const t0 = performance.now();
  assert.throws(() => inspectWordTemplate(withInstr(evil)), /Vorlage|Inhalte/i);
  const elapsed = performance.now() - t0;
  assert.ok(elapsed < 200, `Erwartet < 200ms statt ${elapsed.toFixed(1)}ms`);

  // Standard-Word-Formatierungsschalter \* MERGEFORMAT ist erlaubt, manipulierte Ziele nicht.
  assert.doesNotThrow(() => inspectWordTemplate(withInstr('HYPERLINK "https://example.org" \\* MERGEFORMAT')));
  assert.throws(() => inspectWordTemplate(withInstr('HYPERLINK "https://example.org" \\* "javascript:alert(1)"')));
});

test("R3-SEC-03: PDF-Signierung ignoriert fremde /ByteRange-Platzhalter im Dokument", async () => {
  const p12 = makeTestP12("secret");
  const doc = await PDFDocument.create();
  const page = doc.addPage([400, 400]);
  page.drawText("Antrag", { x: 20, y: 350, size: 12 });
  // Eingeschleuste Fake-ByteRange-Sequenz als Klartext-PDFString im Dokument-Katalog!
  const decoy = "/ByteRange [ 0 /********** /********** /********** ] /Contents <0000>";
  doc.catalog.set(PDFName.of("FakeDecoy"), PDFString.of(decoy));
  const base = Buffer.from(await doc.save({ useObjectStreams: false }));
  assert.ok(base.includes(Buffer.from(decoy, "latin1")), "Decoy muss im Klartext im PDF stehen");

  // Erstsignatur darf weder abbrechen noch die Fake-ByteRange überschreiben.
  const first = await signPdf(base, {
    p12,
    passphrase: "secret",
    signerName: "Audit Signer 1",
    dateLabel: "29.12.2026",
    reason: "Erste Unterschrift",
  });
  assert.ok(first.includes(Buffer.from(decoy, "latin1")), "Dokumenttext mit Fake-ByteRange bleibt unberührt");
  const reloaded1 = await PDFDocument.load(first);
  assert.equal(reloaded1.getPageCount(), 1);
  assert.equal((reloaded1.catalog.get(PDFName.of("FakeDecoy")) as PDFString).decodeText(), decoy);

  // Zweite inkrementelle Signatur auf demselben PDF mit Fake-ByteRange funktioniert ebenfalls.
  const second = await signPdfIncremental(first, {
    p12,
    passphrase: "secret",
    signerName: "Audit Signer 2",
    dateLabel: "29.12.2026",
    reason: "Zweite Unterschrift",
  });
  assert.ok(second.subarray(0, first.length).equals(first), "Signierter Präfix bleibt byte-identisch");
  const reloaded2 = await PDFDocument.load(second);
  assert.equal(reloaded2.getPageCount(), 1);

  // Zertifizierungssignatur (DocMDP P=1) auf PDF mit Fake-ByteRange funktioniert ebenfalls.
  const certified = await signPdf(base, {
    p12,
    passphrase: "secret",
    signerName: "Orlina Siegel",
    dateLabel: "29.12.2026",
    certify: 1,
  });
  assert.ok(certified.includes(Buffer.from(decoy, "latin1")), "Decoy bleibt auch bei DocMDP unberührt");
  const reloadedCert = await PDFDocument.load(certified);
  assert.ok(reloadedCert.catalog.has(PDFName.of("Perms")));
});

test("R3-BUG-01: appendPdfRevision hasht große PDFRawStreams ohne O(n)-Stringkonkatenation", async () => {
  const doc = await PDFDocument.create();
  doc.addPage([200, 200]);
  // 4 MiB unkomprimierter Binärstrom im PDF
  const bigStream = doc.context.stream(randomBytes(4 * 1024 * 1024));
  const bigRef = doc.context.register(bigStream);
  doc.catalog.set(PDFName.of("AuditBlob"), bigRef);
  const base = Buffer.from(await doc.save({ useObjectStreams: false }));

  const t0 = performance.now();
  const updated = await appendPdfRevision(base, async (d) => {
    d.catalog.set(PDFName.of("AuditTag"), PDFString.of("ok"));
  });
  const elapsed = performance.now() - t0;
  assert.ok(elapsed < 2000, `Erwartet < 2000ms statt ${elapsed.toFixed(1)}ms`);
  // Der unveränderte 4-MiB-Stream darf nicht noch einmal in das inkrementelle Update kopiert worden sein.
  assert.ok(updated.length - base.length < 32_768, `Inkrementelles Update zu groß: +${updated.length - base.length} Bytes`);
});

test("R3-SEC-12: E-Rechnungs-Lookups sind gegen Prototype-Schlüssel gehärtet und .p12-Passwörter begrenzt", () => {
  assert.equal(typeLabel("constructor"), "Dokumentart constructor");
  assert.equal(unitLabel("toString"), "toString");
  assert.equal(paymentLabel("valueOf"), "valueOf");
  assert.equal(vatLabel("__proto__"), "__proto__");
  assert.equal(taxPointLabel("constructor"), "constructor");
  assert.deepEqual(noteParts("toString", "Hinweis"), { label: "toString", text: "Hinweis" });

  assert.throws(
    () => decodeXml(Buffer.from('<?xml version="1.0" encoding="constructor"?><r/>', "utf8")),
    EInvoiceError,
  );
  assert.throws(
    () => openP12(Buffer.from("dummy"), "x".repeat(MAX_CERT_PASSPHRASE_LENGTH + 1)),
    CertError,
  );
});
