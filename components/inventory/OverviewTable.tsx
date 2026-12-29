// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

import { conditionClass, conditionLabel } from "@/lib/inventory-condition";
import type { OverviewItem } from "@/lib/inventory-overview";
import * as T from "./table";

const DASH = <span className={T.empty}>—</span>;

/** Anlagenverzeichnis (Gesamtinventar) als Tabelle — intern und im Admin-Panel. */
export function OverviewTable({ items, total }: { items: OverviewItem[]; total: number }) {
  return (
    <div className={T.tableCard}>
      <div className={T.tableScroll}>
        <table className={T.tableEl}>
          <thead className={T.theadRow}>
            <tr>
              <th scope="col" className={T.th}>Inventar</th>
              <th scope="col" className={T.th}>Bezeichnung, Nummern</th>
              <th scope="col" className={T.th}>Zustand</th>
              <th scope="col" className={T.th}>Kauf</th>
              <th scope="col" className={T.thRight}>Stückzahl</th>
              <th scope="col" className={T.thRight}>Einzelpreis</th>
              <th scope="col" className={T.thRight}>Gesamtpreis</th>
            </tr>
          </thead>
          <tbody>
            {items.map((it) => (
              <tr key={it.itemId} className="transition-colors duration-fast hover:bg-surface-hover">
                <td className={`${T.tdMuted} min-w-[7rem]`}>{it.boardName}</td>
                <td className={`${T.td} min-w-[13rem]`}>
                  <span className="block font-medium text-primary">{it.name}</span>
                  {(it.number || it.serialNumber) && <span className="block text-small tabular-nums text-secondary">
                    {[it.number && `Inv.-Nr. ${it.number}`, it.serialNumber && `Seriennr. ${it.serialNumber}`].filter(Boolean).join(" · ")}
                  </span>}
                </td>
                <td className={`${T.td} whitespace-nowrap`}>
                  <span className={`inline-flex h-6 items-center whitespace-nowrap rounded-md px-2 text-xs font-medium ${conditionClass(it.condition)}`}>
                    {conditionLabel(it.condition)}
                  </span>
                </td>
                <td className={`${T.tdMuted} min-w-[8rem]`}>
                  {it.purchaseDate && <span className="block whitespace-nowrap tabular-nums">{T.formatIsoDate(it.purchaseDate)}</span>}
                  {it.vendor && <span className="block text-small">{it.vendor}</span>}
                  {!it.purchaseDate && !it.vendor && DASH}
                </td>
                <td className={T.tdRight}>{it.quantity}</td>
                <td className={T.tdRight}>{it.price == null ? DASH : T.formatEuro(it.price)}</td>
                <td className={`${T.tdRight} font-medium`}>{it.value == null ? DASH : T.formatEuro(it.value)}</td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr className={T.tfootRow}>
              <td className="border-t-2 px-4 py-3" colSpan={6}>Gesamtwert</td>
              <td className="whitespace-nowrap border-t-2 px-4 py-3 text-right tabular-nums">{T.formatEuro(total)}</td>
            </tr>
          </tfoot>
        </table>
      </div>
    </div>
  );
}
