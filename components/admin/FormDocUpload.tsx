// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

"use client";

import { useActionState, useRef } from "react";
import { callAction } from "@/components/callAction";
import { FileInput } from "@/components/FileInput";
import {
  uploadFormDocumentAction,
  type State,
} from "@/app/admin/formular/actions";

export function FormDocUpload() {
  // Die Auswahl sendet sofort ab. Das Feld wird deshalb auch nach einem Fehler
  // geleert, sonst ließe sich dieselbe Datei nicht erneut auswählen.
  const [state, action, pending] = useActionState(
    async (previous: State, form: FormData): Promise<State> =>
      callAction(() => uploadFormDocumentAction(previous, form)),
    {} as State,
  );
  const formRef = useRef<HTMLFormElement>(null);

  return (
    <form
      ref={formRef}
      action={action}
      noValidate
      className="flex flex-wrap items-center gap-3"
    >
      <FileInput
        name="file"
        accept=".pdf,.png,.jpg,.jpeg,.gif,.webp,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.odt,.ods,.odp,.txt,.csv"
        label="Datei hinzufügen"
        disabled={pending}
        onSelect={() => formRef.current?.requestSubmit()}
      />
      {state.error && <span role="alert" className="text-sm text-red-600">{state.error}</span>}
      {state.success && (
        <span className="text-sm text-green-600">{state.success}</span>
      )}
    </form>
  );
}
