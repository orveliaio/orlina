// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

"use client";

import { useCallback, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import { Icon } from "./ui/Icon";
import { DialogBusyContext } from "./ui/dialog-busy";
import { useDialog } from "./ui/use-dialog";

export function Modal({
  open,
  onClose,
  title,
  children,
  headerActions,
  showCloseButton = true,
  portal = false,
  keepMounted = false,
  busy: ownBusy = false,
  maxWidth = "max-w-2xl",
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  children: React.ReactNode;
  headerActions?: React.ReactNode;
  /**
   * X-Button in der Kopfzeile. Default `true` — nur Modals, die bewusst eigene
   * Abschluss-Buttons anbieten (z. B. „Neue Karte" mit Verwerfen/Fertig),
   * schalten ihn ab. Escape und Backdrop rufen weiterhin `onClose` auf.
   */
  showCloseButton?: boolean;
  portal?: boolean;
  /** Ohne Wirkung: Jeder Dialog verwaltet den Fokus. */
  manageFocus?: boolean;
  keepMounted?: boolean;
  /**
   * Während einer laufenden Aktion bleibt der Dialog offen, damit ihre Fehlermeldung ankommt.
   * Formulare mit `SubmitButton` oder `MeetingActionForm` melden das selbst (`useDialogBusy`).
   */
  busy?: boolean;
  maxWidth?: "max-w-2xl" | "max-w-4xl" | "max-w-6xl";
}) {
  const titleId = useId();
  const panel = useRef<HTMLDivElement>(null);
  // Text markieren und die Maus erst neben dem Dialog loslassen erzeugt ebenfalls
  // einen Klick auf den Hintergrund; schließen soll nur, wer dort auch gedrückt hat.
  const pressedOutside = useRef(false);
  const [running, setRunning] = useState(0);
  const reportBusy = useCallback((change: 1 | -1) => setRunning((count) => count + change), []);
  const busy = ownBusy || running > 0;
  const close = () => { if (!busy) onClose(); };
  useDialog(open, panel, close);

  if (!open && !keepMounted) return null;
  if (portal && typeof document === "undefined") return null;

  // DESIGN.md §6.7: overlay, rounded dialog with soft entrance; below `sm`
  // the dialog becomes a bottom sheet.
  const content = (
    <div
      style={!open ? { display: "none" } : undefined}
      className="fixed inset-0 z-modal flex items-end justify-center overflow-y-auto bg-overlay animate-fade-in backdrop-blur-[2px] sm:items-start sm:p-8"
      onMouseDown={(e) => { pressedOutside.current = e.target === e.currentTarget; }}
      onClick={(e) => { if (pressedOutside.current && e.target === e.currentTarget) close(); }}
    >
      <div
        ref={panel}
        role="dialog"
        tabIndex={-1}
        aria-modal={open ? "true" : undefined}
        aria-labelledby={titleId}
        className={`w-full ${maxWidth} max-h-[92vh] animate-sheet-in overflow-hidden rounded-t-2xl border border-subtle bg-surface shadow-xl outline-none sm:max-h-none sm:animate-dialog-in sm:rounded-2xl`}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex justify-center pt-2.5 sm:hidden" aria-hidden>
          <span className="h-1 w-10 rounded-full bg-neutral-300" />
        </div>
        <div className="flex items-start justify-between gap-3 border-b border-subtle bg-surface-hover/80 px-6 pb-3.5 pt-4 sm:pt-5">
          <h2 id={titleId} className="min-w-0 break-words pt-0.5 text-base font-semibold text-primary">{title}</h2>
          <div className="flex shrink-0 items-center gap-2">
            {headerActions}
            {showCloseButton && (
              <button
                type="button"
                onClick={close}
                disabled={busy}
                aria-label="Schließen"
                className="disabled:opacity-40 inline-flex h-8 w-8 items-center justify-center rounded-lg text-muted transition-colors duration-fast hover:bg-neutral-100 hover:text-primary focus-visible:shadow-focus focus-visible:outline-none"
              >
                <Icon icon={X} size={18} />
              </button>
            )}
          </div>
        </div>
        <div className="max-h-[calc(92vh-5rem)] overflow-y-auto px-6 pb-6 pt-5 sm:max-h-[calc(100vh-10rem)]"><DialogBusyContext.Provider value={reportBusy}>{children}</DialogBusyContext.Provider></div>
      </div>
    </div>
  );
  return portal ? createPortal(content, document.body) : content;
}
