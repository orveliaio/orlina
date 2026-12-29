// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

"use client";

import { useFormAction } from "@/components/useFormAction";
import { createTemplateAction, type State } from "@/app/vorlagen/boards/actions";

export function CreateTemplateForm() {
  const [state, action, pending, formRef] = useFormAction(
    createTemplateAction,
    {} as State,
  );
  return (
    <form
      ref={formRef}
      action={action}
      noValidate
      className="card grid gap-3 p-4 sm:grid-cols-[1fr_2fr_auto] sm:items-end"
    >
      <div>
        <label className="block"><span className="label">Template-Name</span>
        <input name="name" className="input" maxLength={120} required /></label>
      </div>
      <div>
        <label className="block"><span className="label">Beschreibung (optional)</span>
        <input name="description" className="input" maxLength={300} /></label>
      </div>
      <button type="submit" disabled={pending} className="btn-primary">
        {"Anlegen"}
      </button>
      {state.error && (
        <p role="alert" className="text-sm text-red-600 sm:col-span-3">{state.error}</p>
      )}
    </form>
  );
}
