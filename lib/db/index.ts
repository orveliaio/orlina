// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

import { AsyncLocalStorage } from "node:async_hooks";
import { Pool, type PoolClient } from "pg";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { env } from "@/lib/env";
import * as schema from "./schema";

const globalForDb = globalThis as unknown as {
  __pgPool?: Pool;
  __pgHeldConnections?: AsyncLocalStorage<number>;
};

/** Obergrenze fürs Warten auf eine freie Verbindung: lieber ein Fehler als eine dauerhaft hängende Anfrage. */
const CONNECT_TIMEOUT_MS = 30_000;

/**
 * Wie viele Verbindungen der laufende Code bereits hält (offene Transaktionen,
 * `withConnection`). Prozessweit geteilt wie der Pool: Bei mehreren Kopien dieses
 * Moduls (Hot Reload) sähe der Pool sonst den Zähler einer anderen Kopie.
 */
const heldConnections = (globalForDb.__pgHeldConnections ??= new AsyncLocalStorage<number>());
/** Tiefer verschachtelt der Code nicht; weitere Ebenen teilen sich den letzten Pool. */
const MAX_DEPTH = 4;

type ConnectCallback = (err: Error | undefined, client: PoolClient | undefined, done: (release?: unknown) => void) => void;

function basePool(): Pool {
  const p = new Pool({ connectionString: env.DATABASE_URL, connectionTimeoutMillis: CONNECT_TIMEOUT_MS });
  // WICHTIG: Ohne 'error'-Handler beendet ein Fehler auf einem idle Client
  // (DB-Neustart, Netzabbruch, Server-Idle-Timeout) den GESAMTEN Node-Prozess.
  // Hier nur loggen — der Pool ersetzt defekte Verbindungen selbst.
  p.on("error", (err) => {
    console.error("[pg pool] idle client error:", err.message);
  });
  return p;
}

/**
 * Viele Rechteprüfungen fragen innerhalb einer offenen Transaktion über das
 * globale `db` nach, brauchen also eine ZWEITE Verbindung. Kämen beide aus
 * demselben Pool, warteten bei genügend parallelen Anfragen alle Transaktionen
 * gegenseitig auf eine freie Verbindung, und die ganze App stünde dauerhaft still
 * (PostgreSQL erkennt das nicht als Deadlock). Jede Verschachtelungstiefe hat
 * deshalb einen eigenen, erst bei Bedarf angelegten Pool: Wer eine Verbindung der
 * Tiefe n hält, wartet nur auf tiefere Pools, nie auf den eigenen.
 */
function createPool(): Pool {
  const main = basePool();
  const levels: Pool[] = [main];
  const connectMain = main.connect.bind(main) as (callback?: ConnectCallback) => Promise<PoolClient> | void;
  const endMain = main.end.bind(main) as () => Promise<void>;
  // Pool.query() ruft intern ebenfalls connect() auf.
  main.connect = ((callback?: ConnectCallback) => {
    const depth = Math.min(heldConnections.getStore() ?? 0, MAX_DEPTH);
    if (depth === 0) return callback ? connectMain(callback) : connectMain();
    const level = (levels[depth] ??= basePool());
    return callback ? level.connect(callback as never) : level.connect();
  }) as typeof main.connect;
  main.end = (async () => {
    await Promise.all([endMain(), ...levels.slice(1).map((level) => level?.end())]);
  }) as typeof main.end;
  return main;
}

/** Führt `work` als Halter einer Verbindung aus (siehe createPool). */
function whileHolding<T>(work: () => Promise<T>): Promise<T> {
  return heldConnections.run((heldConnections.getStore() ?? 0) + 1, work);
}

export const pool: Pool = globalForDb.__pgPool ?? createPool();

if (process.env.NODE_ENV !== "production") {
  globalForDb.__pgPool = pool;
}

export const db: NodePgDatabase<typeof schema> = drizzle(pool, { schema });

const runTransaction = db.transaction.bind(db);
db.transaction = ((work, config) =>
  runTransaction((tx) => whileHolding(() => work(tx)), config)) as typeof db.transaction;

/**
 * Eine Verbindung aus dem Pool über mehrere Schritte halten (Sitzungssperren,
 * eigene BEGIN/COMMIT-Blöcke). Immer statt `pool.connect()` verwenden, damit
 * verschachtelte Abfragen den Pool der nächsten Tiefe nutzen und die Verbindung sicher
 * zurückgegeben wird.
 */
export async function withConnection<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let failed = false;
  try {
    return await whileHolding(() => work(client));
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    // Bei einem Fehler (z. B. fehlgeschlagenes ROLLBACK oder pg_advisory_unlock) Client verwerfen
    // statt ihn in unbekanntem Zustand zurück in den Pool zu legen.
    client.release(failed);
  }
}

export { schema };
