// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
"use client";
import { useEffect, useRef } from "react";
import { isSessionExpired } from "@/lib/auth/session-expired";
import { toast } from "@/components/ui/Toaster";

const SAVE_FAILED = "Die Einstellung konnte nicht gespeichert werden. Bitte prüfe deine Verbindung; mit der nächsten Änderung wird sie erneut gespeichert.";
const SAVE_EXPIRED = "Deine Anmeldung ist abgelaufen, die Einstellung wurde nicht gespeichert. Melde dich neu an und ändere sie danach noch einmal.";

/**
 * Speichert eine persönliche Einstellung kurz nach der letzten Änderung im
 * Hintergrund. Wird die Seite vorher verlassen oder der Tab verdeckt, speichert
 * sie sofort. `value` muss sich bei jeder Änderung als Referenz ändern
 * (unveränderlicher Zustand). `stored` ist der Stand des Servers: Übernimmt die
 * Komponente ihn (z. B. nach einer Änderung in einem anderen Tab), gilt er als
 * gespeichert und wird nicht zurückgeschrieben.
 */
export function useDebouncedSave<T>(value: T, save: (value: T) => Promise<unknown>, delay: number, stored?: T) {
  const saved = useRef(value);
  const latest = useRef({ value, save });
  latest.current = { value, save };
  if (stored !== undefined && value === stored) saved.current = value;
  const flush = useRef(() => {
    const { value, save } = latest.current;
    if (value === saved.current) return;
    const previous = saved.current;
    saved.current = value;
    save(value).catch((error: unknown) => {
      // Nicht als gespeichert gelten lassen: Die nächste Änderung oder das Verlassen versucht es erneut.
      if (saved.current === value) saved.current = previous;
      toast(isSessionExpired(error) ? SAVE_EXPIRED : SAVE_FAILED, "error");
    });
  });
  useEffect(() => {
    const timer = setTimeout(flush.current, delay);
    return () => clearTimeout(timer);
  }, [value, delay]);
  useEffect(() => {
    const save = flush.current;
    const hidden = () => { if (document.visibilityState === "hidden") save(); };
    // Neuladen und Schließen des Tabs lösen kein Unmount aus.
    window.addEventListener("pagehide", save);
    document.addEventListener("visibilitychange", hidden);
    return () => {
      window.removeEventListener("pagehide", save);
      document.removeEventListener("visibilitychange", hidden);
      save();
    };
  }, []);
}
