// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

"use client";

import { useState, useTransition } from "react";
import { callAction } from "@/components/callAction";
import { sanitizeSingleLine } from "@/lib/text";
import {
  updateInventoryNumberingAction,
  type LoanBoardState,
} from "@/app/intern/inventar/[id]/einstellungen/actions";

type FormCfg = {
  enabled: boolean;
  prefix: string;
  year: string;
  separator: string;
  padding: string;
  next: string;
};

/**
 * Vorschau der nächsten Inventarnummer: Präfix, Jahr, dann die (aufgefüllte)
 * Ziffer — leere Blöcke werden übersprungen. Spiegelt buildInventoryNumber
 * (bewusst hier neu, damit die serverseitige lib nicht in den Client-Bundle
 * gezogen wird).
 */
function preview(c: FormCfg): string {
  const n = parseInt(c.next, 10);
  const counter = Number.isFinite(n) ? n : 0;
  const pad = parseInt(c.padding, 10);
  const num =
    Number.isFinite(pad) && pad > 0
      ? String(counter).padStart(pad, "0")
      : String(counter);
  return [c.prefix, c.year, num].filter((p) => p !== "").join(c.separator);
}

function cleanLine(value: string, max: number): string {
  return sanitizeSingleLine(value).slice(0, max);
}

function normalizeCfg(c: FormCfg): FormCfg {
  const padNum = Number.parseInt(c.padding.trim(), 10);
  const nextNum = Number.parseInt(c.next.trim(), 10);
  return {
    enabled: c.enabled,
    prefix: cleanLine(c.prefix, 20),
    year: cleanLine(c.year, 10),
    separator: cleanLine(c.separator, 3) || "_",
    padding: String(Number.isFinite(padNum) ? Math.min(10, Math.max(0, padNum)) : 0),
    next: String(Number.isFinite(nextNum) ? Math.min(1_000_000_000, Math.max(1, nextNum)) : 1),
  };
}

export function InventoryNumberingForm({
  boardId,
  config,
}: {
  boardId: number;
  config: {
    enabled: boolean;
    prefix: string;
    year: string;
    separator: string;
    padding: number;
    next: number;
  };
}) {
  const now: FormCfg = normalizeCfg({ enabled: config.enabled, prefix: config.prefix, year: config.year, separator: config.separator, padding: String(config.padding), next: String(config.next) });
  const incoming = JSON.stringify(now);
  const [c, setC] = useState<FormCfg>(now);
  const [saved, setSaved] = useState(incoming);
  const [seen, setSeen] = useState(incoming);
  const normalizedCurrent = normalizeCfg(c);
  const dirty = JSON.stringify(normalizedCurrent) !== saved;
  // Wie bei den Antragsnummern: Der Zähler läuft mit jedem neuen Gegenstand weiter; was hier
  // nicht selbst geändert wurde (oder nach Normalisierung dem neuen Stand entspricht), folgt dem Server.
  if (incoming !== seen) {
    const before = JSON.parse(saved) as FormCfg;
    setSeen(incoming);
    setSaved(incoming);
    setC((current) => {
      const norm = normalizeCfg(current);
      return Object.fromEntries(Object.entries(now).map(([key, value]) => {
        const k = key as keyof FormCfg;
        return [key, norm[k] === before[k] || norm[k] === value ? value : current[k]];
      })) as FormCfg;
    });
  }
  const set = (patch: Partial<FormCfg>) => setC((p) => ({ ...p, ...patch }));
  const [pending, startTransition] = useTransition();
  const [msg, setMsg] = useState<LoanBoardState>({});

  function save() {
    const submitted = normalizeCfg(c);
    const submittedKey = JSON.stringify(submitted);
    const fd = new FormData();
    fd.set("boardId", String(boardId));
    if (c.enabled) fd.set("enabled", "on");
    fd.set("prefix", c.prefix);
    fd.set("year", c.year);
    fd.set("separator", c.separator);
    fd.set("padding", c.padding);
    // Nur ein selbst geänderter Zähler wird geschrieben; sonst läuft der aktuelle Stand auf dem Server weiter.
    if (submitted.next !== (JSON.parse(saved) as FormCfg).next) fd.set("next", c.next);
    startTransition(async () => {
      setMsg({});
      const res = await callAction(() => updateInventoryNumberingAction({} as LoanBoardState, fd));
      setMsg(res);
      // Ist der neue Stand schon eingetroffen, gilt er; ansonsten normalisierten Stand übernehmen, damit dirty sauber löscht.
      if (!res.error) {
        setSaved((current) => (current === saved ? submittedKey : current));
        setC((live) => (JSON.stringify(normalizeCfg(live)) === submittedKey ? submitted : live));
      }
    });
  }

  return (
    <div className="space-y-4" data-live-refresh-managed data-live-refresh-dirty={dirty || pending}>
      <p className="text-sm text-slate-500">
        Automatisch vergebene Nummer beim Anlegen eines Gegenstands. Format:
        Präfix {c.separator || "_"} Jahr {c.separator || "_"} Ziffer (leere Teile
        werden übersprungen).
      </p>

      <label className="flex items-center gap-3 text-sm font-medium">
        <input
          type="checkbox"
          checked={c.enabled}
          onChange={(e) => set({ enabled: e.target.checked })}
          className="switch"
        />
        Automatische Nummerierung aktiv
      </label>

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
        <div>
          <label className="block"><span className="label">Präfix</span>
          <input
            value={c.prefix}
            onChange={(e) => set({ prefix: e.target.value })}
            className="input"
            placeholder="INV"
          /></label>
        </div>
        <div>
          <label className="block"><span className="label">Jahr</span>
          <input
            value={c.year}
            onChange={(e) => set({ year: e.target.value })}
            className="input"
            placeholder="2026"
          /></label>
        </div>
        <div>
          <label className="block"><span className="label">Trennzeichen</span>
          <input
            value={c.separator}
            onChange={(e) => set({ separator: e.target.value })}
            className="input"
            placeholder="_"
          /></label>
        </div>
        <div>
          <label className="block"><span className="label">Stellen (Auffüllen)</span>
          <input
            value={c.padding}
            onChange={(e) => set({ padding: e.target.value.replace(/[^0-9]/g, "") })}
            inputMode="numeric"
            className="input"
            placeholder="0"
          /></label>
        </div>
        <div>
          <label className="block"><span className="label">Nächste Nummer</span>
          <input
            value={c.next}
            onChange={(e) => set({ next: e.target.value.replace(/[^0-9]/g, "") })}
            inputMode="numeric"
            className="input"
            placeholder="1"
          /></label>
        </div>
      </div>

      <div className="rounded-lg border border-subtle bg-sunken/50 px-3.5 py-3 text-sm">
        Nächste Inventarnummer:{" "}
        <span className="font-semibold tabular-nums text-brand-700">{preview(normalizedCurrent) || "—"}</span>
      </div>

      <div className="flex items-center gap-3">
        <button
          type="button"
          onClick={save}
          disabled={pending}
          className="btn-primary"
        >
          Nummerierung speichern
        </button>
        {msg.error && <span role="alert" className="text-sm text-red-600">{msg.error}</span>}
        {msg.success && (
          <span role="status" className="text-sm text-green-600">{msg.success}</span>
        )}
      </div>
      <p className="text-xs text-slate-500">
        Der Zähler erhöht sich automatisch; Änderungen wirken nur auf neue
        Gegenstände. Bei Jahreswechsel Jahr anpassen und „Nächste Nummer"
        zurücksetzen.
      </p>
    </div>
  );
}
