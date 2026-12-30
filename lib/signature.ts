// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

import sharp from "sharp";
import { readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { absPath, writeStoredFile } from "@/lib/attachments";
import { detectRasterImageFormat, matchesDetectedRasterFormat } from "@/lib/raster-magic";

export function signatureAbsPath(relPath: string): string {
  return absPath(relPath);
}

/**
 * Unterschriftsbild aufbereiten: Raster-Format prüfen, auf max. 800×320
 * verkleinern (Seitenverhältnis erhalten) und als PNG speichern (behält die
 * Transparenz eines durchsichtigen Hintergrunds). Rein optisch für die
 * Signatur-Box — kryptografisch irrelevant.
 */
export async function processAndSaveSignature(
  userId: number,
  input: Buffer,
): Promise<string> {
  // Magic Bytes vor sharp prüfen, damit SVG/SVGZ nie an librsvg/libxml2 gelangen.
  const detected = detectRasterImageFormat(input);
  if (!detected) {
    throw new Error("Nicht unterstütztes Bildformat.");
  }
  const pipeline = sharp(input, { limitInputPixels: 24_000_000 });
  const meta = await pipeline.metadata();
  if (!matchesDetectedRasterFormat(detected, meta)) {
    throw new Error("Nicht unterstütztes Bildformat.");
  }
  const out = await pipeline
    .rotate()
    .resize(800, 320, { fit: "inside", withoutEnlargement: true })
    .png()
    .toBuffer();

  const rel = join("signatures", `${userId}-${randomUUID()}.png`);
  await writeStoredFile(rel, out);
  return rel;
}

export async function readSignature(relPath: string): Promise<Buffer | null> {
  try {
    return await readFile(signatureAbsPath(relPath));
  } catch {
    return null;
  }
}

export async function deleteSignatureFile(relPath: string): Promise<void> {
  try {
    await unlink(signatureAbsPath(relPath));
  } catch {
    /* schon weg */
  }
}
