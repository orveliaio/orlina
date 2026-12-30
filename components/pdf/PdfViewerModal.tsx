// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

"use client";

import { Icon } from "@/components/ui/Icon";
import { Download } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import dynamic from "next/dynamic";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { useDialog } from "@/components/ui/use-dialog";
import type { PdfEditorProps } from "./PdfEditor";

const PdfEditor = dynamic(() => import("./PdfEditor"), {
  ssr: false,
  loading: () => (
    <div className="flex h-full flex-col">
      <div className="min-h-14 border-b border-subtle bg-surface" />
      <p role="status" className="flex-1 bg-neutral-800 p-6 text-sm text-neutral-300">Viewer wird geladen…</p>
    </div>
  ),
});

export type PdfViewerModalProps = {
  open: boolean;
  onClose: () => void;
  src: string;
  filename: string;
  mime: string;
  attachmentId: number;
  editable: boolean;
  signOnly?: boolean;
  hasCert: boolean;
  fieldsUrl?: string;
  saveAction?: PdfEditorProps["saveAction"];
  sourceVersion?: string;
  saveButtonLabel?: string;
  saveButtonTitle?: string;
  /** Optional: nur dieses vordefinierte Signaturfeld (z. B. "speaker"/"finance") zum Anklicken anbieten. */
  activeSignatureSlotId?: string;
};

export function PdfViewerModal({
  open,
  onClose,
  src,
  filename,
  mime,
  attachmentId,
  editable,
  signOnly = false,
  hasCert,
  fieldsUrl,
  saveAction,
  sourceVersion,
  saveButtonLabel,
  saveButtonTitle,
  activeSignatureSlotId,
}: PdfViewerModalProps) {
  // Ungespeicherte Editor-Änderungen nicht per Esc/Klick daneben verwerfen;
  // während des Speicherns/Signierens gar nicht schließen.
  const dirtyRef = useRef(false);
  const busyRef = useRef(false);
  const [confirmClose, setConfirmClose] = useState(false);
  const onDirtyChange = useCallback((dirty: boolean) => {
    dirtyRef.current = dirty;
  }, []);
  const onBusyChange = useCallback((busy: boolean) => {
    busyRef.current = busy;
  }, []);
  const requestClose = useCallback(() => {
    if (busyRef.current) return;
    if (dirtyRef.current) setConfirmClose(true);
    else onClose();
  }, [onClose]);
  const discardAndClose = () => {
    if (busyRef.current) return;
    dirtyRef.current = false;
    setConfirmClose(false);
    onClose();
  };

  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);

  const panel = useRef<HTMLDivElement>(null);
  useDialog(open && mounted, panel, requestClose);

  // Beim erneuten Öffnen ohne alte Markierung starten.
  useEffect(() => {
    if (!open) {
      dirtyRef.current = false;
      busyRef.current = false;
      setConfirmClose(false);
    }
  }, [open]);

  if (!open || !mounted) return null;

  const isPdf = mime === "application/pdf";
  const isImage = mime.startsWith("image/");

  return createPortal(
    <div
      className="fixed inset-0 z-modal !m-0 flex animate-fade-in items-center justify-center bg-overlay p-0 sm:p-6"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) requestClose();
      }}
    >
      <div ref={panel} role="dialog" aria-modal="true" aria-label={filename} tabIndex={-1} className="outline-none flex h-full w-full max-w-[90rem] animate-dialog-in flex-col overflow-hidden bg-surface shadow-xl sm:h-[calc(100vh-3rem)] sm:rounded-2xl">
        {isPdf ? (
          <PdfEditor
            src={src}
            filename={filename}
            attachmentId={attachmentId}
            signOnly={signOnly}
            editable={editable}
            hasCert={hasCert}
            onClose={requestClose}
            onDirtyChange={onDirtyChange}
            onBusyChange={onBusyChange}
            fieldsUrl={fieldsUrl}
            saveAction={saveAction}
            sourceVersion={sourceVersion}
            saveButtonLabel={saveButtonLabel}
            saveButtonTitle={saveButtonTitle}
            activeSignatureSlotId={activeSignatureSlotId}
          />
        ) : (
          <>
            <div className="flex min-h-14 items-center justify-between gap-3 border-b border-subtle bg-surface px-4 py-2.5">
              <span className="max-w-[70%] truncate text-sm font-medium text-primary" title={filename}>
                {filename}
              </span>
              <div className="flex items-center gap-2">
                <a
                  href={src}
                  target="_blank"
                  rel="noopener"
                  className="btn-secondary btn-sm"
                >
                  <Icon icon={Download} />
                  Herunterladen
                </a>
                <button type="button" className="btn-secondary btn-sm" onClick={onClose}>
                  Schließen
                </button>
              </div>
            </div>
            <div className="flex min-h-0 flex-1 items-start justify-center overflow-auto bg-neutral-800 p-4 sm:p-6">
              {isImage ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={src} alt={filename} className="max-w-full rounded-sm bg-surface shadow-lg" />
              ) : (
                <p className="rounded-lg bg-surface p-6 text-sm text-secondary">
                  Vorschau nicht möglich.{" "}
                  <a href={src} target="_blank" rel="noopener" className="text-brand-600 underline">
                    Datei öffnen
                  </a>
                </p>
              )}
            </div>
          </>
        )}
      </div>
      <ConfirmDialog
        open={confirmClose}
        title="Änderungen verwerfen?"
        message="Im PDF gibt es ungespeicherte Änderungen. Beim Schließen gehen sie verloren."
        confirmLabel="Verwerfen"
        onClose={() => setConfirmClose(false)}
        onConfirm={discardAndClose}
      />
    </div>,
    document.body,
  );
}
