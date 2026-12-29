// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

import { activeRows } from "@/lib/trash-visibility";
import { and as trashAnd } from "drizzle-orm";
import { and, asc, eq, gte } from "drizzle-orm";
import { db } from "@/lib/db";
import { byText } from "@/lib/db/sort";
import {
  inventoryBoards,
  inventoryItems,
  inventoryOverviewConfig,
} from "@/lib/db/schema";

/** Singleton-Konfiguration (Mindestpreis in Cent); legt sie bei Bedarf an. */
export async function getOverviewMinPrice(): Promise<number> {
  const [row] = await db
    .select()
    .from(inventoryOverviewConfig)
    .where(eq(inventoryOverviewConfig.id, 1))
    .limit(1);
  if (row) return row.minPrice;
  await db
    .insert(inventoryOverviewConfig)
    .values({ id: 1, minPrice: 0 })
    .onConflictDoNothing();
  return 0;
}

export async function setOverviewMinPrice(cents: number): Promise<void> {
  await db
    .insert(inventoryOverviewConfig)
    .values({ id: 1, minPrice: cents })
    .onConflictDoUpdate({
      target: inventoryOverviewConfig.id,
      set: { minPrice: cents },
    });
}

export async function setBoardInOverview(
  boardId: number,
  include: boolean,
): Promise<void> {
  await db
    .update(inventoryBoards)
    .set({ includeInOverview: include })
    .where(eq(inventoryBoards.id, boardId));
}

export type OverviewItem = {
  itemId: number;
  boardId: number;
  boardName: string;
  number: string | null;
  serialNumber: string | null;
  name: string;
  condition: string;
  quantity: number;
  /** Einzelpreis in Cent. */
  price: number | null;
  /** Einzelpreis × Stückzahl. */
  value: number | null;
  purchaseDate: string | null;
  vendor: string | null;
};

/**
 * Alle Artikel (einzeln, ohne Summe zwischendrin) aus den einbezogenen Boards
 * mit Einzelpreis ≥ Mindestpreis; der Gesamtwert berücksichtigt die Stückzahl. Für das Anlagenverzeichnis (gesetzliche Nachweise).
 */
export async function getOverviewItems(): Promise<{
  items: OverviewItem[];
  total: number;
  minPrice: number;
}> {
  const minPrice = await getOverviewMinPrice();
  const rows = await db
    .select({
      itemId: inventoryItems.id,
      boardId: inventoryItems.boardId,
      boardName: inventoryBoards.name,
      number: inventoryItems.number,
      serialNumber: inventoryItems.serialNumber,
      name: inventoryItems.name,
      condition: inventoryItems.condition,
      quantity: inventoryItems.quantity,
      price: inventoryItems.price,
      purchaseDate: inventoryItems.purchaseDate,
      vendor: inventoryItems.vendor,
    })
    .from(inventoryItems)
    .innerJoin(
      inventoryBoards,
      trashAnd(activeRows.inventoryBoards, eq(inventoryBoards.id, inventoryItems.boardId)),
    )
    .where(
      trashAnd(activeRows.inventoryItems, and(
        eq(inventoryBoards.includeInOverview, true),
        gte(inventoryItems.price, minPrice),
      )),
    )
    .orderBy(asc(byText(inventoryBoards.name)), asc(byText(inventoryItems.name)));

  const items = rows.map((r) => ({ ...r, value: r.price == null ? null : r.price * r.quantity }));
  return { items, total: items.reduce((s, r) => s + (r.value ?? 0), 0), minPrice };
}
