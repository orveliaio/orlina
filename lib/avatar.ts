// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

import sharp from "sharp";
import { unlink } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { absPath, writeStoredFile } from "@/lib/attachments";
import { detectRasterImageFormat, matchesDetectedRasterFormat } from "@/lib/raster-magic";

export function avatarAbsPath(relPath: string): string {
  return absPath(relPath);
}

/** Bild quadratisch zuschneiden, auf 256×256 verkleinern, als WebP speichern. */
export async function processAndSaveAvatar(
  userId: number,
  input: Buffer,
): Promise<string> {
  // Magic Bytes vor sharp prüfen: SVG/SVGZ dürfen librsvg/libxml2 nie erreichen.
  const detected = detectRasterImageFormat(input);
  if (!detected) {
    throw new Error("Nicht unterstütztes Bildformat.");
  }
  // Pixel-Bombe begrenzen + nur einzelne Raster-Bilder.
  const pipeline = sharp(input, { limitInputPixels: 24_000_000 });
  const meta = await pipeline.metadata();
  if (!matchesDetectedRasterFormat(detected, meta)) {
    throw new Error("Nicht unterstütztes Bildformat.");
  }
  const out = await pipeline
    .rotate() // EXIF-Orientierung berücksichtigen
    .resize(256, 256, { fit: "cover" })
    .webp({ quality: 82 })
    .toBuffer();

  const rel = join("avatars", `${userId}-${randomUUID()}.webp`);
  await writeStoredFile(rel, out);
  return rel;
}

export async function deleteAvatarFile(relPath: string): Promise<void> {
  try {
    await unlink(avatarAbsPath(relPath));
  } catch {
    /* schon weg */
  }
}
