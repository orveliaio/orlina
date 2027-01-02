// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

// Dateien ohne Datenbankeintrag. Uploads werden vor der Transaktion geschrieben; endet der Server
// genau dazwischen, bliebe z. B. ein Studierendenausweis dauerhaft liegen, ohne dass ihn jemand
// sehen oder löschen kann.
import { lstat, readdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { pool } from "@/lib/db";
import { absPath } from "@/lib/attachments";
import { TRASH_RETENTION_MS } from "@/lib/trash-retention";
import { unreferencedFiles } from "@/lib/trash";
import { counted } from "@/lib/plural";

/** Ordner mit personenbezogenen Uploads und die Tabelle, deren ID der Unterordner trägt. */
const FOLDERS = [["cards", "cards"], ["inventory", "inventory_items"]] as const;

export async function removeOrphanedUploads(now = new Date()): Promise<number> {
  let removed = 0;
  for (const [folder, table] of FOLDERS) {
    // Nummern, die diese Datenbank nie vergeben hat, gehören nicht zu ihr. Eine versehentlich leere
    // oder zurückgesetzte Datenbank darf deshalb nichts aus einem vorhandenen Uploadordner löschen.
    const last = Number((await pool.query("select pg_sequence_last_value(pg_get_serial_sequence($1,'id')::regclass) as value", [table])).rows[0].value ?? 0);
    for (const id of await readdir(absPath(folder)).catch(() => [] as string[])) {
      if (!/^[1-9]\d{0,9}$/.test(id) || Number(id) > last) continue;
      const old: string[] = [];
      for (const name of await readdir(absPath(join(folder, id))).catch(() => [] as string[])) {
        const info = await lstat(absPath(join(folder, id, name))).catch(() => null);
        if (info?.isFile() && !info.isSymbolicLink() && now.getTime() - info.mtimeMs > TRASH_RETENTION_MS) old.push(join(folder, id, name));
      }
      for (const path of old.length ? await unreferencedFiles(old) : []) {
        await unlink(absPath(path)).then(() => { removed++; }, () => undefined);
      }
    }
  }
  if (removed) console.log(`[uploads] ${counted(removed, "Datei", "Dateien")} ohne Datenbankeintrag entfernt.`);
  return removed;
}
