// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
"use client";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";

/** Position existing app menus outside scroll containers without changing their design. */
export function AnchoredPopover({ anchor, children, width, enabled = true }: { anchor: RefObject<HTMLDivElement | null>; children: ReactNode; width?: number; enabled?: boolean }) {
  const [style, setStyle] = useState<React.CSSProperties | null>(null);
  const popoverRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    if (!enabled) return;
    const update = () => {
      if (!anchor.current) return;
      const rect = anchor.current.getBoundingClientRect();
      // Wenn der Anker komplett aus dem sichtbaren Bereich gescrollt wurde, Popover ausblenden.
      if (rect.bottom <= 0 || rect.top >= window.innerHeight || rect.right <= 0 || rect.left >= window.innerWidth) {
        setStyle({ display: "none" });
        return;
      }
      const size = Math.min(width ?? rect.width, window.innerWidth - 16);
      const below = window.innerHeight - rect.bottom - 8;
      const above = rect.top - 8;
      // Höhe des Kalenders, des höchsten Menüs.
      const upwards = below < 335 && above > below;
      setStyle({
        position: "fixed",
        width: size,
        left: Math.max(8, Math.min(rect.left, window.innerWidth - size - 8)),
        ...(upwards ? { bottom: Math.max(8, window.innerHeight - rect.top + 4) } : { top: Math.max(8, rect.bottom + 4) }),
        maxHeight: Math.max(80, upwards ? above - 4 : below - 4),
        zIndex: 100,
      });
    };
    update();
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, true);
    return () => {
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, true);
    };
  }, [anchor, width, enabled]);

  useEffect(() => {
    const node = popoverRef.current;
    if (!enabled || !node) return;
    const syncOverflow = () => {
      node.style.overflowY = node.scrollHeight > node.clientHeight ? "auto" : "visible";
    };
    syncOverflow();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(syncOverflow);
    ro.observe(node);
    if (node.firstElementChild) ro.observe(node.firstElementChild);
    return () => ro.disconnect();
  }, [enabled, style]);

  if (!enabled) return children;
  // Nur bei Platzmangel scrollen: „auto“ schnitte sonst immer den Schatten des Menüs ab.
  return style ? createPortal(<div data-app-popover ref={popoverRef} style={style}>{children}</div>, document.body) : null;
}
