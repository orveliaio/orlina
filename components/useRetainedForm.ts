// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
"use client";
import { useActionState, useCallback, useEffect, useRef } from "react";
import { callAction } from "@/components/callAction";
import { revealAlert } from "@/components/reveal-alert";

/**
 * `useActionState` für Einstellungsformulare, die ihre Werte sowohl nach dem
 * Speichern als auch nach einem Fehler behalten. Bei Fehlern markiert der Hook
 * `form.dataset.resetRetained = "true"`, damit der LiveRefreshGuard die alte
 * Baseline behält und laufende Entwürfe nicht verwirft.
 */
export function useRetainedFormAction<State extends { error?: string }>(
  action: (previous: State, form: FormData) => Promise<State>,
  initial: State,
) {
  const failed = useRef(false);
  const element = useRef<HTMLFormElement | null>(null);
  const [state, dispatch, pending] = useActionState<State, FormData>(
    async (previous, form) => {
      failed.current = true;
      const result = (await callAction(() => action(previous as State, form))) as State;
      failed.current = !!result?.error;
      return result as Awaited<State>;
    },
    initial as Awaited<State>,
  );
  useEffect(() => { if (state?.error) revealAlert(element.current); }, [state]);
  const formRef = useCallback((form: HTMLFormElement | null) => {
    element.current = form;
    if (!form) return;
    const retain = (event: Event) => {
      if (failed.current) {
        failed.current = false;
        form.dataset.resetRetained = "true";
      }
      event.preventDefault();
    };
    // React can reset forms during commit while synthetic event dispatch is
    // disabled. A JSX onReset handler alone does not cover that native reset.
    form.addEventListener("reset", retain);
    return () => form.removeEventListener("reset", retain);
  }, []);
  return [state as State, dispatch, pending, formRef] as const;
}

/** Settings forms retain their current values after an action or validation error. */
export function useRetainedForm() {
  const ref = useRef<HTMLFormElement>(null);
  useEffect(() => {
    const form = ref.current;
    if (!form) return;
    const retain = (event: Event) => event.preventDefault();
    // React can reset forms during commit while synthetic event dispatch is
    // disabled. A JSX onReset handler alone does not cover that native reset.
    form.addEventListener("reset", retain);
    return () => form.removeEventListener("reset", retain);
  }, []);
  return ref;
}
