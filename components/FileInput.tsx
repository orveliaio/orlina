// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

"use client";

import { useEffect, useId, useRef, useState } from "react";
import { clsx } from "clsx";
import { CircleCheck, Upload } from "lucide-react";
import { Icon } from "./ui/Icon";

export function FileInput({
  name,
  accept,
  required,
  className,
  label = "Datei auswählen",
  ariaLabel,
  disabled,
  onSelect,
  hideStatus,
  triggerClassName,
  multiple = false,
  onFiles,
}: {
  name?: string;
  accept?: string;
  required?: boolean;
  className?: string;
  label?: string;
  /** Wofür die Datei ist, wenn die Überschrift daneben nur sichtbar steht. */
  ariaLabel?: string;
  disabled?: boolean;
  onSelect?: () => void;
  hideStatus?: boolean;
  triggerClassName?: string;
  multiple?: boolean;
  onFiles?: (files: File[]) => void;
}) {
  const ref = useRef<HTMLInputElement>(null);
  const id = useId();
  const [fileName, setFileName] = useState("");

  // Ein Zurücksetzen des Formulars leert das native Feld ohne `change`-Ereignis.
  // Danach wird die Anzeige am tatsächlichen Inhalt ausgerichtet.
  useEffect(() => {
    const form = ref.current?.form;
    if (!form) return;
    const sync = () => queueMicrotask(() => setFileName(ref.current?.files?.[0]?.name ?? ""));
    form.addEventListener("reset", sync);
    return () => form.removeEventListener("reset", sync);
  }, []);

  return (
    <div className={clsx("relative flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2", className)}>
      <button
        type="button"
        disabled={disabled}
        onClick={() => ref.current?.click()}
        aria-label={ariaLabel ? `${ariaLabel}: ${fileName ? "Andere Datei" : label}` : undefined}
        className={triggerClassName ?? "btn-secondary shrink-0"}
      >
        {!triggerClassName && <Icon icon={Upload} />}
        {fileName ? "Andere Datei" : label}
      </button>
      {hideStatus ? null : fileName ? (
        <span className="inline-flex h-7 min-w-0 max-w-full items-center gap-1.5 rounded-md bg-success-50 px-2.5 text-small font-medium text-success-800 ring-1 ring-inset ring-success-200">
          <Icon icon={CircleCheck} size={14} className="text-success-600" />
          <span className="truncate">{fileName}</span>
        </span>
      ) : (
        <span className="text-small text-muted">Keine Datei ausgewählt</span>
      )}
      <input
        ref={ref}
        id={id}
        type="file"
        multiple={multiple}
        name={name}
        accept={accept}
        required={required}
        disabled={disabled}
        className="sr-only"
        // Bedient wird die Schaltfläche davor; ein zweiter, unsichtbarer Tabstopp verwirrt nur.
        tabIndex={-1}
        aria-label={ariaLabel ?? label}
        onChange={(e) => {
          if (onFiles) {
            const files = Array.from(e.target.files ?? []);
            e.target.value = "";
            if (files.length) onFiles(files);
            return;
          }
          const file = e.target.files?.[0];
          setFileName(file?.name ?? "");
          if (file) onSelect?.();
        }}
      />
    </div>
  );
}
