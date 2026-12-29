// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
"use client";
import { useEffect, useRef } from "react";

/**
 * Speichert eine persönliche Einstellung kurz nach der letzten Änderung im
 * Hintergrund. Wird die Seite vorher verlassen, speichert sie sofort. `value`
 * muss sich bei jeder Änderung als Referenz ändern (unveränderlicher Zustand).
 */
export function useDebouncedSave<T>(value: T, save: (value: T) => Promise<unknown>, delay: number) {
  const saved = useRef(value);
  const latest = useRef({ value, save });
  latest.current = { value, save };
  const flush = useRef(() => {
    const { value, save } = latest.current;
    if (value === saved.current) return;
    saved.current = value;
    save(value).catch(() => {});
  });
  useEffect(() => {
    const timer = setTimeout(flush.current, delay);
    return () => clearTimeout(timer);
  }, [value, delay]);
  useEffect(() => flush.current, []);
}
