// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
"use client";
import { useEffect, useRef } from "react";

/** Navigation API; TypeScript kennt sie noch nicht überall, ältere Browser haben sie nicht. */
type NavigateEvent = Event & { navigationType: string };

/**
 * Rückfrage vor dem Verlassen mit ungespeicherten Änderungen: `beforeunload` deckt Neuladen und
 * Schließen des Tabs ab. „Zurück“ wechselt in der App nur die Ansicht und löst es nicht aus. Wo der
 * Browser es erlaubt, wird es abgefangen und stattdessen `onBack` aufgerufen, das selbst nachfragt.
 */
export function useUnsavedGuard(active: boolean, onBack?: () => void): void {
  const back = useRef(onBack);
  useEffect(() => { back.current = onBack; });
  useEffect(() => {
    if (!active) return;
    const unload = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
    const navigate = (event: Event) => {
      if ((event as NavigateEvent).navigationType !== "traverse" || !event.cancelable || !back.current) return;
      event.preventDefault();
      back.current();
    };
    const navigation = (window as { navigation?: EventTarget }).navigation;
    window.addEventListener("beforeunload", unload);
    navigation?.addEventListener("navigate", navigate);
    return () => {
      window.removeEventListener("beforeunload", unload);
      navigation?.removeEventListener("navigate", navigate);
    };
  }, [active]);
}
