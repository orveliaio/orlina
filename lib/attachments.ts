// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

import { mkdir, unlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { env } from "@/lib/env";
import { MAX_UPLOAD_BYTES, type AttachmentKind } from "@/lib/constants";
import { sanitizeSingleLine } from "@/lib/text";
import { sanitizeFileSegment } from "@/lib/attachment-organization";

// Bausteine für den automatischen DATEINAMEN — bewusst NICHT identisch mit
// `ATTACHMENT_KIND_LABELS` (lib/constants.ts): hier ohne Leerzeichen
// („AnlageA"), damit Dateinamen wie „A03_2026_AnlageA.pdf" entstehen. Wer die
// Anzeige-Beschriftung ändert, ändert damit absichtlich NICHT die Dateinamen
// bereits abgelegter oder künftiger Anhänge.
//
// 'other' (Weitere PDFs / Quittungen) ist bewusst NICHT enthalten → bleibt
// unter seinem Originalnamen. Nur explizite öffentliche Quittungsuploads
// erhalten in lib/public-workflow.ts das fortlaufende Quittungsschema.
const SLOT_LABEL: Partial<Record<AttachmentKind, string>> = {
  finance_request: "Finanzantrag",
  annex_a: "AnlageA",
  annex_b: "AnlageB",
  student_card: "Studierendenausweis",
};

/** Endung (mit Punkt, klein) aus einem bereinigten Dateinamen; "" wenn keine plausible. */
function extensionOf(name: string): string {
  const cleaned = sanitizeSingleLine(name);
  const dot = cleaned.lastIndexOf(".");
  if (dot <= 0) return "";
  const ext = cleaned.slice(dot).toLowerCase();
  return /^\.[a-z0-9]{1,8}$/.test(ext) ? ext : "";
}

/**
 * Endung für die Upload-Prüfung: bereinigt wie `displayFileName`, entfernt unsichtbare
 * Formatierungszeichen (`\p{Cf}`) sowie nachgestellte Punkte/Leerzeichen (Windows) und
 * erkennt Endungen beliebiger Länge (z. B. `.powershell`).
 */
function uploadExtensionOf(name: string): string {
  const normalized = displayFileName(name).replace(/\p{Cf}+/gu, "").replace(/[.\s]+$/, "");
  const dot = normalized.lastIndexOf(".");
  if (dot < 0) return "";
  const ext = normalized.slice(dot).toLowerCase();
  return /^\.[a-z0-9][a-z0-9_-]*$/.test(ext) ? ext : "";
}

/**
 * Anzeigename eines benannten Slot-Anhangs: `<Antragsnummer>_<Label><ext>`
 * (z. B. „A03_2026_KÖT_Finanzantrag.pdf"). Die Endung wird aus dem hoch-
 * geladenen Original übernommen (Ausweis kann PNG/JPG sein). Ohne Antrags-
 * nummer entfällt der Präfix (nur `<Label><ext>`). Für 'other' bleibt der
 * Originalname unverändert. Umlaute bleiben erhalten; nur pfad-/header-
 * unsichere Zeichen werden entschärft.
 */
export function slotFileName(
  kind: AttachmentKind,
  originalName: string,
  cardNumber: string | null,
): string {
  const label = SLOT_LABEL[kind];
  if (!label) return originalName; // 'other' unverändert
  const num = cardNumber?.trim();
  const base = num ? `${num}_${label}` : label;
  return `${base.replace(/[\\/\r\n"]+/g, "_")}${extensionOf(originalName)}`;
}

/**
 * Anzeigename einer nachgereichten Quittung: `<Antragsnummer>_Q<n><ext>`
 * (ohne Antragsnummer nur `Q<n>`). Die Endung stammt aus dem Original.
 */
export function receiptFileName(
  cardNumber: string | null,
  index: number,
  originalName: string,
): string {
  const num = cardNumber?.trim();
  const base = num ? `${num}_Q${index}` : `Q${index}`;
  return `${base.replace(/[\\/\r\n"]+/g, "_")}${extensionOf(originalName)}`;
}

/**
 * Nächste freie Q-Nummer aus den vorhandenen Quittungs-Dateinamen — Lücken
 * zuerst: löscht das Gremium z. B. Q2, bekommt die nächste neue Datei wieder Q2.
 * Bereits vorhandene Dateien werden NICHT umbenannt; nur Namen, die dem Schema
 * folgen, zählen für die Nummernvergabe.
 */
export function nextReceiptIndex(
  cardNumber: string | null,
  existingFilenames: string[],
): number {
  const num = cardNumber?.trim();
  const prefix = (num ? `${num}_Q` : "Q").replace(/[\\/\r\n"]+/g, "_");
  const escaped = prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`^${escaped}(\\d+)(?:\\.[a-z0-9]+)?$`, "i");
  const used = new Set<number>();
  for (const f of existingFilenames) {
    const m = re.exec(f);
    if (m) used.add(Number(m[1]));
  }
  let n = 1;
  while (used.has(n)) n++;
  return n;
}

const EXT_MIME: Record<string, string> = {
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
};

/** Zulässige Endungen je Typ; Windows speichert Bilder aus dem Browser häufig als .jfif. */
const MIME_EXTENSIONS: Record<string, string[]> = {
  "application/pdf": [".pdf"],
  "image/png": [".png"],
  "image/jpeg": [".jpg", ".jpeg", ".jfif", ".jpe", ".pjpeg", ".pjp"],
};

/** MIME ermitteln (Browser-Typ, sonst Endung). */
export function resolveMime(file: File): string {
  if (file.type) return file.type;
  const dot = file.name.lastIndexOf(".");
  const ext = dot >= 0 ? file.name.slice(dot).toLowerCase() : "";
  return EXT_MIME[ext] ?? "application/octet-stream";
}

// Antragsformular-Dokumente werden mit einer aus der (bereits whitelisted)
// ENDUNG abgeleiteten MIME gespeichert/ausgeliefert — NIE mit dem fälschbaren
// Browser-Typ. So kann z. B. keine als „x.png" getarnte SVG als image/svg+xml
// inline laufen (Stored-XSS). Unbekannt → octet-stream (Download).
const FORM_DOC_MIME: Record<string, string> = {
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".doc": "application/msword",
  ".docx":
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".ppt": "application/vnd.ms-powerpoint",
  ".pptx":
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".odt": "application/vnd.oasis.opendocument.text",
  ".ods": "application/vnd.oasis.opendocument.spreadsheet",
  ".odp": "application/vnd.oasis.opendocument.presentation",
  ".txt": "text/plain; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
};

/** Sichere MIME für Antragsformular-Dokumente aus der Endung (nicht dem Browser). */
export function formDocMime(filename: string): string {
  return FORM_DOC_MIME[extensionOf(filename)] ?? "application/octet-stream";
}

/**
 * RFC-5987-konformer Content-Disposition-Wert. HTTP-Header-Werte sind Latin-1 —
 * ein Dateiname mit Nicht-ASCII (z. B. „Ö") lässt `new Response(...)` sonst
 * werfen (→ 500). Daher: reiner ASCII-Fallback (filename=) PLUS UTF-8-Variante
 * (filename*=), sodass Browser den korrekten Originalnamen anzeigen.
 */
export function contentDisposition(
  filename: string,
  type: "inline" | "attachment" = "attachment",
): string {
  // Ein beim Kürzen halbiertes Emoji ließe encodeURIComponent werfen.
  const name = filename.replace(/\p{Surrogate}/gu, "");
  const ascii =
    name
      .normalize("NFKD")
      .replace(/[^\x20-\x7E]/g, "") // alles außerhalb druckbarem ASCII raus
      .replace(/["\\]/g, "_")
      .trim() || "datei";
  return `${type}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

/** Upload validieren. Gibt Fehlermeldung zurück oder null. */
export function validateUpload(file: File, allowedMime: string[]): string | null {
  if (!file || file.size === 0) return "Keine Datei ausgewählt.";
  if (file.size > MAX_UPLOAD_BYTES)
    return `Datei zu groß (max. ${Math.round(MAX_UPLOAD_BYTES / 1024 / 1024)} MB).`;
  const mime = resolveMime(file);
  if (!allowedMime.includes(mime)) {
    return "Dateityp nicht erlaubt.";
  }
  // Den Typ meldet der Client. Im Karten-ZIP und in der Nextcloud behält die Datei ihren bereinigten Namen:
  // Eine als PDF gemeldete „Rechnung.exe “, „.cmd“ oder „Rechnung.bat\u200B“ ließe sich dort per Doppelklick starten.
  // Auch den gekürzten Archivnamen prüfen, damit Upload-Filter und ZIP-/Nextcloud-Name nie auseinanderlaufen.
  const disallowed = (ext: string) => Boolean(ext && !/^\.?\d+$/.test(ext) && !MIME_EXTENSIONS[mime]?.includes(ext));
  const cleanedName = displayFileName(file.name);
  if (disallowed(uploadExtensionOf(cleanedName)) || disallowed(uploadExtensionOf(sanitizeFileSegment(cleanedName)))) {
    return "Dateityp nicht erlaubt. Die Dateiendung passt nicht zum Inhalt.";
  }
  return null;
}

/** Dateiname für den Speicherpfad: nur ASCII und höchstens 120 Zeichen, damit das Dateisystem ihn immer annimmt. */
export function diskFileName(name: string): string {
  return name.replace(/[^\w.\- ]+/g, "_").slice(0, 120) || "datei";
}

/**
 * ANZEIGE-Name eines Uploads für die Datenbank — Eingangsbereinigung wie bei
 * allen freien Nutzertexten (`lib/text.ts`): Der Dateiname kommt bei
 * öffentlichen Uploads (Studierendenausweis der Leih-Anfrage, unterschriebener
 * Leihvertrag) direkt vom Client und kann NUL und andere Steuerzeichen
 * enthalten. NUL lehnt PostgreSQL ab — der Insert der Anhang-Zeile warf dann
 * einen von außen auslösbaren 500. Der DISK-Pfad war davon nie betroffen
 * (`diskFileName` oben ist strenger); hier geht es nur um den gespeicherten
 * Anzeigenamen.
 */
export function displayFileName(raw: string): string {
  const cleaned = (sanitizeSingleLine(raw) || "datei").normalize("NFC");
  if (Buffer.byteLength(cleaned) <= 255) return cleaned;

  // Keep a short, whitelisted extension while bounding database values and
  // Content-Disposition headers. Iterate by Unicode code point so surrogate
  // pairs are never split in the middle.
  const extension = extensionOf(cleaned);
  const base = extension ? cleaned.slice(0, -extension.length) : cleaned;
  const byteBudget = 255 - Buffer.byteLength(extension);
  let truncated = "";
  for (const char of base) {
    if (Buffer.byteLength(truncated + char) > byteBudget) break;
    truncated += char;
  }
  const trimmedBase = truncated.trim();
  // Verhindern, dass die 255-Byte-Kürzung ohne bekannte Endung eine maskierte Dateiendung (z. B. `...exe!`) freilegt
  // oder mit Endung doppelte Punkte (`..pdf`) erzeugt.
  const safeBase = extension
    ? trimmedBase.replace(/[.\s]+$/, "")
    : trimmedBase.replace(/\.([A-Za-z0-9][A-Za-z0-9_-]*)[\p{Cf}.\s]*$/u, "_$1").replace(/\.+$/, "");
  return `${safeBase || "datei"}${extension}`;
}

export function absPath(relPath: string): string {
  const root = resolve(env.UPLOAD_DIR);
  const full = resolve(root, relPath);
  if (full !== root && !full.startsWith(root + sep)) {
    throw new Error("Ungültiger Dateipfad.");
  }
  return full;
}

/** Schreibt eine neue Datei. Bricht das Schreiben ab (z. B. voller Datenträger), bleibt kein Teilstück liegen. */
export async function writeStoredFile(relPath: string, bytes: Buffer): Promise<void> {
  const path = absPath(relPath);
  await mkdir(dirname(path), { recursive: true });
  try {
    await writeFile(path, bytes, { flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") await unlink(path).catch(() => undefined);
    throw error;
  }
}

/** Gespeicherte Datei inkl. SHA-256 der geschriebenen Bytes (für das Dateiprotokoll). */
export type StoredFile = { relPath: string; filename: string; mime: string; size: number; sha256: string };
const sha256Of = (buf: Buffer) => createHash("sha256").update(buf).digest("hex");

/** Datei eines Antrags speichern; gibt relativen Pfad + Metadaten zurück. */
export async function saveAntragFile(
  cardId: number,
  file: File,
): Promise<StoredFile> {
  const buf = Buffer.from(await file.arrayBuffer());
  const rel = join(
    "cards",
    String(cardId),
    `${randomUUID()}-${diskFileName(file.name)}`,
  );
  await writeStoredFile(rel, buf);
  return {
    relPath: rel,
    filename: displayFileName(file.name),
    mime: resolveMime(file),
    size: buf.length,
    sha256: sha256Of(buf),
  };
}

/** Generischer Datei-Upload in ein Unterverzeichnis (z. B. „form-documents"). */
export async function saveNamedFile(
  subdir: string,
  file: File,
): Promise<StoredFile> {
  const buf = Buffer.from(await file.arrayBuffer());
  const rel = join(subdir, `${randomUUID()}-${diskFileName(file.name)}`);
  await writeStoredFile(rel, buf);
  return {
    relPath: rel,
    filename: displayFileName(file.name),
    mime: resolveMime(file),
    size: buf.length,
    sha256: sha256Of(buf),
  };
}

/** Wie saveNamedFile, aber für bereits aufbereitete Bytes (z. B. signiertes PDF). */
export async function saveNamedBuffer(
  subdir: string,
  filename: string,
  buf: Buffer,
  mime: string,
): Promise<StoredFile> {
  const rel = join(subdir, `${randomUUID()}-${diskFileName(filename)}`);
  await writeStoredFile(rel, buf);
  return { relPath: rel, filename, mime, size: buf.length, sha256: sha256Of(buf) };
}

/** Wie saveAntragFile, aber für bereits aufbereitete Bytes (z. B. signiertes PDF). */
export async function saveAntragBuffer(
  cardId: number,
  filename: string,
  buf: Buffer,
  mime: string,
): Promise<StoredFile> {
  const rel = join(
    "cards",
    String(cardId),
    `${randomUUID()}-${diskFileName(filename)}`,
  );
  await writeStoredFile(rel, buf);
  return { relPath: rel, filename, mime, size: buf.length, sha256: sha256Of(buf) };
}

export async function deleteStoredFile(relPath: string): Promise<void> {
  try {
    await unlink(absPath(relPath));
  } catch {
    // Datei evtl. schon weg — ignorieren.
  }
}
