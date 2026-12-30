// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

"use client";

import { useFormAction } from "@/components/useFormAction";
import { createGroupAction, type State } from "@/app/admin/groups/actions";

const initial: State = {};

export function CreateGroupForm() {
  const [state, action, pending, formRef] = useFormAction(createGroupAction, initial);

  return (
    <form
      ref={formRef}
      action={action}
      noValidate
      className="card grid gap-3 p-4 sm:grid-cols-[1fr_2fr_auto] sm:items-end"
    >
      <div>
        <label htmlFor="g-name" className="label">
          Gruppenname
        </label>
        <input id="g-name" name="name" className="input" required />
      </div>
      <div>
        <label htmlFor="g-desc" className="label">
          Beschreibung (optional)
        </label>
        <input id="g-desc" name="description" className="input" />
      </div>
      <button type="submit" disabled={pending} className="btn-primary">
        {"Anlegen"}
      </button>
      {(state.error || state.success) && (
        <p
          role={state.error ? "alert" : "status"}
          className={`sm:col-span-3 text-sm ${
            state.error ? "text-red-600" : "text-green-600"
          }`}
        >
          {state.error ?? state.success}
        </p>
      )}
    </form>
  );
}
