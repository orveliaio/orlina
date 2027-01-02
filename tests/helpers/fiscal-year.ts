// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
import { pool } from "../../lib/db";

/**
 * Ein Haushaltsjahr, das es samt den beiden Jahren davor und danach noch nicht gibt. Zufällig gewählte Jahre
 * stießen zwischen den Testdateien regelmäßig zusammen („Das Haushaltsjahr … gibt es bereits“).
 */
export async function freeFiscalYear(): Promise<number> {
  for (let attempt = 0; attempt < 500; attempt++) {
    const year = 2100 + Math.floor(Math.random() * 7800);
    const { rows } = await pool.query("select 1 from fiscal_years where year between $1 and $2 limit 1", [year - 2, year + 2]);
    if (!rows.length) return year;
  }
  throw new Error("Kein freies Haushaltsjahr gefunden.");
}
