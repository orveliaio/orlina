// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
"use client";
import { useRetainedFormAction } from "@/components/useRetainedForm";
import { trimmed, useServerValue } from "@/components/useServerValue";
import { savePortalSettingsAction, saveOfferThresholdAction } from "@/app/admin/finanzantraege-formular/actions";
import { centsToInput, parseEuroToCents } from "@/lib/money";

type State = { error?: string; success?: string };
const Feedback = ({ state }: { state: State }) => <>{state.error && <p role="alert" className="text-sm text-red-700">{state.error}</p>}{state.success && <p role="status" className="text-sm text-green-700">{state.success}</p>}</>;
const euroKey = (value: string) => {
  const parsed = parseEuroToCents(value);
  return parsed == null ? JSON.stringify(value.trim()) : `c:${parsed}`;
};
const urlKey = (value: string) => {
  const t = value.trim();
  if (!t) return '""';
  try { return JSON.stringify(new URL(t).toString()); } catch { return JSON.stringify(t); }
};

export function PortalSettingsForm({ revision, declarationText, declarationVersion, privacyUrl }: { revision: number; declarationText: string; declarationVersion: number; privacyUrl: string | null }) {
  const [state, action, pending, formRef] = useRetainedFormAction((previous: State, form: FormData): Promise<State> => savePortalSettingsAction(revision, previous, form), {});
  const [declaration, setDeclaration] = useServerValue(declarationText, trimmed);
  const [privacy, setPrivacy] = useServerValue(privacyUrl ?? "", urlKey);
  return <form ref={formRef} action={action} noValidate className="space-y-3">
    <label className="block text-sm font-medium">Erklärungstext bei der Einreichung (Version {declarationVersion})
      <textarea name="declarationText" value={declaration} onChange={(e) => setDeclaration(e.target.value)} className="input mt-1 min-h-64 font-normal" maxLength={10000} /></label>
    <p className="text-xs text-slate-500">Absätze durch eine Leerzeile trennen. **Text** wird als Überschrift dargestellt. Ein Absatz, der mit „[Anlage B]“ beginnt, erscheint nur bei Anträgen mit Kauf auf Quittung. Jede Textänderung erhöht die Version; bereits eingereichte Anträge behalten ihren Text.</p>
    <label className="block text-sm font-medium">Link zur Datenschutzerklärung (optional)<input name="privacyUrl" type="url" value={privacy} onChange={(e) => setPrivacy(e.target.value)} className="input mt-1 font-normal" placeholder="https://…" /></label>
    <button className="btn-primary" disabled={pending}>Speichern</button>
    <Feedback state={state} />
  </form>;
}

export function OfferThresholdForm({ locationId, cents }: { locationId: number; cents: number }) {
  const [state, action, pending, formRef] = useRetainedFormAction((previous: State, form: FormData): Promise<State> => saveOfferThresholdAction(locationId, previous, form), {});
  const [threshold, setThreshold] = useServerValue(centsToInput(cents), euroKey);
  return <form ref={formRef} action={action} noValidate className="flex flex-wrap items-end gap-2">
    <label className="text-sm">Vergleichsangebote ab (Kauf auf Rechnung)<span className="relative mt-1 block"><input name="threshold" inputMode="decimal" value={threshold} onChange={(e) => setThreshold(e.target.value)} className="input w-32 pr-8 text-right" /><span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-sm text-slate-500">€</span></span></label>
    <button className="btn-secondary" disabled={pending}>Speichern</button>
    <Feedback state={state} />
  </form>;
}
