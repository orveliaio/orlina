// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

"use client";

import { useActionState } from "react";
import { callAction } from "@/components/callAction";
import { useRetainedForm } from "@/components/useRetainedForm";
import { renameBoardAction, type State } from "@/app/intern/board/[id]/einstellungen/actions";

export function RenameBoardForm({
  boardId,
  name,
  description,
  isApplicationBoard,
}: {
  boardId: number;
  name: string;
  description: string | null;
  isApplicationBoard: boolean;
}) {
  const [state, action, pending] = useActionState(
    (previous: State, form: FormData): Promise<State> => callAction(() => renameBoardAction(boardId, previous, form)),
    {},
  );
  const formRef = useRetainedForm();
  return (
    <form ref={formRef} action={action} noValidate className="space-y-3">
      <div>
        <label className="block"><span className="label">Name</span>
        <input name="name" defaultValue={name} className="input" maxLength={120} required /></label>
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
      <p className="text-sm text-slate-500">Boardtyp: {isApplicationBoard ? "Antragsboard" : "Normales Board"}. Der Typ lässt sich hier nicht ändern.</p>
      <div className="flex items-center gap-3">
        <button type="submit" disabled={pending} className="btn-primary">
          {"Speichern"}
        </button>
        {state.error && <span role="alert" className="text-sm text-red-600">{state.error}</span>}
        {state.success && (
          <span className="text-sm text-green-600">{state.success}</span>
        )}
      </div>
    </form>
  );
}
