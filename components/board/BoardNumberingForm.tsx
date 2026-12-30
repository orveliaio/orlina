// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

"use client";

import { useState, useTransition } from "react";
import { callAction } from "@/components/callAction";
import { sanitizeSingleLine } from "@/lib/text";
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

function cleanLine(value: string, max: number): string {
  return sanitizeSingleLine(value).slice(0, max);
}

function normalizeCfg(c: FormCfg): FormCfg {
  const padRaw = c.padding.trim();
  const nextRaw = c.next.trim();
  return {
    enabled: c.enabled,
    prefix: cleanLine(c.prefix, 30),
    year: cleanLine(c.year, 20),
    code: cleanLine(c.code, 30),
    separator: cleanLine(c.separator, 5),
    padding: padRaw === "" ? "0" : String(Math.max(0, Math.min(10, Number(padRaw) || 0))),
    next: /^\d+$/.test(nextRaw) ? String(Number(nextRaw)) : nextRaw,
  };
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
  const incomingCfg = normalizeCfg(toForm(config));
  const incoming = JSON.stringify(incomingCfg);
  const [c, setC] = useState<FormCfg>(() => incomingCfg);
  const [saved, setSaved] = useState(incoming);
  const [seen, setSeen] = useState(incoming);
  const normalizedCurrent = normalizeCfg(c);
  const dirty = JSON.stringify(normalizedCurrent) !== saved;
  // Der Zähler läuft mit jeder neuen Karte weiter: Alles, was hier nicht selbst
  // geändert wurde (oder nach Normalisierung dem neuen Serverstand entspricht), folgt dem neuen Stand.
  if (incoming !== seen) {
    const before = JSON.parse(saved) as FormCfg;
    setSeen(incoming);
    setSaved(incoming);
    setC((current) => {
      const norm = normalizeCfg(current);
      return Object.fromEntries(Object.entries(incomingCfg).map(([key, value]) => {
        const k = key as keyof FormCfg;
        return [key, norm[k] === before[k] || norm[k] === value ? value : current[k]];
      })) as FormCfg;
    });
  }
  const set = (patch: Partial<FormCfg>) => setC((p) => ({ ...p, ...patch }));
  const [pending, startTransition] = useTransition();
  const [msg, setMsg] = useState<State>({});

  function save() {
    const submitted = normalizeCfg(c);
    const submittedKey = JSON.stringify(submitted);
    const fd = new FormData();
    if (c.enabled) fd.set("enabled", "on");
    fd.set("prefix", c.prefix);
    fd.set("year", c.year);
    fd.set("code", c.code);
    fd.set("separator", c.separator);
    fd.set("padding", c.padding);
    // Nur ein selbst geänderter Zähler wird geschrieben; sonst läuft der aktuelle Stand auf dem Server weiter.
    if (submitted.next !== (JSON.parse(saved) as FormCfg).next) fd.set("next", c.next);
    startTransition(async () => {
      const res = await callAction(() => setBoardNumberingAction(boardId, {} as State, fd));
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
        <span className="font-semibold text-brand-700">{preview(normalizedCurrent) || "—"}</span>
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
          <span role="status" className="text-sm text-green-600">{msg.success}</span>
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
