// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
// Regressionstests ohne Datenbank zur Prüfung vom 02.01.2027 (docs/AUDIT_2027-01-02.md).
import { test } from "node:test";
import assert from "node:assert/strict";
import forge from "node-forge";
import { PDFDocument } from "pdf-lib";
import { CertError, inspectP12 } from "../lib/cert";
import { assertCertificationAllows, certificationLevel, CertifiedPdfError } from "../lib/pdf-incremental";
import { buildXlsx } from "../lib/xlsx";
import { unzipOffice, zip } from "../lib/zip";
import { safeNextPath } from "../lib/auth/next-path";
import { isRendererUnavailable, renderPdf } from "../lib/pdf-render/chromium";
import { processState } from "../lib/process-state";
import { loginOriginRedirect } from "../lib/resolutions/hosts";
import { signPdf } from "../lib/sign";

type Pair = { keys: forge.pki.rsa.KeyPair; cert: forge.pki.Certificate };

function certificate(cn: string, options: { ca?: boolean; issuer?: Pair; notAfter?: Date } = {}): Pair {
  const keys = forge.pki.rsa.generateKeyPair(1024), cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = `01${Math.floor(Math.random() * 1e9).toString(16)}`;
  cert.validity.notAfter = options.notAfter ?? new Date(Date.now() + 86_400_000);
  cert.setSubject([{ name: "commonName", value: cn }]);
  cert.setIssuer(options.issuer ? options.issuer.cert.subject.attributes : cert.subject.attributes);
  if (options.ca) cert.setExtensions([{ name: "basicConstraints", cA: true }]);
  cert.sign((options.issuer ?? { keys }).keys.privateKey, forge.md.sha256.create());
  return { keys, cert };
}
const p12 = (key: forge.pki.rsa.PrivateKey, certs: forge.pki.Certificate[]) =>
  Buffer.from(forge.asn1.toDer(forge.pkcs12.toPkcs12Asn1(key, certs, "test-only", { algorithm: "aes256" } as object)).getBytes(), "binary");

test("Zertifikat: Angezeigt und geprüft wird das Zertifikat, mit dem tatsächlich signiert wird", async () => {
  const root = certificate("Aussteller", { ca: true });
  const leaf = certificate("Unterzeichnerin", { issuer: root });
  // Ein zweites Endzertifikat ohne CA-Kennzeichen vor dem eigenen: Die Reihenfolge entschied bisher über die Anzeige.
  const stranger = certificate("Fremde Person", { notAfter: new Date(Date.now() - 86_400_000) });
  const file = p12(leaf.keys.privateKey, [stranger.cert, root.cert, leaf.cert]);
  const info = inspectP12(file, "test-only");
  assert.deepEqual([info.subjectCN, info.issuerCN], ["Unterzeichnerin", "Aussteller"]);
  assert.ok(info.notAfter > new Date(), "die Gültigkeit stammt vom signierenden Zertifikat, nicht vom abgelaufenen fremden");

  const doc = await PDFDocument.create();
  doc.addPage([300, 300]);
  // Mit genau dieser Datei lässt sich auch signieren; das Zertifikat der Signatur ist das angezeigte.
  const unsigned = Buffer.from(await doc.save());
  const signed = await signPdf(unsigned, { p12: file, passphrase: "test-only", signerName: info.subjectCN!, dateLabel: "02.01.2027", placement: { page: 0, xRatio: 0.1, yRatio: 0.6, wRatio: 0.3, hRatio: 0.1 } });
  assert.ok(signed.length > unsigned.length && signed.includes("/Type /Sig"));
});

test("Zertifikat: Dateien, mit denen keine Signatur möglich ist, werden beim Hochladen abgewiesen", () => {
  const owner = certificate("Inhaber"), other = certificate("Andere Person");
  // Schlüssel und Zertifikat gehören nicht zusammen: @signpdf bräche später bei jeder Signatur ab.
  assert.throws(() => inspectP12(p12(owner.keys.privateKey, [other.cert]), "test-only"), (error: unknown) => error instanceof CertError && /zum privaten Schlüssel passt/.test(error.message));
  // Die Kette allein genügt nicht: Es zählt das Zertifikat zum Schlüssel.
  assert.throws(() => inspectP12(p12(owner.keys.privateKey, [other.cert, certificate("Aussteller", { ca: true }).cert]), "test-only"), CertError);
  assert.equal(inspectP12(p12(owner.keys.privateKey, [other.cert, owner.cert]), "test-only").subjectCN, "Inhaber");
});

