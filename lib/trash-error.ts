// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
export class TrashError extends Error {
  constructor(message: string) { super(message); this.name = "TrashError"; }
}

const TRASH_LOCK_NS = 0x5452; // "TR"

/**
 * Serialisiert Wiederherstellen und endgültiges Löschen. Als ERSTE Sperre der Transaktion nehmen: Jeder dieser
 * Vorgänge sperrt erst seinen eigenen Papierkorb-Eintrag und dann Fachzeilen, das Löschen eines übergeordneten
 * Eintrags (Board, Sitzung, Register …) dagegen erst die Zeilen und zuletzt die Einträge seiner Kinder. Liefen
 * zwei davon zugleich, brach PostgreSQL einen als Deadlock ab.
 */
export const lockTrashChanges = (client: { query: (text: string, values: unknown[]) => Promise<unknown> }) =>
  client.query("select pg_advisory_xact_lock($1::int,$2::int)", [TRASH_LOCK_NS, 0]);
