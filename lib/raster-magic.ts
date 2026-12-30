// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

export type RasterImageFormat = "png" | "jpeg" | "webp" | "gif" | "tiff" | "avif";

const AVIF_BRANDS = new Set(["avif", "avis"]);

/**
 * Prüft Magic Bytes erlaubter Raster-Bildformate VOR dem Aufruf von sharp/libvips,
 * damit SVG/SVGZ/XML niemals an librsvg/libxml2 übergeben werden.
 */
export function detectRasterImageFormat(input: Buffer): RasterImageFormat | null {
  if (input.length >= 8 &&
    input[0] === 0x89 && input[1] === 0x50 && input[2] === 0x4e && input[3] === 0x47 &&
    input[4] === 0x0d && input[5] === 0x0a && input[6] === 0x1a && input[7] === 0x0a) {
    return "png";
  }
  if (input.length >= 3 && input[0] === 0xff && input[1] === 0xd8 && input[2] === 0xff) {
    return "jpeg";
  }
  if (input.length >= 12 &&
    input.subarray(0, 4).toString("ascii") === "RIFF" &&
    input.subarray(8, 12).toString("ascii") === "WEBP") {
    return "webp";
  }
  if (input.length >= 6) {
    const hdr = input.subarray(0, 6).toString("ascii");
    if (hdr === "GIF87a" || hdr === "GIF89a") return "gif";
  }
  if (input.length >= 4 && (
    (input[0] === 0x49 && input[1] === 0x49 && input[2] === 0x2a && input[3] === 0x00) ||
    (input[0] === 0x4d && input[1] === 0x4d && input[2] === 0x00 && input[3] === 0x2a)
  )) {
    return "tiff";
  }
  if (input.length >= 16 && input.subarray(4, 8).toString("ascii") === "ftyp") {
    const boxSize = input.readUInt32BE(0);
    // Strikte ISO-BMFF-Boxgröße: >= 16, <= 4096, <= Dateigröße und Vielfaches von 4.
    // Erzwingt führende Nullbytes (0x0000xxxx) und schließt XML-/SVG-Polyglots ("<!--ftypavif-->") vollständig aus.
    if (boxSize >= 16 && boxSize <= 4096 && boxSize <= input.length && boxSize % 4 === 0) {
      if (AVIF_BRANDS.has(input.subarray(8, 12).toString("ascii"))) return "avif";
      for (let offset = 16; offset + 4 <= boxSize; offset += 4) {
        if (AVIF_BRANDS.has(input.subarray(offset, offset + 4).toString("ascii"))) return "avif";
      }
    }
  }
  return null;
}

/** Prüft, ob die von sharp/libvips erkannte Metadaten-Klasse zur Magic-Byte-Erkennung passt (AVIF meldet libvips als heif/av1). */
export function matchesDetectedRasterFormat(
  detected: RasterImageFormat,
  meta: { format?: string; compression?: string; pages?: number },
): boolean {
  if ((meta.pages ?? 1) > 1) return false;
  if (detected === "avif") {
    return meta.format === "avif" || (meta.format === "heif" && meta.compression === "av1");
  }
  return meta.format === detected;
}
