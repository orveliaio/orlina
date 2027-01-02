// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

import { createHash, hash } from "node:crypto";
import forge from "node-forge";
import { decryptSecret, encryptSecret } from "@/lib/crypto";
import { sanitizeSingleLine } from "@/lib/text";

export class CertError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CertError";
  }
}

export type CertInfo = {
  subjectCN: string | null;
  issuerCN: string | null;
  notBefore: Date;
  notAfter: Date;
};

function cn(
  attrs: forge.pki.CertificateField[] | undefined,
): string | null {
  const f = attrs?.find((a) => a.shortName === "CN" || a.name === "commonName");
  if (typeof f?.value !== "string") return null;
  // BMPString (ältere Windows-Zertifikate): zwei Bytes je Zeichen, node-forge liefert sie unverändert.
  return Number(f.valueTagClass) === Number(forge.asn1.Type.BMPSTRING) ? Buffer.from(f.value, "latin1").swap16().toString("utf16le") : f.value;
}

/** Namen aus der hochgeladenen Datei werden gespeichert und angezeigt: ohne Steuerzeichen (NUL) und begrenzt. */
const displayName = (value: string | null) => (value == null ? null : sanitizeSingleLine(value).slice(0, 200) || null);

/**
 * Das Zertifikat, mit dem tatsächlich signiert wird. @signpdf nimmt den ersten privaten Schlüssel und das (letzte)
 * Zertifikat mit demselben öffentlichen Schlüssel; dieselbe Regel gilt deshalb für Anzeige, Gültigkeitsprüfung und
 * Siegel-Fingerabdruck. Vorher wurde „das erste Nicht-CA-Zertifikat“ gezeigt und geprüft: Stand die Kette vor dem
 * eigenen Zertifikat, galt ein anderes als das signierende, und eine Datei ohne passenden oder mit einem
 * Nicht-RSA-Schlüssel wurde angenommen, obwohl danach jede Signatur scheiterte.
 */
export function signingCertificate(p12: forge.pkcs12.Pkcs12Pfx): forge.pki.Certificate {
  const keyBags = p12.getBags({ bagType: forge.pki.oids.pkcs8ShroudedKeyBag })[forge.pki.oids.pkcs8ShroudedKeyBag] ?? [];
  if (!keyBags.length) throw new CertError("Die .p12 enthält keinen kompatiblen privaten Schlüssel (pkcs8ShroudedKeyBag erwartet).");
  const key = keyBags[0].key as Partial<forge.pki.rsa.PrivateKey> | null | undefined;
  if (!key?.n || !key.e) throw new CertError("Der private Schlüssel der .p12 wird nicht unterstützt. Signiert werden kann nur mit einem RSA-Schlüssel.");
  const bags = p12.getBags({ bagType: forge.pki.oids.certBag })[forge.pki.oids.certBag] ?? [];
  if (!bags.length) throw new CertError("Die .p12 enthält kein Zertifikat.");
  // Ein Zertifikat mit anderem Schlüsselverfahren liest node-forge nicht; @signpdf bräche daran bei jeder Signatur ab.
  if (bags.some((bag) => !bag.cert)) throw new CertError("Die .p12 enthält ein Zertifikat, das nicht unterstützt wird (nur RSA).");
  let match: forge.pki.Certificate | undefined;
  for (const bag of bags) {
    const publicKey = bag.cert!.publicKey as Partial<forge.pki.rsa.PublicKey>;
    if (publicKey?.n && publicKey.e && key.n.compareTo(publicKey.n) === 0 && key.e.compareTo(publicKey.e) === 0) match = bag.cert!;
  }
  if (!match) throw new CertError("Die .p12 enthält kein Zertifikat, das zum privaten Schlüssel passt.");
  return match;
}

/**
 * node-forge leitet den Schlüssel synchron ab, und die Zahl der Iterationen steht in
 * der hochgeladenen Datei: Ein absurd hoher Wert hielte den ganzen Server an. Übliche
 * Dateien liegen je Ableitung bei 2.000 bis 100.000 (Java-Keystores); Firefox und
 * Thunderbird verwenden 600.000 für Schlüssel, Zertifikat und Prüfsumme, ältere Fassungen
 * davon mit 3DES und damit sieben Durchläufen. Nativ gerechnet bleibt auch das im
 * Bereich von ein bis zwei Sekunden statt rund 14 s.
 */
const MAX_KDF_ITERATIONS = 9_000_000;
/** Die PKCS#12-Ableitung ruft je Runde eine eigene Hashfunktion auf und ist etwa doppelt so teuer wie PBKDF2. */
const PKCS12_ROUND_COST = 2;
const NATIVE_HASHES = new Set(["sha1", "sha256", "sha384", "sha512"]);

