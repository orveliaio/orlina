// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { callAction } from "@/components/callAction";
import { Modal } from "@/components/Modal";
import { singleLine, useServerValue } from "@/components/useServerValue";
import { sanitizeSingleLine } from "@/lib/text";
import { ConfirmFooter } from "@/components/ui/ConfirmParts";

type State = { error?: string; success?: string };

/**
 * Umbenennen mit In-App-Bestätigung (Modal) + grüner Erfolgsmeldung darunter.
 * `action` ist die bereits an die ID gebundene Server-Action
 * (prev, formData) => State; das neue Feld heißt „name".
 */
export function RenameWithConfirm({
  currentName,
  action,
  entityLabel,
  inputClassName = "input w-64",
}: {
  currentName: string;
  action: (prev: State, formData: FormData) => Promise<State>;
  entityLabel: string;
  inputClassName?: string;
}) {
  const router = useRouter();
  const [name, setName] = useServerValue(currentName, singleLine);
  const [open, setOpen] = useState(false);
  const [modalError, setModalError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  const normalized = sanitizeSingleLine(name);
  const changed = normalized.length > 0 && normalized !== currentName;

  const confirm = () =>
    startTransition(async () => {
      const fd = new FormData();
      fd.set("name", normalized);
      const r = await callAction(() => action({}, fd)) as State;
      if (r?.error) {
        setModalError(r.error);
      } else {
        setName(normalized);
        setOpen(false);
        setSuccess(r?.success ?? "Gespeichert.");
        router.refresh();
      }
    });

  return (
    <div data-live-refresh-managed data-live-refresh-dirty={normalized !== currentName || pending}>
      <div className="flex items-center gap-2">
        <input
          className={inputClassName}
          aria-label={`${entityLabel}: Name`}
          value={name}
          onChange={(e) => {
            setName(e.target.value);
            setSuccess(null);
          }}
        />
        <button
          type="button"
          className="btn-secondary"
          disabled={!changed}
          onClick={() => {
            setModalError(null);
            setOpen(true);
          }}
        >
          Umbenennen
        </button>
      </div>
      {success && <p className="mt-1 text-sm text-green-600">{success}</p>}

      <Modal
        open={open}
        busy={pending}
        onClose={() => setOpen(false)}
        title={`${entityLabel} umbenennen`}
      >
        <p className="text-sm text-slate-600">
          „{currentName}" in „{normalized}" umbenennen?
        </p>
        {modalError && <p role="alert" className="mt-3 text-sm text-red-600">{modalError}</p>}
        <ConfirmFooter>
          <button
            type="button"
            onClick={() => setOpen(false)}
            disabled={pending}
            className="btn-secondary"
          >
            Abbrechen
          </button>
          <button
            type="button"
            disabled={pending}
            onClick={confirm}
            className="btn-primary"
          >
            Umbenennen
          </button>
        </ConfirmFooter>
      </Modal>
    </div>
  );
}
