// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
"use client";
import type { ComponentProps } from "react";
import { useFormAction } from "@/components/useFormAction";

type Result = { error?: string } | void;

/**
 * Formular für eine direkt übergebene Server Action, vor allem aus Server-Seiten. Mit
 * `<form action={…}>` ersetzte eine abgebrochene Anfrage die ganze Seite durch die Fehlerseite;
 * hier bleibt sie stehen, behält die Eingaben und zeigt eine Meldung.
 */
export function ActionForm({ action, children, ...props }: Omit<ComponentProps<"form">, "action" | "ref"> & { action: (form: FormData) => Promise<Result> }) {
  const [state, dispatch, , ref] = useFormAction<{ error?: string }>(async (_previous, form) => (await action(form)) ?? {}, {});
  return (
    <form {...props} ref={ref} action={dispatch}>
      {children}
      {state.error && <p role="alert" className="basis-full text-sm text-danger-700">{state.error}</p>}
    </form>
  );
}
