// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { deflateSync } from "node:zlib";
import forge from "node-forge";
import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFString } from "pdf-lib";
import { applyPdfEdits, readPdfFields } from "../lib/pdf-edit";
import { EncryptedPdfError } from "../lib/pdf-incremental";
import { signPdf } from "../lib/sign";
import { applyEditsAndSign } from "../lib/pdf-apply";
import { isUsableInstructionTemplatePdf } from "../lib/instruction-form";
import type { User } from "../lib/db/schema";
import { contentDisposition } from "../lib/attachments";
import { openForeignPdf } from "../lib/reports/pdf-legacy";
import { assertPdfWithinLimits } from "../lib/pdf-guard";
import { unzipOffice, zip } from "../lib/zip";

function certificate(name: string) {
  const keys = forge.pki.rsa.generateKeyPair(2048), cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey; cert.serialNumber = "01";
  cert.validity.notBefore = new Date(Date.now() - 1000); cert.validity.notAfter = new Date(Date.now() + 86_400_000);
  cert.setSubject([{ name: "commonName", value: name }]); cert.setIssuer(cert.subject.attributes);
  cert.sign(keys.privateKey, forge.md.sha256.create());
  return Buffer.from(forge.asn1.toDer(forge.pkcs12.toPkcs12Asn1(keys.privateKey, [cert], "test-only", { algorithm: "3des" })).getBytes(), "binary");
}
const signing = { p12: certificate("Synthetic"), passphrase: "test-only", signerName: "Synthetic", dateLabel: "29.12.2026", placement: { page: 0, xRatio: .1, yRatio: .6, wRatio: .3, hRatio: .1 } };

/** Öffnet ohne Kennwort, ist aber gegen Bearbeitung geschützt (Standard-Handler V1/R2). */
function encryptedPdf() {
  const md5 = (...parts: Buffer[]) => createHash("md5").update(Buffer.concat(parts)).digest();
  const rc4 = (key: Buffer, data: Buffer) => {
    const s = Array.from({ length: 256 }, (_, i) => i); let j = 0;
    for (let i = 0; i < 256; i++) { j = (j + s[i] + key[i % key.length]) & 255; [s[i], s[j]] = [s[j], s[i]]; }
    let i = 0; j = 0;
    return Buffer.from(data.map((byte) => { i = (i + 1) & 255; j = (j + s[i]) & 255; [s[i], s[j]] = [s[j], s[i]]; return byte ^ s[(s[i] + s[j]) & 255]; }));
  };
  const pad = Buffer.from("28BF4E5E4E758A4164004E56FFFA01082E2E00B6D0683E802F0CA9FE6453697A", "hex"), id = Buffer.from("00112233445566778899aabbccddeeff", "hex");
  const owner = rc4(md5(Buffer.concat([Buffer.from("besitzer"), pad]).subarray(0, 32)).subarray(0, 5), pad);
  const permissions = Buffer.alloc(4); permissions.writeInt32LE(-44);
  const key = md5(pad, owner, permissions, id).subarray(0, 5);
  const content = rc4(md5(key, Buffer.from([4, 0, 0, 0, 0])).subarray(0, 10), Buffer.from("BT /F1 18 Tf 60 700 Td (Quittung) Tj ET"));
  const objects = ["<</Type/Catalog/Pages 2 0 R>>", "<</Type/Pages/Kids[3 0 R]/Count 1>>", "<</Type/Page/Parent 2 0 R/MediaBox[0 0 595 842]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>",
    `<</Length ${content.length}>>\nstream\n${content.toString("latin1")}\nendstream`, "<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>",
    `<</Filter/Standard/V 1/R 2/O<${owner.toString("hex")}>/U<${rc4(key, pad).toString("hex")}>/P -44>>`];
  let body = "%PDF-1.4\n"; const offsets: number[] = [];
  objects.forEach((object, index) => { offsets.push(body.length); body += `${index + 1} 0 obj\n${object}\nendobj\n`; });
  const start = body.length;
  body += `xref\n0 7\n0000000000 65535 f \n${offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<</Size 7/Root 1 0 R/Encrypt 6 0 R/ID[<${id.toString("hex")}><${id.toString("hex")}>]>>\nstartxref\n${start}\n%%EOF\n`;
  return Buffer.from(body, "latin1");
}

