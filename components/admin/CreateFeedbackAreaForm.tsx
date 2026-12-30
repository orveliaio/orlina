// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

"use client";

import { useFormAction } from "@/components/useFormAction";
import {
  createFeedbackAreaAction,
  type State,
} from "@/app/admin/umfragen/actions";

export function CreateFeedbackAreaForm() {
  const [state, action, pending, formRef] = useFormAction(
    createFeedbackAreaAction,
    {} as State,
  );

  return (
    <form
      ref={formRef}
      action={action}
      noValidate
      className="card flex flex-wrap items-end gap-2 p-4"
    >
      <div className="flex-1">
        <label className="block"><span className="label">Neuer Bereich</span>
        <input
          name="name"
          className="input"
          placeholder="z. B. Bibliothek"
          maxLength={80}
          required
        /></label>
      </div>
      <button type="submit" disabled={pending} className="btn-primary">
        {"Anlegen"}
      </button>
      {(state.error || state.success) && (
        <p
          role={state.error ? "alert" : "status"}
          className={`w-full text-sm ${
            state.error ? "text-red-600" : "text-green-600"
          }`}
        >
          {state.error ?? state.success}
        </p>
      )}
    </form>
  );
}
