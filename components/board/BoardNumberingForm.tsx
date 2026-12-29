// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

"use client";

import { useState, useTransition } from "react";
import { callAction } from "@/components/callAction";
import {
  setBoardNumberingAction,
  type State,
} from "@/app/intern/board/[id]/einstellungen/actions";

type FormCfg = {
  enabled: boolean;
  prefix: string;
  year: string;
  code: string;
  separator: string;
  padding: string;
  next: string;
};

function toForm(config: Omit<FormCfg, "padding" | "next"> & { padding: number; next: number }): FormCfg {
  return {
    enabled: config.enabled,
    prefix: config.prefix,
    year: config.year,
    code: config.code,
    separator: config.separator,
    padding: String(config.padding),
    next: String(config.next),
  };
}

function preview(c: FormCfg): string {
  const n = parseInt(c.next, 10);
  const counter = Number.isFinite(n) ? n : 0;
  const pad = parseInt(c.padding, 10);
  const num =
    Number.isFinite(pad) && pad > 0
      ? String(counter).padStart(pad, "0")
      : String(counter);
  const head = `${c.prefix}${num}`;
  return [head, c.year, c.code].filter((p) => p !== "").join(c.separator);
}

export function BoardNumberingForm({
  boardId,
  config,
}: {
  boardId: number;
  config: {
    enabled: boolean;
    prefix: string;
    year: string;
    code: string;
    separator: string;
    padding: number;
    next: number;
  };
}) {
  const incoming = JSON.stringify(toForm(config));
  const [c, setC] = useState<FormCfg>(() => toForm(config));
  const [saved, setSaved] = useState(incoming);
  const [seen, setSeen] = useState(incoming);
  const dirty = JSON.stringify(c) !== saved;
  // Der Zähler läuft mit jeder neuen Karte weiter: Alles, was hier nicht selbst
  // geändert wurde, folgt dem neuen Stand. Sonst setzte das Speichern ihn zurück.
  if (incoming !== seen) {
    const before = JSON.parse(saved) as FormCfg, now = toForm(config);
    setSeen(incoming);
    setSaved(incoming);
    setC((current) => Object.fromEntries(Object.entries(now).map(([key, value]) => {
      const own = current[key as keyof FormCfg];
      return [key, own === before[key as keyof FormCfg] ? value : own];
    })) as FormCfg);
  }
  const set = (patch: Partial<FormCfg>) => setC((p) => ({ ...p, ...patch }));
  const [pending, startTransition] = useTransition();
  const [msg, setMsg] = useState<State>({});

  function save() {
    const fd = new FormData();
    if (c.enabled) fd.set("enabled", "on");
    fd.set("prefix", c.prefix);
    fd.set("year", c.year);
    fd.set("code", c.code);
    fd.set("separator", c.separator);
    fd.set("padding", c.padding);
    // Nur ein selbst geänderter Zähler wird geschrieben; sonst läuft der aktuelle Stand auf dem Server weiter.
    if (c.next !== (JSON.parse(saved) as FormCfg).next) fd.set("next", c.next);
    startTransition(async () => {
      const res = await callAction(() => setBoardNumberingAction(boardId, {} as State, fd));
      setMsg(res);
      // Ist der neue Stand schon eingetroffen, gilt er.
      if (!res.error) setSaved((current) => (current === saved ? JSON.stringify(c) : current));
    });
  }

  return (
    <div className="space-y-4" data-live-refresh-managed data-live-refresh-dirty={dirty || pending}>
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
            placeholder="A"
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
          <label className="block"><span className="label">Kürzel</span>
          <input
            value={c.code}
            onChange={(e) => set({ code: e.target.value })}
            className="input"
            placeholder="KÖT"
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
          <label className="block"><span className="label">Stellen (Padding)</span>
          <input
            value={c.padding}
            onChange={(e) =>
              set({ padding: e.target.value.replace(/[^0-9]/g, "") })
            }
            inputMode="numeric"
            className="input"
            placeholder="0"
          /></label>
        </div>
        <div>
          <label className="block"><span className="label">Nächste Nummer</span>
          <input
            value={c.next}
            onChange={(e) =>
              set({ next: e.target.value.replace(/[^0-9]/g, "") })
            }
            inputMode="numeric"
            className="input"
            placeholder="1"
          /></label>
        </div>
      </div>

      <div className="rounded-md bg-slate-50 p-3 text-sm">
        Nächste Antragsnummer:{" "}
        <span className="font-semibold text-brand-700">{preview(c) || "—"}</span>
      </div>

      <div className="flex items-center gap-3">
        <button
          type="button"
          onClick={save}
          disabled={pending}
          className="btn-primary"
        >
          {"Speichern"}
        </button>
        {msg.error && <span role="alert" className="text-sm text-red-600">{msg.error}</span>}
        {msg.success && (
          <span className="text-sm text-green-600">{msg.success}</span>
        )}
      </div>
      <p className="text-xs text-slate-500">
        Format: Präfix + Zahl, danach Jahr und Kürzel (leere Teile werden
        übersprungen). Der Zähler erhöht sich automatisch; Änderungen wirken nur
        auf neue Karten. Bei Jahreswechsel Jahr anpassen und „Nächste Nummer"
        zurücksetzen.
      </p>
    </div>
  );
}
