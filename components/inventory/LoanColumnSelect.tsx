// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

"use client";

import { startTransition, useState } from "react";
import { useRouter } from "next/navigation";
import { callAction } from "@/components/callAction";
import { Select } from "@/components/Select";
import { setLoanColumnAction } from "@/app/intern/inventar/item/[itemId]/actions";

/**
 * Spalte (Status) der verknüpften Kanban-Karte eines Leihvorgangs direkt per
 * Auswahl ändern — analog zum StatusSelect auf normalen Boards, nur dass hier
 * nach dem Speichern die Leihansicht neu geladen wird (Stufen-Badge/„Aktuelle
 * Spalte" leiten sich daraus ab). Der Spaltenwechsel triggert serverseitig den
 * Leih-Sync (ausgeliehen/zurückgegeben).
 */
export function LoanColumnSelect({
  loanId,
  columns,
  current,
}: {
  loanId: number;
  columns: { id: number; name: string }[];
  current: number;
}) {
  const router = useRouter();
  // Gewählte Spalte nur bis zum neu geladenen Stand; sonst gilt immer der Serverstand.
  const [saving, setSaving] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  return (
    <div>
      <div className="flex items-center gap-2">
        <Select
          ariaLabel="Status des Leihvorgangs"
          className="w-full sm:w-56"
          value={String(saving ?? current)}
          disabled={saving != null}
          options={columns.map((c) => ({ value: String(c.id), label: c.name }))}
          onChange={async (v) => {
            if (Number(v) === current) return;
            setSaving(Number(v));
            setError(null);
            const result = await callAction(() => setLoanColumnAction(loanId, Number(v)));
            if (result.error) {
              setError(result.error);
              setSaving(null);
            } else {
              startTransition(() => {
                router.refresh();
                setSaving(null);
              });
            }
          }}
        />
        {saving != null && <span className="text-xs text-muted">…</span>}
      </div>
      {error && <p role="alert" className="mt-1 max-w-md text-xs text-danger-700">{error}</p>}
    </div>
  );
}
