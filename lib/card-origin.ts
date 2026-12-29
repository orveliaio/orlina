// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
import { sql } from "drizzle-orm";
import { cards } from "@/lib/db/schema";

/**
 * Kam die Karte über ein öffentliches Formular? Der Standort allein genügt nicht: Feedback und Leihanfragen haben
 * keinen, und Anträge verlieren ihn, sobald der Standort endgültig gelöscht ist.
 * Spalten ausdrücklich mit Tabellennamen, sonst bezöge sich `id` in den Unterabfragen auf deren eigene Tabelle.
 */
export const cameFromPublicForm = sql<boolean>`(${cards}.location_id is not null
  or exists (select 1 from application_versions v where v.card_id = ${cards}.id)
  or exists (select 1 from feedback_submissions f where f.card_id = ${cards}.id)
  or exists (select 1 from inventory_loans l where l.card_id = ${cards}.id and l.token is not null))`;
