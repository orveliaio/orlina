// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

"use client";

import { useFormAction } from "@/components/useFormAction";
import { renameTemplateAction, type State } from "@/app/vorlagen/boards/actions";

export function RenameTemplateForm({
  templateId,
  name,
  description,
}: {
  templateId: number;
  name: string;
  description: string | null;
}) {
  const [state, action, pending, formRef] = useFormAction(
    renameTemplateAction.bind(null, templateId),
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
        <label className="block"><span className="label">Name</span>
        <input name="name" defaultValue={name} className="input" required /></label>
      </div>
      <div>
        <label className="block"><span className="label">Beschreibung</span>
        <input name="description" defaultValue={description ?? ""} className="input" /></label>
      </div>
      <button type="submit" disabled={pending} className="btn-primary">
        {"Speichern"}
      </button>
      {(state.error || state.success) && (
        <p
          role={state.error ? "alert" : "status"}
          className={`text-sm sm:col-span-3 ${
            state.error ? "text-red-600" : "text-green-600"
          }`}
        >
          {state.error ?? state.success}
        </p>
      )}
    </form>
  );
}
