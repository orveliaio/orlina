// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

"use client";

import { SubmitButton } from "@/components/SubmitButton";
import { useFormAction } from "@/components/useFormAction";
import { addCommentAction, type State } from "@/app/intern/card/[id]/actions";

export function CommentForm({ cardId }: { cardId: number }) {
  const [state, action, pending, formRef] = useFormAction(
    addCommentAction.bind(null, cardId),
    {} as State,
  );

  return (
    <form ref={formRef} action={action} className="space-y-2">
      <textarea
        name="body"
        rows={3}
        className="input"
        aria-label="Kommentar"
        // Nach dem Speichern leert sich das Feld; während dessen Getipptes ginge verloren.
        readOnly={pending}
        placeholder="Kommentar schreiben …"
      />
      <div className="flex items-center gap-3">
        <SubmitButton className="btn-primary">Kommentieren</SubmitButton>
        {state.error && (
          <span role="alert" className="text-sm text-danger-600">{state.error}</span>
        )}
      </div>
    </form>
  );
}
