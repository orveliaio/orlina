// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";

/**
 * Migriert bis einschließlich Migration `last` (Nummer im Dateinamen). Vergleiche
 * „vorher/nachher“ gehören an genau die geprüfte Migration: Gegen den neuesten Stand
 * verglichen, schlügen sie bei jeder späteren zusätzlichen Spalte fehl.
 */
export async function migrateThrough(pool: Pool, last: number): Promise<void> {
  const folder = await mkdtemp(join(tmpdir(), "orlina-migrate-"));
  try {
    const journal = JSON.parse(await readFile("drizzle/meta/_journal.json", "utf8")) as { entries: { idx: number; tag: string }[] };
    journal.entries = journal.entries.filter((entry) => Number(entry.tag.slice(0, 4)) <= last);
    await mkdir(join(folder, "meta"));
    await writeFile(join(folder, "meta/_journal.json"), JSON.stringify(journal));
    for (const entry of journal.entries) await copyFile(`drizzle/${entry.tag}.sql`, join(folder, `${entry.tag}.sql`));
    await migrate(drizzle(pool), { migrationsFolder: folder });
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

/** Danach müssen auch alle späteren Migrationen mit den Testdaten durchlaufen. */
export const migrateToLatest = (pool: Pool) => migrate(drizzle(pool), { migrationsFolder: "drizzle" });
