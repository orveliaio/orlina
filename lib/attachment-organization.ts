// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

import { sanitizeSingleLine } from "@/lib/text";

export type AttachmentFolder = { id: number; name: string };

const WINDOWS_RESERVED = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;

function isWindowsReservedName(name: string): boolean {
  const dot = name.indexOf(".");
  const base = (dot >= 0 ? name.slice(0, dot) : name).replace(/[\s.]+$/, "");
  return WINDOWS_RESERVED.test(base);
}

/** Keep newly entered names portable and unchanged in the cloud archive. */
export function organizationName(raw: unknown): string | null {
  if (typeof raw !== "string" || /[\x00-\x1f\x7f]/.test(raw)) return null;
  const name = sanitizeSingleLine(raw).normalize("NFC");
  if (!name || name.length > 120 || Buffer.byteLength(name, "utf8") > 255 ||
      /[\\/:*?"<>|\x00-\x1f\x7f]/.test(name) || name.startsWith(".") ||
      name.endsWith(".") || name.includes("..") || isWindowsReservedName(name)) return null;
  return name;
}

const portable = (s: string) => s.normalize("NFC")
  .replace(/[\\/:*?"<>|\x00-\x1f\x7f]+/g, "_")
  .replace(/\.{2,}/g, "_").replace(/^\.+/, "")
  .replace(/\s+/g, " ").trim();

function limited(value: string, maxLength: number, maxBytes: number): string {
  let result = "";
  for (const char of value) {
    if (result.length + char.length > maxLength || Buffer.byteLength(result + char, "utf8") > maxBytes) break;
    result += char;
  }
  return result;
}

function defangWindowsReserved(name: string, defangExtension = false): string {
  if (!isWindowsReservedName(name)) return name;
  const cut = limited(name, 119, 254);
  // Falls die Kürzung um 1 Zeichen eine Endung (z. B. `CON.aaa...exe!`) oder Trailing-Dots/-Spaces freilegt, bereinigen.
  const safe = defangExtension && cut.length < name.length
    ? cut.replace(/\.([A-Za-z0-9][A-Za-z0-9_-]*)[\p{Cf}.\s]*$/u, "_$1").replace(/[.\s]+$/, "")
    : cut.replace(/[.\s]+$/, "");
  return `_${safe || "datei"}`;
}

export function sanitizeSegment(s: string): string {
  const cleaned = limited(portable(s), 120, 255).replace(/[.\s]+$/, "");
  return cleaned ? defangWindowsReserved(cleaned) : "ordner";
}

/** Wie `sanitizeSegment`, aber mit erhaltener Dateiendung: Ohne sie ließe sich die Datei nicht mehr öffnen. */
export function sanitizeFileSegment(s: string): string {
  const cleaned = portable(s);
  const extension = /\.[A-Za-z0-9]{1,10}$/.exec(cleaned)?.[0] ?? "";
  const stem = extension && cleaned.slice(0, -extension.length);
  if (!stem) {
    const truncated = limited(cleaned, 120, 255);
    // Verhindern, dass ein 120-Zeichen-Schnitt eine vorher maskierte Endung (z. B. `...exe.!` oder `...exe\u200E!`) am Ende freilegt;
    // bei ungekürzten Namen mit abschließendem Punkt (z. B. `bericht .`, `rechnung.exe .`) ebenfalls bereinigen.
    const safe = truncated.length < cleaned.length
      ? truncated.replace(/\.([A-Za-z0-9][A-Za-z0-9_-]*)[\p{Cf}.\s]*$/u, "_$1").replace(/\.+$/, "")
      : truncated.endsWith(".")
        ? truncated.replace(/\.([A-Za-z0-9][A-Za-z0-9_-]*)[\p{Cf}.\s]*$/u, "_$1").replace(/[.\s]+$/, "")
        : truncated;
    return safe ? defangWindowsReserved(safe, true) : "ordner";
  }
  const safeStem = limited(stem, 120 - extension.length, 255 - extension.length).replace(/[.\s]+$/, "");
  if (!safeStem) return defangWindowsReserved(`datei${extension}`);
  const combined = `${safeStem}${extension}`;
  return isWindowsReservedName(combined)
    ? `_${limited(safeStem, 119 - extension.length, 254 - extension.length).replace(/[.\s]+$/, "") || "datei"}${extension}`
    : combined;
}

function shortenUtf8(value: string, budget: number): string {
  let result = "";
  for (const char of value) {
    if (Buffer.byteLength(result + char, "utf8") > budget) break;
    result += char;
  }
  return result;
}

/** Add a portable conflict suffix before the extension of an archive filename. */
export function archiveConflictName(filename: string, sequence: number): string {
  if (!Number.isSafeInteger(sequence) || sequence < 1) throw new Error("Invalid archive conflict sequence");
  const dot = filename.lastIndexOf(".");
  const base = dot > 0 ? filename.slice(0, dot) : filename;
  const extension = dot > 0 ? filename.slice(dot) : "";
  const suffix = sequence === 1 ? "_Orlina" : `_Orlina_${sequence}`;
  // Reserve the suffix and at least one basename byte even for legacy extensions.
  const ext = shortenUtf8(extension, 254 - Buffer.byteLength(suffix));
  return `${shortenUtf8(base, 255 - Buffer.byteLength(suffix + ext)) || "d"}${suffix}${ext}`;
}

/** Shared cloud/ZIP layout; never overwrite colliding legacy filenames. */
export function attachmentArchiveLayout<T extends { id: number; filename: string; folderId: number | null }>(
  folders: AttachmentFolder[], files: T[],
): { directories: string[]; files: { attachment: T; name: string }[] } {
  function reserve(name: string, id: number, used: Set<string>): string {
    let candidate = shortenUtf8(name, 255);
    let count = 0;
    const dot = name.lastIndexOf(".");
    const base = dot > 0 ? name.slice(0, dot) : name;
    const ext = dot > 0 ? name.slice(dot) : "";
    while (used.has(candidate.toLocaleLowerCase("en-US"))) {
      const discriminator = ` (${id}${count++ ? `-${count}` : ""})`;
      // Legacy extensions can themselves exceed the component byte limit.
      // Reserve the unique suffix first and leave room for a basename.
      const suffix = `${discriminator}${shortenUtf8(ext, 254 - Buffer.byteLength(discriminator))}`;
      candidate = `${shortenUtf8(base, 255 - Buffer.byteLength(suffix))}${suffix}`;
    }
    used.add(candidate.toLocaleLowerCase("en-US"));
    return candidate;
  }
  const rootUsed = new Set<string>();
  const names = new Map<number, string>();
  for (const folder of [...folders].sort((a, b) => a.id - b.id)) {
    names.set(folder.id, reserve(sanitizeSegment(folder.name), folder.id, rootUsed));
  }
  const folderUsed = new Map<number, Set<string>>();
  const entries = [...files].sort((a, b) => a.id - b.id).map((attachment) => {
    const folder = attachment.folderId == null ? null : names.get(attachment.folderId);
    if (attachment.folderId != null && !folder) throw new Error("Unknown attachment folder");
    const occupied = folder ? (folderUsed.get(attachment.folderId!) ?? new Set<string>()) : rootUsed;
    const filename = reserve(sanitizeFileSegment(attachment.filename), attachment.id, occupied);
    if (folder) folderUsed.set(attachment.folderId!, occupied);
    return { attachment, name: folder ? `${folder}/${filename}` : filename };
  });
  return { directories: [...names.values()], files: entries };
}
