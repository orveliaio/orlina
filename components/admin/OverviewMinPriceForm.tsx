// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
"use client";

import { SubmitButton } from "@/components/SubmitButton";
import { useFormAction } from "@/components/useFormAction";
import { setOverviewMinPriceAction, type MinPriceState } from "@/app/admin/inventar/gesamt/actions";
import { centsToInput } from "@/lib/money";

export function OverviewMinPriceForm({ minPrice }: { minPrice: number }) {
  const [state, action, , formRef] = useFormAction(setOverviewMinPriceAction, {} as MinPriceState);
  return (
    <form ref={formRef} action={action} className="flex flex-wrap items-end gap-2">
      <div>
        <label htmlFor="minPrice" className="label">
          Mindestpreis (€)
        </label>
        <input
          id="minPrice"
          name="minPrice"
          inputMode="decimal"
          className="input w-40"
          defaultValue={centsToInput(minPrice)}
        />
      </div>
      <SubmitButton className="btn-primary">Übernehmen</SubmitButton>
      {(state.error || state.success) && (
        <p role={state.error ? "alert" : "status"} className={`w-full text-sm ${state.error ? "text-danger-700" : "text-success-700"}`}>
          {state.error ?? state.success}
        </p>
      )}
    </form>
  );
}
