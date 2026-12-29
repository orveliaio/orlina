// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

"use client";

import { useLayoutEffect, useRef } from "react";
import { clsx } from "clsx";

/**
 * Textarea, das initial so hoch wie ein normales Eingabefeld ist und
 * automatisch mitwächst, sobald der Inhalt mehr Platz braucht.
 */
export function AutoTextarea({
  defaultValue,
  onChange,
  onBlur,
  placeholder,
  className,
}: {
  defaultValue?: string;
  onChange?: (e: React.ChangeEvent<HTMLTextAreaElement>) => void;
  onBlur?: () => void;
  placeholder?: string;
  className?: string;
}) {
  const ref = useRef<HTMLTextAreaElement>(null);

  function resize() {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    // scrollHeight enthält den Rahmen nicht; ohne ihn fehlten unten zwei Pixel.
    el.style.height = `${el.scrollHeight + el.offsetHeight - el.clientHeight}px`;
  }

  // Vor dem ersten Zeichnen anpassen, sonst springt die Seite beim Laden. Ändert sich die Breite
  // (Gerät gedreht, Fenster verkleinert), bricht der Text anders um und braucht eine neue Höhe.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    resize();
    let width = el.clientWidth;
    const observer = new ResizeObserver(() => {
      if (el.clientWidth === width) return;
      width = el.clientWidth;
      resize();
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  return (
    <textarea
      ref={ref}
      rows={1}
      defaultValue={defaultValue}
      placeholder={placeholder}
      className={clsx(
        "input min-h-[2.5rem] resize-none overflow-hidden [field-sizing:content]",
        className,
      )}
      onInput={resize}
      onChange={onChange}
      onBlur={onBlur}
    />
  );
}