test("Zertifikat: Namen aus der Datei werden bereinigt und begrenzt", () => {
  const long = certificate(`Erika\u0000 Muster\t${"x".repeat(400)}`);
  const name = inspectP12(p12(long.keys.privateKey, [long.cert]), "test-only").subjectCN ?? "";
  assert.ok(name.startsWith("Erika Muster x") && name.length === 200 && !/[\u0000-\u001f]/.test(name), JSON.stringify(name.slice(0, 40)));
});

test("Anmeldung: Ein Start auf der Portal- oder Register-Domain führt zur App-Domain", () => {
  const saved = { app: process.env.APP_BASE_URL, portal: process.env.PUBLIC_BASE_URL, register: process.env.RESOLUTIONS_BASE_URL };
  try {
    process.env.APP_BASE_URL = "https://app.example.org";
    process.env.PUBLIC_BASE_URL = "https://antrag.example.org/";
    process.env.RESOLUTIONS_BASE_URL = "https://beschluesse.example.org";
    assert.equal(loginOriginRedirect("app.example.org"), null, "auf der App-Domain beginnt die Anmeldung direkt");
    assert.equal(loginOriginRedirect("antrag.example.org"), "https://app.example.org");
    assert.equal(loginOriginRedirect("BESCHLUESSE.example.org, proxy.internal"), "https://app.example.org");
    // Unbekannte Hosts (falsch durchgereichter Header) lösen keine Weiterleitung aus, sonst drohte eine Schleife.
    assert.equal(loginOriginRedirect("irgendwo.example.net"), null);
    assert.equal(loginOriginRedirect(null), null);
    process.env.PUBLIC_BASE_URL = "https://app.example.org";
    assert.equal(loginOriginRedirect("app.example.org"), null);
  } finally {
    for (const [key, value] of [["APP_BASE_URL", saved.app], ["PUBLIC_BASE_URL", saved.portal], ["RESOLUTIONS_BASE_URL", saved.register]] as const) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
  // Das Rücksprungziel einer Verbindungsanfrage: zu lange Ziele werden erkannt, statt stillschweigend zu entfallen.
  assert.equal(safeNextPath(`/oauth/authorize?state=${"x".repeat(2100)}`), null);
  assert.equal(safeNextPath("/oauth/authorize?client_id=abc"), "/oauth/authorize?client_id=abc");
});

test("PDF-Erzeugung: Fällt der geteilte Browser während des Renderns weg, wird das Dokument einmal wiederholt", { timeout: 120_000 }, async (t) => {
  const html = `<!doctype html><html><body>${"<p>Absatz</p>".repeat(2000)}</body></html>`;
  try {
    await renderPdf("<!doctype html><html><body>Probe</body></html>");
  } catch (error) {
    if (isRendererUnavailable(error)) return t.skip("Chromium ist hier nicht verfügbar.");
    throw error;
  }
  const shared = processState("pdf-chromium", () => ({ browser: null as Promise<{ close(): Promise<void> }> | null }));
  const running = renderPdf(html);
  // Das parallele Dokument läuft ins Zeitlimit: Dabei wird genau diese Browserinstanz beendet.
  await new Promise((resolve) => setTimeout(resolve, 30));
  const browser = await shared.browser;
  assert.ok(browser, "der Render nutzt den geteilten Browser");
  await browser.close();
  const bytes = await running;
  assert.equal(Buffer.from(bytes.subarray(0, 5)).toString("latin1"), "%PDF-");
  assert.ok((await PDFDocument.load(bytes)).getPageCount() > 1);
});

test("Zertifizierte PDFs: Änderungen, die die Zertifizierung ungültig machten, werden abgewiesen", async () => {
  const owner = certificate("Ausstellende Stelle");
  const file = p12(owner.keys.privateKey, [owner.cert]);
  const source = async () => { const doc = await PDFDocument.create(); doc.addPage([300, 300]); return Buffer.from(await doc.save()); };
  const options = { p12: file, passphrase: "test-only", signerName: "Ausstellende Stelle", dateLabel: "02.01.2027" };
  const all = { text: true, fields: true, signature: true }, signOnly = { text: false, fields: false, signature: true };

  const plain = await source();
  await assertCertificationAllows(plain, all);
  // Eine gewöhnliche Signatur zertifiziert nichts: weiteres Bearbeiten und Signieren bleibt möglich.
  await assertCertificationAllows(await signPdf(plain, options), all);

  const locked = await signPdf(plain, { ...options, certify: 1 });
  assert.equal(certificationLevel(await PDFDocument.load(locked)), 1);
  for (const change of [all, signOnly]) await assert.rejects(assertCertificationAllows(locked, change), (error: unknown) => error instanceof CertifiedPdfError && /erlaubt keine Änderungen/.test(error.message));

  const fillable = await signPdf(plain, { ...options, certify: 2 });
  assert.equal(certificationLevel(await PDFDocument.load(fillable)), 2);
  await assertCertificationAllows(fillable, { text: false, fields: true, signature: true });
  await assert.rejects(assertCertificationAllows(fillable, all), (error: unknown) => error instanceof CertifiedPdfError && /Freitext/.test(error.message));
});

test("Signatur: Eine .p12 mit langer Zertifikatskette findet Platz; die ZIP- und Excel-Grenzen werden eingehalten", async () => {
  const root = certificate("Wurzel", { ca: true });
  let issuer = root;
  const chain = [root.cert];
  // Sechs Zwischenstellen mit je 6 KB Zusatzangaben: zusammen mehr als die bisherigen 15.000 Byte.
  for (let i = 0; i < 6; i++) {
    const keys = forge.pki.rsa.generateKeyPair(1024), cert = forge.pki.createCertificate();
    cert.publicKey = keys.publicKey; cert.serialNumber = `0${i + 2}`;
    cert.validity.notAfter = new Date(Date.now() + 86_400_000);
    cert.setSubject([{ name: "commonName", value: `Zwischenstelle ${i}` }, { name: "organizationName", value: "x".repeat(3000) }]);
    cert.setIssuer(issuer.cert.subject.attributes);
    cert.setExtensions([{ name: "basicConstraints", cA: true }]);
    cert.sign(issuer.keys.privateKey, forge.md.sha256.create());
    issuer = { keys, cert }; chain.push(cert);
  }
  const leaf = certificate("Unterzeichnerin", { issuer });
  const file = p12(leaf.keys.privateKey, [leaf.cert, ...chain]);
  assert.ok(file.length > 15_000, `Kette zu klein für den Test: ${file.length}`);
  const doc = await PDFDocument.create();
  doc.addPage([300, 300]);
  const unsigned = Buffer.from(await doc.save());
  const signed = await signPdf(unsigned, { p12: file, passphrase: "test-only", signerName: "Unterzeichnerin", dateLabel: "02.01.2027" });
  assert.ok(signed.includes("/Type /Sig"));
  // Die zweite Signatur (inkrementell) verwendet denselben Platz.
  const twice = await signPdf(signed, { p12: file, passphrase: "test-only", signerName: "Unterzeichnerin", dateLabel: "02.01.2027" });
  assert.equal(twice.subarray(0, signed.length).equals(signed), true, "die erste Signatur bleibt bytegleich");

  assert.throws(() => zip(Array.from({ length: 65_536 }, (_, i) => ({ name: `${i}`, data: Buffer.alloc(0) }))), /65\.535 Dateien/);
  assert.equal(zip([{ name: "a.txt", data: Buffer.from("a") }]).subarray(0, 2).toString("latin1"), "PK");

  const workbook = Buffer.from(buildXlsx([{ name: "Test", columns: [{ header: "Text" }], rows: [{ cells: [`${"a".repeat(32_766)}😀${"b".repeat(100)}`] }] }]));
  const sheet = unzipOffice(workbook).find((entry) => /sheet1\.xml$/.test(entry.name))!.data.toString("utf8");
  const text = /<t xml:space="preserve">(a+[^<]*)<\/t>/.exec(sheet)![1];
  assert.ok(text.length <= 32_767 && text.endsWith("…") && !/[\ud800-\udfff]/.test(text), `${text.length}`);
});
