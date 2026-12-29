// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

import { getCurrentUser } from "@/lib/auth";
import {
  canAccessInventoryBoard,
  getInventoryBoardById,
} from "@/lib/inventory";
import {
  listInventoryItems,
  type InventoryItemView,
} from "@/lib/inventory-items";
import { conditionLabel } from "@/lib/inventory-condition";
import { getVisibleInventoryFieldKeys, type InventoryFieldKey } from "@/lib/inventory-fields";
import { contentDisposition } from "@/lib/attachments";
import { buildCsv } from "@/lib/csv";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

function euro(cents: number | null): string {
  return cents == null ? "" : (cents / 100).toFixed(2).replace(".", ",");
}

function availabilityText(it: InventoryItemView): string {
  if (it.condition !== "active") return conditionLabel(it.condition);
  if (!it.lendable) return "nicht entleihbar";
  if (it.quantity > 1) return `${it.availableQuantity} von ${it.quantity} verfügbar`;
  return it.availability === "available" ? "verfügbar" : "entliehen";
}

const COMPARATORS: Record<
  string,
  (a: InventoryItemView, b: InventoryItemView) => number
> = {
  name: (a, b) => a.name.localeCompare(b.name, "de"),
  number: (a, b) => (a.number ?? "").localeCompare(b.number ?? "", "de"),
  category: (a, b) =>
    (a.categoryNames[0] ?? "").localeCompare(b.categoryNames[0] ?? "", "de"),
  location: (a, b) =>
    (a.locationName ?? "").localeCompare(b.locationName ?? "", "de"),
  price: (a, b) => (b.price ?? -1) - (a.price ?? -1), // teuerste zuerst
  purchase_date: (a, b) =>
    (a.purchaseDate ?? "").localeCompare(b.purchaseDate ?? ""),
  condition: (a, b) => a.condition.localeCompare(b.condition),
};

// Spalten mit ihrem Inventarfeld; ohne Feld immer enthalten.
const COLUMNS: { field?: InventoryFieldKey; label: string; value: (it: InventoryItemView) => string | number | null }[] = [
  { field: "number", label: "Inventarnummer", value: (it) => it.number },
  { field: "serial_number", label: "Seriennummer", value: (it) => it.serialNumber },
  { label: "Bezeichnung", value: (it) => it.name },
  { field: "group", label: "Obergruppe", value: (it) => it.groupName },
  { label: "Stückzahl", value: (it) => it.quantity },
  { field: "category", label: "Kategorien", value: (it) => it.categoryNames.join(", ") },
  { field: "location", label: "Standort", value: (it) => it.locationName },
  { field: "condition", label: "Zustand", value: (it) => conditionLabel(it.condition) },
  { field: "lendable", label: "Entleihbar", value: (it) => (it.lendable ? "ja" : "nein") },
  { field: "availability", label: "Verfügbarkeit", value: availabilityText },
  { field: "current_holder", label: "Aktuell bei", value: (it) => it.activeBorrower },
  { field: "price", label: "Einzelpreis (EUR)", value: (it) => euro(it.price) },
  { field: "purchase_date", label: "Kaufdatum", value: (it) => it.purchaseDate },
  { field: "vendor", label: "Händler", value: (it) => it.vendor },
  { field: "notes", label: "Notizen", value: (it) => it.notes },
];

/**
 * CSV-Export der gesamten Inventarliste eines Boards (nach Sortierung). Wie die
 * Ansicht enthält er nur die am Inventar eingeschalteten Felder.
 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const user = await getCurrentUser();
  if (!user) return new Response("Unauthorized", { status: 401 });

  const { id } = await params;
  const board = await getInventoryBoardById(Number(id));
  if (!board || !(await canAccessInventoryBoard(user, board))) {
    return new Response("Not found", { status: 404 });
  }

  const visible = await getVisibleInventoryFieldKeys(board.id);
  const requested = new URL(request.url).searchParams.get("sort") ?? "name";
  // Auch die Reihenfolge verriete sonst etwas über ein ausgeblendetes Feld.
  const sort = Object.hasOwn(COMPARATORS, requested) && visible.has(requested) ? requested : "name";
  const items = (await listInventoryItems(board.id)).sort(COMPARATORS[sort]);
  const columns = COLUMNS.filter((column) => !column.field || visible.has(column.field));
  const header = columns.map((column) => column.label);
  const rows = items.map((it) => columns.map((column) => column.value(it)));

  // BOM + Semikolon → Excel (DE) öffnet Umlaute und Spalten korrekt.
  const csv = buildCsv([header, ...rows]);

  const safeName = board.name.replace(/[^\w.-]+/g, "_").slice(0, 60) || "inventar";
  const filename = `inventar-${safeName}-${sort}.csv`;

  return new Response(csv, {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": contentDisposition(filename, "attachment"),
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "no-store",
    },
  });
}