/**
 * Zustand am gemeinsamen node-forge statt in diesem Modul: Next.js bündelt lib/cert.ts mehrfach, der Zähler
 * wird aber nur einmal eingebaut und muss das Budget jeder Kopie sehen.
 */
type KdfState = { budget: number | null; installed: boolean };
const kdf = ((forge as unknown as { __orlinaKdf?: KdfState }).__orlinaKdf ??= { budget: null, installed: false });

function spendIterations(count: unknown, length: unknown, digestLength: number, cost: number) {
  if (kdf.budget === null) return;
  // Je angefangenem Hashblock des Schlüssels laufen alle Iterationen erneut.
  const blocks = Math.max(1, Math.ceil(Number(length) / digestLength) || 1);
  kdf.budget -= typeof count === "number" && count > 0 ? count * blocks * cost : 0;
  if (kdf.budget < 0) {
    throw new CertError(
      "Das Zertifikat ist mit ungewöhnlich vielen Schlüssel-Iterationen geschützt und kann nicht verarbeitet werden. Bitte exportiere es mit Standardeinstellungen neu.",
    );
  }
}

type Digest = { algorithm?: string; digestLength: number; blockLength: number };

/** Schlüsselableitung nach RFC 7292, Anhang B.2, mit den Hashfunktionen von Node. */
function pkcs12Key(password: string | null | undefined, salt: Buffer, id: number, iterations: number, length: number, { algorithm, digestLength: u, blockLength: v }: Digest): Buffer {
  const secret = password == null ? Buffer.alloc(0) : Buffer.from(`${password}\0`, "utf16le").swap16();
  const fill = (bytes: Buffer) => bytes.length ? Buffer.alloc(v * Math.ceil(bytes.length / v), bytes) : bytes;
  const block = Buffer.concat([fill(salt), fill(secret)]);
  const parts: Buffer[] = [];
  for (let size = 0; size < length; size += u) {
    let a = createHash(algorithm!).update(Buffer.alloc(v, id)).update(block).digest();
    for (let round = 1; round < iterations; round++) a = hash(algorithm!, a, "buffer");
    parts.push(a);
    // Jeder Block von I wird um B + 1 erhöht (modulo 2^(8v)).
    for (let start = 0; start < block.length; start += v) {
      let carry = 1;
      for (let i = v - 1; i >= 0; i--) {
        carry += block[start + i] + a[i % u];
        block[start + i] = carry & 0xff;
        carry >>= 8;
      }
    }
  }
  return Buffer.concat(parts).subarray(0, length);
}

type NamedCertificate = { subject: { attributes: forge.pki.CertificateField[] }; issuer: { attributes: forge.pki.CertificateField[] } };

/**
 * node-forge liest UTF-8-Namen als einzelne Bytes, kodiert sie beim Signieren aber erneut: Aus „Jörg“ würde
 * „JÃ¶rg“, und der Aussteller in der Signatur passte nicht mehr zum Zertifikat, sie wäre nicht prüfbar.
 */
function decodeNames(cert: NamedCertificate) {
  for (const { attributes } of [cert.subject, cert.issuer]) for (const attribute of attributes) {
    if (Number(attribute.valueTagClass) !== Number(forge.asn1.Type.UTF8) || typeof attribute.value !== "string") continue;
    try { attribute.value = forge.util.decodeUtf8(attribute.value); } catch { /* kein gültiges UTF-8: unverändert lassen */ }
  }
}

