// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
import { useEffect, useRef } from "react";

/**
 * Scrollt die Fehlermeldung eines Formulars in den sichtbaren Bereich. Sie steht meist unter der Schaltfläche
 * und lag auf kleinen Fenstern unterhalb des Randes: Der Klick schien dann nichts zu bewirken.
 */
export function revealAlert(container: ParentNode | null | undefined): void {
  const alerts = container?.querySelectorAll<HTMLElement>('[role="alert"]');
  alerts?.[alerts.length - 1]?.scrollIntoView({ block: "nearest" });
}

/** Ref für ein Formular: zeigt jede neue Fehlermeldung der Aktion und jeden neuen Hinweis auf fehlende Angaben. */
export function useRevealAlert(state: { error?: string | null } | null | undefined, missing?: readonly string[]) {
  const form = useRef<HTMLFormElement>(null);
  useEffect(() => { if (state?.error) revealAlert(form.current); }, [state]);
  useEffect(() => { if (missing?.length) revealAlert(form.current); }, [missing]);
  return form;
}
