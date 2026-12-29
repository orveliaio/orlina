// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
import { test } from "node:test";
import { pbkdf2Sync, randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import assert from "node:assert/strict";
import forge from "node-forge";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { PDFDocument } from "pdf-lib";
import { CertError, inspectP12 } from "../lib/cert";
import { signPdf } from "../lib/sign";

/** Synthetisches Zertifikat, mit OpenSSL 3 erzeugt (AES-256, PBKDF2); Passwort „Prüf€Wort“. */
const OPENSSL_P12 = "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";

function p12(count: number, algorithm = "aes256", password = "test-only") {
  const keys = forge.pki.rsa.generateKeyPair(1024), cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = "01";
  cert.validity.notAfter = new Date(Date.now() + 86_400_000);
  cert.setSubject([{ name: "commonName", value: "Synthetisch" }]);
  cert.setIssuer(cert.subject.attributes);
  cert.sign(keys.privateKey, forge.md.sha256.create());
  const asn1 = forge.pkcs12.toPkcs12Asn1(keys.privateKey, [cert], password, { algorithm, count } as object);
  return Buffer.from(forge.asn1.toDer(asn1).getBytes(), "binary");
}

/** Präparierte Datei ohne Prüfsumme, die denselben verschlüsselten Schlüssel mehrfach enthält. */
function manyKeys(file: Buffer, count: number) {
  const pfx = forge.asn1.fromDer(file.toString("binary")), parts = pfx.value as forge.asn1.Asn1[];
  parts.length = 2;
  const content = ((parts[1].value as forge.asn1.Asn1[])[1].value as forge.asn1.Asn1[])[0], safes = forge.asn1.fromDer(content.value as string);
  const list = safes.value as forge.asn1.Asn1[], key = list.at(-1)!;
  while (list.length < count) list.push(key);
  content.value = forge.asn1.toDer(safes).getBytes();
  return Buffer.from(forge.asn1.toDer(pfx).getBytes(), "binary");
}

test("Zertifikate mit 600.000 Iterationen (Firefox, Thunderbird) werden schnell geöffnet", () => {
  const file = p12(600_000);
  const cpu = (work: () => void) => { const start = process.cpuUsage(); work(); const used = process.cpuUsage(start); return used.user + used.system; };
  // Verglichen mit derselben Ableitung in Node statt mit der Uhr: node-forge allein bräuchte ein Vielfaches davon.
  const native = cpu(() => { for (let i = 0; i < 2; i++) pbkdf2Sync("test-only", "salz", 600_000, 32, "sha1"); });
  const used = cpu(() => assert.equal(inspectP12(file, "test-only").subjectCN, "Synthetisch"));
  assert.ok(used < native * 5, `${used} statt ${native} µs`);
  assert.throws(() => inspectP12(file, "falsch"), CertError);
});

test("ältere Firefox-Exporte (3DES, 600.000 Iterationen) werden geöffnet", () => {
  assert.equal(inspectP12(p12(600_000, "3des"), "test-only").subjectCN, "Synthetisch");
});

test("übermäßig viele Iterationen werden abgewiesen, auch wenn Next.js das Modul mehrfach bündelt", () => {
  const file = manyKeys(p12(1_000_000), 12);
  assert.throws(() => inspectP12(file, "test-only"), (error: unknown) => error instanceof CertError && /ungewöhnlich vielen Schlüssel-Iterationen/.test(error.message));
  // Zweite Kopie neben der ersten, die den Zähler eingebaut hat: Ihr Budget muss ebenso gelten.
  const load = createRequire(import.meta.url), path = load.resolve("../lib/cert.ts");
  const first = load(path) as typeof import("../lib/cert");
  delete load.cache[path];
  const second = load(path) as typeof import("../lib/cert");
  assert.notEqual(second.CertError, first.CertError);
  assert.throws(() => second.inspectP12(file, "test-only"), (error: unknown) => error instanceof second.CertError && /ungewöhnlich vielen Schlüssel-Iterationen/.test(error.message));
});

test("die native PKCS#12-Ableitung liefert dieselben Schlüssel wie node-forge", () => {
  // Eigene, unveränderte node-forge-Instanz als Vergleich.
  const load = createRequire(import.meta.url), cached = Object.keys(load.cache).filter((key) => key.includes("node-forge"));
  const kept = cached.map((key) => [key, load.cache[key]] as const);
  for (const key of cached) delete load.cache[key];
  const plain = load("node-forge") as typeof forge;
  for (const [key, module] of kept) load.cache[key] = module;
  type Kdf = { pkcs12: { generateKey: (password: string | null, salt: forge.util.ByteStringBuffer, id: number, count: number, length: number, md: unknown) => forge.util.ByteStringBuffer } };
  assert.notEqual((plain as unknown as Kdf).pkcs12.generateKey, (forge as unknown as Kdf).pkcs12.generateKey);
  for (const name of ["sha1", "sha256", "sha384", "sha512"] as const) for (const password of [null, "", "geheim", "Prüf€Wort mit deutlich mehr als vierundsechzig Zeichen, damit mehrere Blöcke entstehen"]) for (const [saltLength, count, length] of [[8, 1, 24], [20, 7, 8], [130, 3, 150], [0, 2, 40]]) {
    const salt = forge.util.binary.raw.encode(new Uint8Array(randomBytes(saltLength)));
    const run = (lib: typeof forge) => (lib as unknown as Kdf).pkcs12.generateKey(password, lib.util.createBuffer(salt), 1 + (count % 3), count, length, lib.md[name].create()).toHex();
    assert.equal(run(forge), run(plain), `${name} ${password?.length} ${saltLength} ${count} ${length}`);
  }
});

test("Passwörter mit Umlauten und Sonderzeichen öffnen eine mit OpenSSL erzeugte Datei", () => {
  const file = Buffer.from(OPENSSL_P12, "base64");
  assert.equal(inspectP12(file, "Prüf€Wort").subjectCN, "Test Umlaut");
  assert.throws(() => inspectP12(file, "Pruf€Wort"), CertError);
});

test("Namen mit Umlauten werden richtig gelesen, und die Signatur bleibt prüfbar", async () => {
  const keys = forge.pki.rsa.generateKeyPair(2048), cert = forge.pki.createCertificate();
  const name = (value: string, valueTagClass: number) => [{ name: "commonName", value, valueTagClass }] as unknown as forge.pki.CertificateField[];
  const container = () => { cert.sign(keys.privateKey, forge.md.sha256.create()); return Buffer.from(forge.asn1.toDer(forge.pkcs12.toPkcs12Asn1(keys.privateKey, [cert], "test-only", { algorithm: "aes256" })).getBytes(), "binary"); };
  cert.publicKey = keys.publicKey;
  cert.serialNumber = "01";
  cert.validity.notAfter = new Date(Date.now() + 86_400_000);
  // Selbst signiert: Der Umlaut steht auch im Aussteller, über den die Signatur ihr Zertifikat findet.
  cert.setSubject(name("Jörg Müller", Number(forge.asn1.Type.UTF8)));
  cert.setIssuer(name("Jörg Müller", Number(forge.asn1.Type.UTF8)));
  const file = container(), info = inspectP12(file, "test-only");
  assert.deepEqual([info.subjectCN, info.issuerCN], ["Jörg Müller", "Jörg Müller"]);
  const doc = await PDFDocument.create();
  doc.addPage();
  const signed = await signPdf(Buffer.from(await doc.save()), { p12: file, passphrase: "test-only", signerName: info.subjectCN!, dateLabel: "29.12.2026", placement: { page: 0, xRatio: .1, yRatio: .6, wRatio: .3, hRatio: .1 } });
  const [a, b, c, d] = /\/ByteRange\s*\[\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)/.exec(signed.toString("latin1"))!.slice(1).map(Number);
  const folder = await mkdtemp(join(tmpdir(), "orlina-cert-names-"));
  try {
    await writeFile(join(folder, "content"), Buffer.concat([signed.subarray(a, a + b), signed.subarray(c, c + d)]));
    await writeFile(join(folder, "signature"), Buffer.from(signed.subarray(b + 1, c - 1).toString("latin1"), "hex"));
    const verified = spawnSync("openssl", ["cms", "-verify", "-binary", "-inform", "DER", "-in", join(folder, "signature"), "-content", join(folder, "content"), "-noverify", "-out", join(folder, "verified")], { encoding: "utf8" });
    assert.equal(verified.status, 0, verified.stderr);
  } finally { await rm(folder, { recursive: true, force: true }); }
  // Ältere Windows-Zertifikate speichern Namen mit zwei Bytes je Zeichen.
  cert.setSubject(name(Buffer.from("Jörg Müller", "utf16le").swap16().toString("latin1"), Number(forge.asn1.Type.BMPSTRING)));
  assert.equal(inspectP12(container(), "test-only").subjectCN, "Jörg Müller");
});