test("passwortgeschützte PDFs werden mit verständlicher Meldung abgewiesen statt beschädigt gespeichert", async () => {
  const pdf = encryptedPdf();
  await assert.rejects(applyPdfEdits(pdf, { texts: [{ page: 0, xRatio: .2, yRatio: .5, text: "geprüft" }] }), EncryptedPdfError);
  await assert.rejects(signPdf(pdf, signing), EncryptedPdfError);
  assert.deepEqual(await readPdfFields(pdf), []);
});

const text = (value: unknown) => (value as PDFString | PDFHexString).decodeText();
function signatures(doc: PDFDocument) {
  return doc.getForm().getFields().filter((field) => /^Signature/.test(field.getName())).map((field) => field.acroField.dict.lookup(PDFName.of("V"), PDFDict));
}

test("Klammern, Backslashes und Umlaute in Grund, Name und Ort beschädigen die Signatur nicht", async () => {
  const blank = await PDFDocument.create(); blank.addPage();
  const base = Buffer.from(await blank.save());
  for (const reason of ["geprüft :(", "geprüft :)", "Prüfung (ok)", "Pfad C:\\", "Straße „ł“ € – ok"]) {
    let pdf = await signPdf(base, { ...signing, reason, signerName: "Łucja (Kasse", location: "Köthen \\" });
    // Die zweite Unterschrift läuft über den inkrementellen Weg.
    pdf = await signPdf(pdf, { ...signing, reason, signerName: "Łucja (Kasse", location: "Köthen \\" });
    const values = signatures(await PDFDocument.load(pdf, { throwOnInvalidObject: true }));
    assert.equal(values.length, 2);
    for (const value of values) {
      assert.deepEqual(["Reason", "Name", "Location"].map((key) => text(value.lookup(PDFName.of(key)))), [reason, "Łucja (Kasse", "Köthen \\"]);
      assert.ok(value.lookup(PDFName.of("ByteRange")) instanceof PDFArray);
    }
  }
});

test("ein nicht darstellbarer Feldwert verhindert weder Bearbeitung noch Unterschrift anderer Teile", async () => {
  const doc = await PDFDocument.create(); const page = doc.addPage([400, 600]); const form = doc.getForm();
  const city = form.createTextField("ort"); city.addToPage(page, { x: 30, y: 500, width: 200, height: 20 });
  const note = form.createTextField("notiz"); note.addToPage(page, { x: 30, y: 460, width: 200, height: 20 });
  // Andere Programme speichern Unicode-Werte, ohne eine passende Darstellung mitzuliefern.
  city.acroField.setValue(PDFHexString.fromText("Łódź"));
  city.acroField.getWidgets()[0].dict.delete(PDFName.of("AP"));
  const base = Buffer.from(await doc.save({ updateFieldAppearances: false }));
  const edited = await applyPdfEdits(base, { fields: [{ name: "notiz", value: "geprüft" }] });
  assert.deepEqual(edited.failed, []);
  const signed = await signPdf(edited.pdf, signing);
  assert.deepEqual((await readPdfFields(signed)).filter((field) => /ort|notiz/.test(field.name)).map((field) => field.value), ["Łódź", "geprüft"]);
});

test("Dateinamen mit unvollständigen Ersatzzeichen lassen den Download nicht scheitern", () => {
  const header = contentDisposition("Beleg \ud83d Köthen.pdf", "attachment");
  assert.match(header, /K%C3%B6then\.pdf/);
  assert.doesNotThrow(() => new Headers({ "Content-Disposition": header }));
});

