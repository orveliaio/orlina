// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

"use client";

import { SubmitButton } from "@/components/SubmitButton";
import { useFormAction } from "@/components/useFormAction";
import { approveLoanAction, type LoanActionState } from "@/app/intern/inventar/item/[itemId]/actions";

/** „Annehmen" ohne Aufgabentracking; zeigt, wenn der Bestand nicht reicht. */
export function ApproveLoanForm({ loanId }: { loanId: number }) {
  const [state, action, , formRef] = useFormAction(approveLoanAction, {} as LoanActionState);
  return (
    <form ref={formRef} action={action} className="contents">
      <input type="hidden" name="loanId" value={loanId} />
      <SubmitButton className="btn-primary">Annehmen</SubmitButton>
      {state.error && <p role="alert" className="order-last w-full text-sm text-danger-700">{state.error}</p>}
    </form>
  );
}
