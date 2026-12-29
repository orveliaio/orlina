// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
"use client";
import { useActionState, useCallback, useEffect, useRef } from "react";
import { callAction } from "@/components/callAction";
import { revealAlert } from "@/components/reveal-alert";

/**
 * `useActionState` für Formulare, die ihre Eingaben bei einem Fehler behalten.
 *
 * React setzt `<form action={…}>` nach jeder abgeschlossenen Aktion zurück, auch
 * wenn sie nur `{ error }` geliefert hat. Der vierte Wert gehört als `ref` an das
 * Formular: Er unterbindet genau dieses eine Zurücksetzen. Nach einem Erfolg
 * wird das Formular wie gewohnt geleert. Eine abgebrochene Anfrage erscheint als
 * normaler Fehler statt als Fehlerseite.
 */
export function useFormAction<State extends { error?: string }>(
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
      if (!failed.current) return;
      failed.current = false;
      // Der Live-Refresh darf den erhaltenen Entwurf nicht für gespeichert halten.
      form.dataset.resetRetained = "true";
      event.preventDefault();
    };
    form.addEventListener("reset", retain);
    return () => form.removeEventListener("reset", retain);
  }, []);
  return [state as State, dispatch, pending, formRef] as const;
}
