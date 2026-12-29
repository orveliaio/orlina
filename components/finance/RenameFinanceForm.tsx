// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

"use client";

import { useFormAction } from "@/components/useFormAction";
import { renameFinanceBoardAction, type State } from "@/app/finanzen/actions";

export function RenameFinanceForm({
  id,
  name,
  description,
}: {
  id: number;
  name: string;
  description: string | null;
}) {
  const [state, action, pending, formRef] = useFormAction(
    renameFinanceBoardAction.bind(null, id),
    {} as State,
  );
  return (
    <form ref={formRef} action={action} noValidate className="space-y-3">
      <div>
        <label className="block"><span className="label">Name</span>
        <input name="name" defaultValue={name} className="input" required /></label>
      </div>
      <div>
        <label className="block"><span className="label">Beschreibung</span>
        <textarea
          name="description"
          defaultValue={description ?? ""}
          className="input"
          rows={2}
        /></label>
      </div>
      <div className="flex items-center gap-3">
        <button type="submit" disabled={pending} className="btn-primary">
          Speichern
        </button>
        {state.error && <span role="alert" className="text-sm text-red-600">{state.error}</span>}
        {state.success && (
          <span className="text-sm text-green-600">{state.success}</span>
        )}
      </div>
    </form>
  );
}
