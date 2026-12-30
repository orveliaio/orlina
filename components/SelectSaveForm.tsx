// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

"use client";

import { Select } from "@/components/Select";
import { useFormAction } from "@/components/useFormAction";
import { useServerValue } from "@/components/useServerValue";

type State = { error?: string; success?: string };

/**
 * Kleines Speichern-Formular mit kontrolliertem Select + grüner Bestätigung.
 * `action` muss bereits an die ID gebunden sein: (prev, formData) => State.
 * Die Meldung steht in einer eigenen Zeile darunter, damit der Button beim
 * Speichern nicht umbricht/flackert.
 */
export function SelectSaveForm({
  action,
  name,
  label,
  options,
  initial,
  submitLabel = "Speichern",
  submitClassName = "btn-secondary",
}: {
  action: (prev: State, formData: FormData) => Promise<State>;
  name: string;
  label: string;
  options: { value: string; label: string }[];
  initial: string;
  submitLabel?: string;
  submitClassName?: string;
}) {
  const [state, formAction, pending, formRef] = useFormAction(action, {} as State);
  const [value, setValue] = useServerValue(initial);
  return (
    <div>
      <form ref={formRef} action={formAction} className="flex flex-wrap items-end gap-2">
        <div className="w-full min-w-0 sm:w-auto">
          <label className="label">{label}</label>
          <Select ariaLabel={label}
            name={name}
            className="w-full sm:w-64"
            value={value}
            onChange={setValue}
            options={options}
          />
        </div>
        <button type="submit" disabled={pending} className={submitClassName}>
          {submitLabel}
        </button>
        {state.error && <p role="alert" className="w-full text-sm text-red-600">{state.error}</p>}
        {state.success && (
          <p role="status" className="w-full text-sm text-green-600">{state.success}</p>
        )}
      </form>
    </div>
  );
}
