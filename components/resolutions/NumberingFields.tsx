// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
"use client";

import { trimmed, useServerValue } from "@/components/useServerValue";
import { formatResolutionNumber, type ResolutionNumbering } from "@/lib/resolutions/numbering";

const normPadding = (v: string) => {
  const t = v.trim();
  if (t === "") return "0";
  if (/^\d+$/.test(t)) {
    const n = Number(t);
    if (n >= 0 && n <= 12) return String(n);
  }
  return JSON.stringify(t);
};
const normNext = (v: string) => {
  const t = v.trim();
  if (t === "") return "1";
  if (/^\d+$/.test(t)) {
    const n = Number(t);
    if (n >= 1 && n <= 999_999_999) return String(n);
  }
  return JSON.stringify(t);
};

/**
 * Bausteine der Beschlussnummer mit Live-Vorschau: Präfix · Trennzeichen · Stellen ·
 * Kürzel · nächste Nummer. Felder tragen `name`-Attribute für das umgebende Formular.
 */
export function NumberingFields({ initial }: { initial?: ResolutionNumbering }) {
  // Getrennte Server-Sync-Hooks pro Feld, damit das Bearbeiten z. B. von Präfix
  // nebenläufige Zähler-Updates (`next`) nicht blockiert und Server-Normalisierung den Sync nicht einfriert.
  const [prefix, setPrefix] = useServerValue(initial?.prefix ?? "", trimmed);
  const [separator, setSeparator] = useServerValue(initial?.separator ?? "-");
  const [paddingRaw, setPaddingRaw] = useServerValue(String(initial?.padding ?? 4), normPadding);
  const [code, setCode] = useServerValue(initial?.code ?? "", trimmed);
  const [nextRaw, setNextRaw] = useServerValue(String(initial?.next ?? 1), normNext);
  const padding = Math.min(12, Number(paddingRaw) || 0);
  const next = Math.max(1, Number(nextRaw) || 1);
  const preview = formatResolutionNumber({ prefix, separator, padding, code }, next);
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-5">
        <label className="block text-sm"><span className="label">Präfix</span>
          <input name="prefix" value={prefix} onChange={(e) => setPrefix(e.target.value)} maxLength={30} className="input" placeholder="Beschluss" autoComplete="off" />
        </label>
        <label className="block text-sm"><span className="label">Trennzeichen</span>
          <input name="separator" value={separator} onChange={(e) => setSeparator(e.target.value)} maxLength={3} className="input" placeholder="-" autoComplete="off" />
        </label>
        <label className="block text-sm"><span className="label">Stellen der Zahl</span>
          <input name="padding" value={paddingRaw} onChange={(e) => setPaddingRaw(e.target.value.replace(/\D/g, "").slice(0, 2))} inputMode="numeric" className="input" placeholder="4" />
        </label>
        <label className="block text-sm"><span className="label">Kürzel</span>
          <input name="code" value={code} onChange={(e) => setCode(e.target.value)} maxLength={20} className="input" placeholder="KÖT" autoComplete="off" />
        </label>
        <label className="block text-sm"><span className="label">Nächste Zahl</span>
          <input name="next" value={nextRaw} onChange={(e) => setNextRaw(e.target.value.replace(/\D/g, "").slice(0, 9))} inputMode="numeric" className="input" placeholder="1" />
        </label>
      </div>
      <p className="rounded-lg bg-neutral-50 px-3 py-2 text-sm text-secondary">
        Nächste Beschlussnummer: <span className="font-semibold tabular-nums text-brand-700">{preview}</span>
      </p>
      <p className="text-xs text-muted">Aufbau: Präfix, fortlaufende Zahl und Kürzel, verbunden mit dem Trennzeichen; leere Teile entfallen. Die Zahl wird mit führenden Nullen auf die gewählte Stellenzahl aufgefüllt. Bereits vergebene Nummern werden übersprungen und nie geändert.</p>
    </div>
  );
}
