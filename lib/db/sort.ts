// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
import { sql, type SQL, type SQLWrapper } from "drizzle-orm";

/**
 * Sortierschlüssel für Namen und Titel: Umlaute stehen bei ihrem Grundbuchstaben, Groß- und
 * Kleinschreibung mischt sich, Zahlen sortieren nach Wert (Migration 0147). Ohne ihn vergleicht
 * PostgreSQL im verwendeten Image Bytes, „Änderung“ stünde hinter „Zebra“.
 */
export const byText = (column: SQLWrapper): SQL => sql`${column} collate "orlina_de"`;