type KdfHost = {
  pki: { certificateFromAsn1: (...args: unknown[]) => unknown };
  pbe: { generatePkcs12Key: (...args: unknown[]) => unknown };
  pkcs12: { generateKey: (...args: unknown[]) => unknown };
  pkcs5: { pbkdf2: (...args: unknown[]) => unknown };
};
if (!kdf.installed) {
  kdf.installed = true;
  const host = forge as unknown as KdfHost;
  const { generatePkcs12Key } = host.pbe, { pbkdf2 } = host.pkcs5, { certificateFromAsn1 } = host.pki;
  host.pki.certificateFromAsn1 = (...args) => {
    const cert = certificateFromAsn1(...args);
    decodeNames(cert as NamedCertificate);
    return cert;
  };
  host.pbe.generatePkcs12Key = host.pkcs12.generateKey = (password, salt, id, iterations, length, md) => {
    const digest = (md ?? forge.md.sha1.create()) as Digest;
    spendIterations(iterations, length, digest.digestLength, PKCS12_ROUND_COST);
    // Ungewöhnliche Hashfunktionen und ungültige Werte behandelt node-forge selbst.
    if (!NATIVE_HASHES.has(digest.algorithm ?? "") || !(Number(iterations) >= 1)) return generatePkcs12Key(password, salt, id, iterations, length, digest);
    const key = pkcs12Key(password as string | null, Buffer.from((salt as forge.util.ByteStringBuffer).bytes(), "latin1"), Number(id), Number(iterations), Number(length), digest);
    return forge.util.createBuffer(key.toString("latin1"));
  };
  // node-forge rechnet nur dann nativ, wenn die Hashfunktion als Name statt als Objekt übergeben wird.
  host.pkcs5.pbkdf2 = (password, salt, iterations, length, md, ...rest) => {
    const digest = md && typeof md === "object" ? (md as Digest) : null;
    spendIterations(iterations, length, digest?.digestLength ?? 20, 1);
    // OpenSSL und Firefox leiten aus UTF-8 ab; node-forge schnitte Umlaute sonst auf ein Byte zurück.
    const secret = typeof password === "string" ? Buffer.from(password, "utf8").toString("latin1") : password;
    return pbkdf2(secret, salt, iterations, length, digest && NATIVE_HASHES.has(digest.algorithm ?? "") ? digest.algorithm : md, ...rest);
  };
}

/** Obergrenze für .p12-Passwörter, damit die synchrone KDF nicht mit Megabyte-Eingaben belastet wird. */
export const MAX_CERT_PASSPHRASE_LENGTH = 1024;

/** Öffnet eine .p12 aus fremder Hand mit begrenztem Rechenaufwand. */
export function openP12(p12Der: Buffer, passphrase: string): forge.pkcs12.Pkcs12Pfx {
  if (passphrase.length > MAX_CERT_PASSPHRASE_LENGTH) {
    throw new CertError("Das Passwort ist zu lang.");
  }
  kdf.budget = MAX_KDF_ITERATIONS;
  try {
    const asn1 = forge.asn1.fromDer(
      forge.util.createBuffer(p12Der.toString("binary")),
    );
    return forge.pkcs12.pkcs12FromAsn1(asn1, false, passphrase);
  } catch (error) {
    // Der Zähler kann aus einer anderen Kopie dieses Moduls stammen, mit einer eigenen CertError-Klasse.
    if (error instanceof Error && error.name === "CertError" && !(error instanceof CertError)) throw new CertError(error.message);
    throw error;
  } finally {
    kdf.budget = null;
  }
}

/**
 * Öffnet eine .p12 mit der Passphrase und liest Inhaber/Gültigkeit des
 * Signatur-Zertifikats. Wirft CertError bei falscher Passphrase, fehlendem
 * (kompatiblem) Schlüssel oder fehlendem Zertifikat — zur Validierung beim
 * Hochladen.
 */
export function inspectP12(p12Der: Buffer, passphrase: string): CertInfo {
  let p12: forge.pkcs12.Pkcs12Pfx;
  try {
    p12 = openP12(p12Der, passphrase);
  } catch (error) {
    if (error instanceof CertError) throw error;
    throw new CertError(
      "Zertifikat oder Passwort ungültig — die Datei ließ sich nicht öffnen.",
    );
  }

  const signer = signingCertificate(p12);
  const { notBefore, notAfter } = signer.validity;
  // Ein unlesbares Datum ergäbe „Invalid Date“: Jeder Vergleich damit ist falsch, das Zertifikat gälte nie als abgelaufen.
  if (!(notBefore instanceof Date) || !(notAfter instanceof Date) || Number.isNaN(notBefore.getTime()) || Number.isNaN(notAfter.getTime())) {
    throw new CertError("Die Gültigkeit des Zertifikats ist nicht lesbar.");
  }
  return {
    subjectCN: displayName(cn(signer.subject.attributes)),
    issuerCN: displayName(cn(signer.issuer.attributes)),
    notBefore,
    notAfter,
  };
}

/** Für die verschlüsselte Speicherung: .p12-Bytes (base64) + Passphrase. */
export function encryptCert(
  p12Der: Buffer,
  passphrase: string,
): { p12Enc: string; passEnc: string } {
  return {
    p12Enc: encryptSecret(p12Der.toString("base64")),
    passEnc: encryptSecret(passphrase),
  };
}

/** Entschlüsselt das gespeicherte Zertifikat eines Nutzers (null = keins). */
export function decryptUserCert(u: {
  certP12Enc: string | null;
  certPassEnc: string | null;
}): { p12: Buffer; passphrase: string } | null {
  if (!u.certP12Enc || !u.certPassEnc) return null;
  return {
    p12: Buffer.from(decryptSecret(u.certP12Enc), "base64"),
    passphrase: decryptSecret(u.certPassEnc),
  };
}
