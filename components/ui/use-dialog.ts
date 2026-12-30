// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
"use client";
import { useEffect, useInsertionEffect, useRef, type RefObject } from "react";

const FOCUSABLE = 'a[href], button:not(:disabled), input:not(:disabled):not([type="hidden"]), select:not(:disabled), textarea:not(:disabled), summary, [tabindex="0"]';

let locks = 0;
let overflowBefore = "";

/**
 * Sperrt das Scrollen der Seite, solange mindestens ein Dialog offen ist. Gezählt
 * statt je Dialog gemerkt: Verschwinden zwei Dialoge gleichzeitig, stellte sonst
 * der innere das „hidden“ des äußeren wieder her und die Seite blieb gesperrt.
 */
export function lockScroll(): () => void {
  if (locks++ === 0) {
    overflowBefore = document.body.style.overflow;
    document.body.style.overflow = "hidden";
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (--locks === 0) document.body.style.overflow = overflowBefore;
  };
}

/** Gemeinsames Verhalten der Dialoge (DESIGN.md §6.7): Scrollsperre, Fokusfalle, Rückkehr des Fokus, Escape. */
export function useDialog(open: boolean, panel: RefObject<HTMLElement | null>, onEscape: () => void) {
  const escape = useRef(onEscape);
  escape.current = onEscape;
  const opener = useRef<HTMLElement | null>(null);
  // Läuft vor den `autoFocus`-Feldern des Inhalts: Danach stünde der Auslöser nicht mehr fest.
  useInsertionEffect(() => {
    if (open) opener.current = document.activeElement as HTMLElement | null;
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const current = document.activeElement as HTMLElement | null;
    const returnTo = panel.current?.contains(current) ? opener.current : current;
    const unlock = lockScroll();
    const frame = requestAnimationFrame(() => {
      if (!panel.current || panel.current.contains(document.activeElement)) return;
      // Lädt der Inhalt noch nach (PDF-Editor), erhält der Dialog selbst den Fokus.
      (panel.current.querySelector<HTMLElement>("[data-dialog-focus]:not(:disabled)") ?? panel.current.querySelector<HTMLElement>(FOCUSABLE) ?? panel.current).focus();
    });
    const onKey = (event: KeyboardEvent) => {
      const dialogs = document.querySelectorAll('[aria-modal="true"]');
      if (dialogs.item(dialogs.length - 1) !== panel.current) return;
      // Ein offenes Auswahlmenü oder Kalender im Dialog schließt zuerst nur sich selbst.
      // Dialog-eigene Listboxen (z. B. CommandPalette mit `data-dialog-listbox`) blockieren Escape nicht.
      if (event.key === "Escape" && !event.defaultPrevented && !document.querySelector("[data-app-popover]") && !panel.current?.querySelector('[role="listbox"]:not([data-dialog-listbox]), [role="dialog"][aria-label$="Kalender"]')) escape.current();
      if (event.key !== "Tab" || document.activeElement?.closest("[data-app-popover]")) return;
      const elements = [...(panel.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? [])].filter((node) => node.tabIndex >= 0 && node.getClientRects().length);
      const first = elements[0], last = elements.at(-1), inside = panel.current?.contains(document.activeElement);
      if (event.shiftKey && (!inside || document.activeElement === first)) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && (!inside || document.activeElement === last)) { event.preventDefault(); first?.focus(); }
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      unlock();
      cancelAnimationFrame(frame);
      if (returnTo?.isConnected) returnTo.focus({ preventScroll: true });
    };
  }, [open, panel]);
}
