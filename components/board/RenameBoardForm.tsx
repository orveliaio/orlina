// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

"use client";

import { useRetainedFormAction } from "@/components/useRetainedForm";
import { singleLine, trimmed, useServerValue } from "@/components/useServerValue";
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
  const [state, action, pending, formRef] = useRetainedFormAction(
    (previous: State, form: FormData): Promise<State> => renameBoardAction(boardId, previous, form),
    {},
  );
  const [boardName, setBoardName] = useServerValue(name, singleLine);
  const [boardDescription, setBoardDescription] = useServerValue(description ?? "", trimmed);
  return (
    <form ref={formRef} action={action} noValidate className="space-y-3">
      <div>
        <label className="block"><span className="label">Name</span>
        <input name="name" value={boardName} onChange={(e) => setBoardName(e.target.value)} className="input" maxLength={120} required /></label>
      </div>
      <div>
        <label className="block"><span className="label">Beschreibung</span>
        <textarea
          name="description"
          value={boardDescription}
          onChange={(e) => setBoardDescription(e.target.value)}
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
          <span role="status" className="text-sm text-green-600">{state.success}</span>
        )}
      </div>
    </form>
  );
}
