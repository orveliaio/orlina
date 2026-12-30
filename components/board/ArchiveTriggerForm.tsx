// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

"use client";

import { useRetainedFormAction } from "@/components/useRetainedForm";
import { useServerSelection } from "@/components/useServerValue";

type State = { error?: string; success?: string };

/**
 * An arbitrary set of triggering columns; an empty selection disables it.
 * `action` ist bereits an die Board-ID gebunden: (prev, formData) => State.
 */
export function ArchiveTriggerForm({
  action,
  statuses,
  initial,
  revision,
}: {
  action: (prev: State, formData: FormData) => Promise<State>;
  statuses: { id: number; name: string }[];
  initial: number[];
  revision: string;
}) {
  const [state, formAction, pending, formRef] = useRetainedFormAction(action, {});
  const [selected, setSelected] = useServerSelection(initial);

  return (
    <div>
      <form ref={formRef} action={formAction} className="space-y-3">
        <input type="hidden" name="revision" value={revision} />
        <fieldset disabled={pending} className="grid gap-2 sm:grid-cols-2">
          <legend className="label">Auslösende Spalten</legend>
          {statuses.map((s) => <label key={s.id} className="flex items-center gap-2 text-sm [overflow-wrap:anywhere]">
            <input type="checkbox" name="statusIds" value={s.id} checked={selected.includes(s.id)} onChange={(e) => setSelected((ids) => e.target.checked ? [...ids, s.id] : ids.filter((id) => id !== s.id))} className="rounded text-brand-600" />{s.name}
          </label>)}
        </fieldset>
        <p className="text-xs text-slate-500">Keine Auswahl deaktiviert den Trigger.</p>
        <button type="submit" disabled={pending} className="btn-secondary">
          Setzen
        </button>
        {state.error && <p role="alert" className="text-sm text-red-600">{state.error}</p>}
        {state.success && (
          <p role="status" className="text-sm text-green-600">{state.success}</p>
        )}
      </form>
    </div>
  );
}
