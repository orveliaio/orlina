// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

"use client";

import { useLayoutEffect, useRef, type ReactNode } from "react";

/**
 * Hält den Seitenkopf von Einstellungsseiten auf großen Bildschirmen oben fest
 * (DESIGN.md §5.4). Die gemessene Höhe steht als `--page-header-h` am
 * Dokument, damit Abschnittsnavigation und Sprungziele direkt darunter liegen.
 */
let activeStickyHeaders = 0;

export function StickyHeaderFrame({ children }: { children: ReactNode }) {
  const frame = useRef<HTMLDivElement>(null);
  // Vor dem ersten Zeichnen messen, damit die Abschnittsnavigation nicht nachträglich springt.
  useLayoutEffect(() => {
    const element = frame.current;
    if (!element) return;
    const root = document.documentElement;
    activeStickyHeaders += 1;
    const update = () => root.style.setProperty("--page-header-h", `${element.offsetHeight}px`);
    update();
    root.classList.add("has-sticky-header");
    const observer = new ResizeObserver(update);
    observer.observe(element, { box: "border-box" });
    return () => {
      observer.disconnect();
      activeStickyHeaders = Math.max(0, activeStickyHeaders - 1);
      if (activeStickyHeaders === 0) {
        root.classList.remove("has-sticky-header");
        root.style.removeProperty("--page-header-h");
      }
    };
  }, []);
  return (
    <>
      <div ref={frame} className="page-header-sticky">
        {children}
      </div>
      <div aria-hidden="true" className="h-6" />
    </>
  );
}
