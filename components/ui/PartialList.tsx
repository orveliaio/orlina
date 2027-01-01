// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";

/** Abstand zum sichtbaren Bereich, ab dem die nächsten Einträge gezeichnet werden. */
const AHEAD_PX = 800;

// Nur für „Zurück“: Die Liste wird sofort so weit gezeichnet wie zuvor, sonst fehlte
// dem Browser die Höhe, um die alte Scrollposition wiederherzustellen.
const remembered = new Map<string, number>();
let poppedAt = -Infinity;
// Zeitfenster, in dem neu eingehängte (z. B. verschachtelte) Listen nach Strg/⌘ F oder Druck sofort vollständig starten.
let expandAllUntil = -Infinity;
if (typeof window !== "undefined") window.addEventListener("popstate", () => { poppedAt = performance.now(); });
const memoryKey = (id: string) => `${window.location.pathname}#${id}`;

function scrollParent(element: HTMLElement): HTMLElement | null {
  for (let parent = element.parentElement; parent && parent !== document.body; parent = parent.parentElement)
    if (parent.scrollHeight > parent.clientHeight && /auto|scroll/.test(getComputedStyle(parent).overflowY)) return parent;
  return null;
}

/**
 * Zeichnet von einer langen Liste zunächst `step` Einträge und beim Scrollen die
 * nächsten. Zähler, Suche, Sortierung und Summen arbeiten weiter auf allen Daten.
 * Die Browsersuche (Strg/⌘ F) und der Druck zeichnen vorher alles.
 */
export function usePartialList(id: string, total: number, step: number) {
  const [limit, setLimit] = useState(() => {
    if (typeof window === "undefined") return step;
    if (performance.now() < expandAllUntil) return Infinity;
    return performance.now() - poppedAt < 3000 ? Math.max(step, remembered.get(memoryKey(id)) ?? 0) : step;
  });
  const partial = total > limit;
  const extend = useCallback(() => setLimit((current) => current + step), [step]);
  const showAll = useCallback(() => setLimit(Infinity), []);

  useEffect(() => { remembered.set(memoryKey(id), limit); }, [id, limit]);
  useEffect(() => {
    if (!partial) return;
    // Synchron: Die Browsersuche öffnet sich erst nach diesem Ereignis und findet dann alles.
    const all = () => {
      expandAllUntil = performance.now() + 1500;
      flushSync(showAll);
    };
    const find = (event: KeyboardEvent) => {
      if (event.key === "F3" || ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === "f")) all();
    };
    window.addEventListener("keydown", find, true);
    window.addEventListener("beforeprint", all);
    return () => {
      window.removeEventListener("keydown", find, true);
      window.removeEventListener("beforeprint", all);
    };
  }, [partial, showAll]);

  const more = partial ? <MoreEntries key="more" limit={limit} hidden={total - limit} onReach={extend} onAll={showAll} /> : null;
  return { limit, extend, more };
}

function MoreEntries({ limit, hidden, onReach, onAll }: { limit: number; hidden: number; onReach: () => void; onAll: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  // Nach jedem Nachladen neu beobachten: Bleibt das Ende sichtbar, meldet der Beobachter sonst nichts mehr.
  useEffect(() => {
    const element = ref.current;
    if (!element || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver((entries) => { if (entries.some((entry) => entry.isIntersecting)) onReach(); },
      { root: scrollParent(element), rootMargin: `${AHEAD_PX}px 0px` });
    observer.observe(element);
    return () => observer.disconnect();
  }, [limit, onReach]);
  return (
    <div ref={ref} data-partial-list className="flex shrink-0 justify-center px-3 py-2.5">
      <button type="button" className="btn-ghost btn-sm" onClick={onAll}>Alle anzeigen ({hidden} weitere)</button>
    </div>
  );
}

/** `children` erhält die zu zeichnenden Einträge und das Listenende (außerhalb von Tabelle oder Liste einsetzen). */
export function PartialList<T>({ id, items, step = 50, children }: {
  /** Innerhalb der Seite eindeutig. */
  id: string;
  items: T[];
  step?: number;
  children: (shown: T[], more: ReactNode) => ReactNode;
}) {
  const { limit, more } = usePartialList(id, items.length, step);
  return children(more ? items.slice(0, limit) : items, more);
}
