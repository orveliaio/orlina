// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

"use client";

import { Icon } from "@/components/ui/Icon";
import { Check } from "lucide-react";
import { useEffect, useState } from "react";
import { useFormAction } from "@/components/useFormAction";
import { SubmitButton } from "@/components/SubmitButton";
import {
  setLoanBorrowerNoteAction,
  type BorrowerNoteState,
} from "@/app/intern/inventar/item/[itemId]/actions";

/** „Hinweise für den Entleiher" mit Erfolgs-/Fehlermeldung nach dem Speichern. */
export function BorrowerNoteForm({
  loanId,
  initial,
}: {
  loanId: number;
  initial: string;
}) {
  const [state, action, , formRef] = useFormAction(
    setLoanBorrowerNoteAction,
    {} as BorrowerNoteState,
  );
  const [savedAt, setSavedAt] = useState(false);

  useEffect(() => {
    if (!state.ok) return;
    setSavedAt(true);
    const t = setTimeout(() => setSavedAt(false), 3000);
    return () => clearTimeout(t);
  }, [state]);

  return (
    <form ref={formRef} action={action} className="card space-y-2 p-5">
      <input type="hidden" name="loanId" value={loanId} />
      <div>
        <h2 className="text-base font-semibold text-primary">Hinweise für den Entleiher</h2>
        <p className="text-sm text-slate-500">
          Diese Hinweise sieht der Entleiher über seinen Status-Link.
        </p>
      </div>
      <textarea
        name="borrowerNote"
        aria-label="Hinweise für den Entleiher"
        rows={3}
        className="input"
        defaultValue={initial}
        placeholder="z. B. Abholung Mo–Fr 10–14 Uhr im Stura-Büro, Pfand 20 €."
      />
      <div className="flex items-center gap-3">
        <SubmitButton className="btn-primary">Speichern</SubmitButton>
        {savedAt && (
          <span role="status" className="inline-flex items-center gap-1 text-sm font-medium text-green-600">
            <Icon icon={Check} size={14} /> Gespeichert
          </span>
        )}
        {state.error && (
          <span role="alert" className="text-sm text-red-600">{state.error}</span>
        )}
      </div>
    </form>
  );
}