test("ein kleines PDF mit riesigem entpacktem Objektstrom blockiert weder Bearbeitung noch Vorlagenprüfung", { timeout: 60_000 }, async () => {
  // Dreifach verschachtelte Kompression: wenige Kilobyte, entpackt über 300 MB.
  const packed = deflateSync(Buffer.alloc(320 * 1024 * 1024, 0x20), { level: 9 });
  const twice = deflateSync(packed, { level: 9 });
  assert.ok(twice.length < 10_000);
  const pdf = Buffer.concat([
    Buffer.from("%PDF-1.5\n1 0 obj\n<</Type/Catalog/Pages 2 0 R>>\nendobj\n2 0 obj\n<</Type/Pages/Kids[3 0 R]/Count 1>>\nendobj\n3 0 obj\n<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>\nendobj\n"),
    Buffer.from(`4 0 obj\n<</Type/ObjStm/N 1/First 5/Filter[/FlateDecode/FlateDecode]/Length ${twice.length}>>\nstream\n`), twice,
    Buffer.from("\nendstream\nendobj\ntrailer\n<</Size 5/Root 1 0 R>>\nstartxref\n0\n%%EOF\n"),
  ]);
  let longest = 0, last = performance.now();
  const probe = setInterval(() => { const now = performance.now(); longest = Math.max(longest, now - last); last = now; }, 20);
  try {
    const result = await applyEditsAndSign({} as User, { edits: { texts: [{ page: 0, xRatio: .1, yRatio: .1, text: "x" }] } }, pdf);
    assert.equal(result.ok, false);
    assert.match((result as { error: string }).error, /zu umfangreich/);
    assert.deepEqual(await readPdfFields(pdf), []);
    assert.equal(await isUsableInstructionTemplatePdf(pdf), false);
  } finally { clearInterval(probe); }
  assert.ok(longest < 1_500, `Der Serverprozess stand ${Math.round(longest)} ms still.`);
});

test("der PDF-Prüfer wird wiederverwendet und arbeitet nach einer abgewiesenen Datei weiter", { timeout: 60_000 }, async () => {
  const doc = await PDFDocument.create(); doc.addPage();
  const valid = await doc.save({ useObjectStreams: true });
  const huge = deflateSync(deflateSync(Buffer.alloc(320 * 1024 * 1024, 0x20), { level: 9 }), { level: 9 });
  const bomb = Buffer.concat([
    Buffer.from(`%PDF-1.5\n1 0 obj\n<</Type/ObjStm/N 1/First 5/Filter[/FlateDecode/FlateDecode]/Length ${huge.length}>>\nstream\n`), huge,
    Buffer.from("\nendstream\nendobj\ntrailer\n<</Size 2/Root 1 0 R>>\nstartxref\n0\n%%EOF\n"),
  ]);
  const warnings: string[] = [], warn = (warning: Error) => warnings.push(warning.message);
  process.on("warning", warn);
  try {
    for (let i = 0; i < 25; i++) await assertPdfWithinLimits(valid);
    const mixed = await Promise.allSettled([valid, bomb, valid, valid, bomb, valid].map((bytes) => assertPdfWithinLimits(bytes)));
    assert.deepEqual(mixed.map((result) => result.status), ["fulfilled", "rejected", "fulfilled", "fulfilled", "rejected", "fulfilled"]);
    await assertPdfWithinLimits(valid);
  } finally { process.off("warning", warn); }
  assert.deepEqual(warnings, []);
});

test("ZIP-Dateien lassen bereits komprimierte Inhalte unverändert und bleiben lesbar", () => {
  const text = Buffer.from("Quittung ".repeat(500)), pdf = Buffer.concat([Buffer.from("%PDF-1.7\n"), Buffer.alloc(5_000, 0x20)]);
  const packed = zip([{ name: "Übersicht.txt", data: text }, { name: "Beleg.pdf", data: pdf }]);
  assert.ok(packed.includes(pdf) && packed.length < pdf.length + text.length);
  assert.deepEqual(unzipOffice(packed).map((file) => [file.name, file.data.equals(file.name.endsWith("pdf") ? pdf : text)]), [["Übersicht.txt", true], ["Beleg.pdf", true]]);
});

test("ein PDF, dessen Schaden erst beim Kopieren der Seiten auffällt, gilt als nicht einfügbar", async () => {
  const source = await PDFDocument.create();
  source.addPage().drawText("Quittung");
  const text = Buffer.from(await source.save({ useObjectStreams: false })).toString("latin1");
  const contents = /\/Contents (?:\[ ?)?(\d+ 0 R)/.exec(text)![1];
  const damaged = Buffer.from(text.replace(/\/Parent \d+ 0 R/, `/Parent ${contents}`), "latin1");
  await assert.doesNotReject(PDFDocument.load(damaged));
  assert.equal(await openForeignPdf(damaged), null);
  assert.ok(await openForeignPdf(Buffer.from(text, "latin1")));
});
