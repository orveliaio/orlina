// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

"use client";

import { Icon } from "@/components/ui/Icon";
import { Check, Search } from "lucide-react";
import { PartialList } from "@/components/ui/PartialList";
import { Badge } from "@/components/ui/Badge";
import { useMemo, useState } from "react";
import Link from "next/link";
import type {
  PublicInventoryItem,
  PublicOpt,
} from "@/lib/inventory-public";
import { AvailabilityBadge, QuantityAvailabilityBadge } from "./AvailabilityBadge";
import * as T from "./table";

type Options = {
  category: PublicOpt[];
};

// Eine Tabellenzeile: Einzelstück, Sammel-Posten (Gruppe) oder Mengen-Gegenstand
// (eine Nummer, mehrere Einheiten).
type Row = {
  key: string;
  name: string;
  categoryNames: string[];
  kind: "single" | "group" | "bulk";
  groupName: string | null;
  total: number; // Stückzahl gesamt (bei Gruppe/Menge > 1)
  available: number; // aktuell verfügbare Stückzahl
  item: PublicInventoryItem; // Repräsentant (für Einzel-/Mengen-Anfrage)
};

export function PublicInventoryBoard({
  boardId,
  publicFields,
  items,
  options,
}: {
  boardId: number;
  publicFields: string[];
  items: PublicInventoryItem[];
  options: Options;
}) {
  const [query, setQuery] = useState("");
  const [selectedCats, setSelectedCats] = useState<number[]>([]);

  const showCategory =
    publicFields.includes("category") && options.category.length > 0;

  // Kategorie-Facetten mit Trefferzahl.
  const catCounts = useMemo(() => {
    const m = new Map<number, number>();
    for (const it of items)
      for (const id of it.categoryIds) m.set(id, (m.get(id) ?? 0) + 1);
    return m;
  }, [items]);

  const toggleCat = (id: number) =>
    setSelectedCats((s) =>
      s.includes(id) ? s.filter((x) => x !== id) : [...s, id],
    );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return items.filter((it) => {
      // Die Obergruppe MUSS mitdurchsucht werden: Die Tabelle bündelt Stücke
      // mit gleicher `groupName` zu einer Zeile und zeigt genau diesen Namen an.
      // Ohne ihn im Suchtext fand die Suche nach dem angezeigten Namen nichts,
      // sobald die Obergruppe anders heißt als ihre Einzelstücke („Bierbank"
      // vs. „Bank Nr. 3"). Die interne Ansicht sucht ihn längst mit.
      const hay = `${it.name} ${it.groupName ?? ""} ${it.categoryNames.join(" ")}`;
      if (q && !hay.toLowerCase().includes(q)) return false;
      // Facetten: Treffer, wenn mind. eine gewählte Kategorie zutrifft (ODER).
      if (
        selectedCats.length &&
        !it.categoryIds.some((c) => selectedCats.includes(c))
      )
        return false;
      return true;
    });
  }, [items, query, selectedCats]);

  // Gleiche Obergruppe zu einem Sammel-Posten bündeln (Stückzahl); Stücke
  // ohne Obergruppe bleiben einzeln. Suche und Kategorien entscheiden nur, ob
  // eine Obergruppe erscheint: Eine Anfrage reserviert aus der ganzen Gruppe,
  // also zählen Bestand und Verfügbarkeit immer alle Stücke.
  const rows = useMemo<Row[]>(() => {
    const groupOf = (it: PublicInventoryItem) => (it.groupName ?? "").trim();
    const singles = filtered.filter((it) => !groupOf(it));
    const map = new Map<string, PublicInventoryItem[]>();
    for (const it of filtered) if (groupOf(it)) map.set(groupOf(it), []);
    for (const it of items) map.get(groupOf(it))?.push(it);
    // Stückzahl der Obergruppe = Summe der Einzel-Stückzahlen, NICHT die Anzahl
    // der Datensätze: ein Mitglied mit quantity > 1 zählt entsprechend mehrfach
    // (z. B. 3 + 4 = 7). Verfügbar analog die Summe der freien Mengen.
    const groupRows: Row[] = [...map.entries()].map(([name, its]) => ({
      key: `g:${name}`,
      name,
      categoryNames: its[0].categoryNames,
      kind: "group",
      groupName: name,
      total: its.reduce((s, i) => s + i.quantity, 0),
      available: its.reduce((s, i) => s + i.availableQuantity, 0),
      item: its[0],
    }));
    // Einzel- und Mengen-Gegenstände nutzen dieselbe Mengenquelle wie Gruppen,
    // damit die drei Fälle nicht auseinanderlaufen (bei quantity = 1 ist
    // availableQuantity genau 0 oder 1).
    const singleRows: Row[] = singles.map((it) => ({
      key: `i:${it.id}`,
      name: it.name,
      categoryNames: it.categoryNames,
      kind: it.quantity > 1 ? "bulk" : "single",
      groupName: null,
      total: it.quantity,
      available: it.availableQuantity,
      item: it,
    }));
    return [...groupRows, ...singleRows].sort((a, b) =>
      a.name.localeCompare(b.name),
    );
  }, [filtered, items]);

  return (
    <div className="flex flex-col gap-5 md:flex-row">
      {showCategory && (
        <aside className="md:w-52 md:shrink-0">
          <div className="card p-3 md:sticky md:top-6">
            <div className="mb-2 flex items-center justify-between">
              <h2 className="text-sm font-semibold text-primary">
                Kategorien
              </h2>
              {selectedCats.length > 0 && (
                <button
                  type="button"
                  onClick={() => setSelectedCats([])}
                  className="text-xs font-medium text-link hover:underline"
                >
                  zurücksetzen
                </button>
              )}
            </div>
            <ul className="space-y-0.5">
              {options.category
                .filter((o) => (catCounts.get(o.id) ?? 0) > 0)
                .map((o) => {
                  const active = selectedCats.includes(o.id);
                  return (
                    <li key={o.id}>
                      <button
                        type="button"
                        onClick={() => toggleCat(o.id)}
                        aria-pressed={active}
                        className={`flex min-h-9 w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-sm transition-colors duration-fast ${
                          active
                            ? "bg-selected font-medium text-brand-800"
                            : "text-secondary hover:bg-surface-hover hover:text-primary"
                        }`}
                      >
                        <span className="flex min-w-0 items-center gap-2 [overflow-wrap:anywhere]">
                          <span
                            className={`flex h-4 w-4 shrink-0 items-center justify-center rounded border ${
                              active
                                ? "border-brand-600 bg-brand-600 text-white"
                                : "border-strong bg-surface"
                            }`}
                          >
                            {active ? <Icon icon={Check} size={12} /> : null}
                          </span>
                          {o.name}
                        </span>
                        <span className="text-xs tabular-nums text-muted">
                          {catCounts.get(o.id) ?? 0}
                        </span>
                      </button>
                    </li>
                  );
                })}
            </ul>
          </div>
        </aside>
      )}

      <div className="min-w-0 flex-1 space-y-4">
        <div className="relative w-full sm:max-w-sm">
          <Icon
            icon={Search}
            size={16}
            className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted"
          />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            aria-label="Gegenstände durchsuchen"
            placeholder="Suche (Bezeichnung, Obergruppe) …"
            className="input pl-9"
          />
        </div>

        {items.length === 0 ? (
          <div className="card px-6 py-12 text-center text-sm text-muted">
            Aktuell sind keine Gegenstände vorhanden.
          </div>
        ) : (
          <PartialList id="items" items={rows}>{(shown, more) => <div className={T.tableCard}>
          <div className={T.tableScroll}>
            <table className={T.tableEl}>
              <thead className={T.theadRow}>
                <tr>
                  <th scope="col" className={T.th}>Bezeichnung</th>
                  {showCategory && (
                    <th scope="col" className={`${T.th} max-lg:hidden`}>Kategorie</th>
                  )}
                  <th scope="col" className={`${T.th} max-sm:pl-1`}>Verfügbarkeit</th>
                  <th scope="col" className={`${T.th} max-lg:hidden`}><span className="sr-only">Aktion</span></th>
                </tr>
              </thead>
              <tbody>
                {shown.map((r) => (
                  <tr
                    key={r.key}
                    className="transition-colors duration-fast hover:bg-surface-hover"
                  >
                    <td className={`${T.td} sm:min-w-[13rem] [overflow-wrap:anywhere]`}>
                      <span className="flex flex-wrap items-center gap-x-2 gap-y-1 font-medium text-primary">
                        {r.name || "—"}
                        {r.kind !== "single" && (
                          <Badge tone="neutral" className="tabular-nums">{r.total} Stück</Badge>
                        )}
                      </span>
                      {/* Schmale Fenster: Kategorie und Aktion stehen in den verbleibenden Spalten statt außerhalb des Bildschirms. */}
                      {showCategory && r.categoryNames.length > 0 && <div className="mt-1 lg:hidden">{renderCategories(r.categoryNames)}</div>}
                    </td>
                    {showCategory && (
                      <td className={`${T.td} min-w-[9rem] max-lg:hidden`}>
                        {renderCategories(r.categoryNames)}
                      </td>
                    )}
                    <td className={`${T.td} max-sm:pl-1 sm:whitespace-nowrap`}>
                      {r.kind !== "single" ? (
                        <QuantityAvailabilityBadge available={r.available} total={r.total} />
                      ) : (
                        <AvailabilityBadge
                          availability={r.item.availability}
                          until={r.item.lentUntil}
                        />
                      )}
                      <div className="mt-2 lg:hidden"><RequestLink boardId={boardId} row={r} /></div>
                    </td>
                    <td className={`${T.td} whitespace-nowrap text-right max-lg:hidden`}><RequestLink boardId={boardId} row={r} /></td>
                  </tr>
                ))}
                {rows.length === 0 && (
                  <tr>
                    <td
                      colSpan={showCategory ? 4 : 3}
                      className="px-4 py-10 text-center text-sm text-muted"
                    >
                      Keine Treffer.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
          {more}
          </div>}</PartialList>
        )}
      </div>

    </div>
  );
}

function RequestLink({ boardId, row }: { boardId: number; row: Row }) {
  if (row.available === 0) return <span aria-disabled="true" className="btn-secondary btn-sm cursor-not-allowed opacity-40">Anfragen</span>;
  const query = row.kind === "group" ? `group=${encodeURIComponent(row.groupName as string)}` : `item=${row.item.id}`;
  return <Link href={`/inventar/${boardId}/anfrage?${query}`} className="btn-secondary btn-sm">Anfragen</Link>;
}

function renderCategories(names: string[]) {
  return names.length ? (
    <span className="flex flex-wrap gap-1">
      {names.map((n) => (
        <Badge key={n} tone="neutral">{n}</Badge>
      ))}
    </span>
  ) : (
    <span className={T.empty}>—</span>
  );
}
