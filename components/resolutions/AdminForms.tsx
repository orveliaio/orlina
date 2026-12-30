// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
"use client";

import { startTransition, useActionState, useEffect, useState, type FormEvent, type ReactNode } from "react";
import { useRevealAlert } from "@/components/reveal-alert";
import { singleLine, trimmed, useServerValue } from "@/components/useServerValue";
import { callAction } from "@/components/callAction";
import { Select } from "@/components/Select";
import { ACCESS_LEVEL_OPTIONS } from "@/lib/access-level";
import type { ResolutionNumbering } from "@/lib/resolutions/numbering";
import { NumberingFields } from "./NumberingFields";

type State = { error?: string; success?: string };
type Action = (state: State, formData: FormData) => Promise<State>;

function Feedback({ state }: { state: State }) {
  return <>
    {state.error && <p role="alert" className="text-sm text-danger-700">{state.error}</p>}
    {state.success && <p role="status" className="text-sm text-success-700">{state.success}</p>}
  </>;
}

/** Schickt das Formular ohne React-Reset ab: Eingaben bleiben nach Fehlern und Speichern stehen. */
function retainedSubmit(dispatch: (data: FormData) => void) {
  return (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    startTransition(() => dispatch(data));
  };
}

const useRetainedAction = (action: Action) => useActionState((previous: State, data: FormData): Promise<State> => callAction(() => action(previous, data)), {});

function ActionForm({ action, submit, children, className = "space-y-4" }: { action: Action; submit: string; children: ReactNode; className?: string }) {
  const [state, formAction, pending] = useRetainedAction(action);
  const formRef = useRevealAlert(state);
  // Nach erfolgreichem Speichern den Live-Refresh-Entwurfsstand zurücksetzen, ohne die Eingaben zu leeren.
  useEffect(() => {
    if (state.success) formRef.current?.dispatchEvent(new Event("reset", { bubbles: true }));
  }, [state, formRef]);
  return (
    <form ref={formRef} onSubmit={retainedSubmit(formAction)} className={className} noValidate>
      {children}
      <div className="flex flex-wrap items-center gap-3">
        <button className="btn-primary" disabled={pending}>{pending ? "Wird gespeichert …" : submit}</button>
        <Feedback state={state} />
      </div>
    </form>
  );
}

const nameField = (value?: string) => (
  <label className="block text-sm"><span className="label">Name (erscheint öffentlich als Unterregister)</span>
    <input name="name" defaultValue={value} maxLength={120} required className="input" placeholder="z. B. Standort Köthen" autoComplete="off" />
  </label>
);
const descriptionField = (value?: string | null) => (
  <label className="block text-sm"><span className="label">Beschreibung (optional, intern)</span>
    <textarea name="description" defaultValue={value ?? ""} maxLength={1000} rows={2} className="input" />
  </label>
);

export function CreateRegisterForm({ action }: { action: Action }) {
  return (
    <ActionForm action={action} submit="Unterregister anlegen">
      {nameField()}
      {descriptionField()}
      <fieldset className="min-w-0 space-y-2">
        <legend className="text-sm font-semibold text-primary">Beschlussnummer</legend>
        <NumberingFields />
      </fieldset>
    </ActionForm>
  );
}

export function RegisterGeneralForm({ action, name, description }: { action: Action; name: string; description: string | null }) {
  const [registerName, setRegisterName] = useServerValue(name, singleLine);
  const [registerDescription, setRegisterDescription] = useServerValue(description ?? "", trimmed);
  return (
    <ActionForm action={action} submit="Speichern">
      <label className="block text-sm"><span className="label">Name (erscheint öffentlich als Unterregister)</span>
        <input name="name" value={registerName} onChange={(e) => setRegisterName(e.target.value)} maxLength={120} required className="input" placeholder="z. B. Standort Köthen" autoComplete="off" />
      </label>
      <label className="block text-sm"><span className="label">Beschreibung (optional, intern)</span>
        <textarea name="description" value={registerDescription} onChange={(e) => setRegisterDescription(e.target.value)} maxLength={1000} rows={2} className="input" />
      </label>
    </ActionForm>
  );
}

export function RegisterNumberingForm({ action, numbering }: { action: Action; numbering: ResolutionNumbering }) {
  return <ActionForm action={action} submit="Nummernformat speichern"><NumberingFields initial={numbering} /></ActionForm>;
}

export function AccessAddForm({ action, kind, options }: { action: Action; kind: "user" | "group"; options: { value: string; label: string }[] }) {
  const [state, formAction, pending] = useRetainedAction(action);
  const formRef = useRevealAlert(state);
  const [resetKey, setResetKey] = useState(0);
  useEffect(() => {
    if (!state.success) return;
    setResetKey((n) => n + 1);
    formRef.current?.dispatchEvent(new Event("reset", { bubbles: true }));
  }, [state, formRef]);
  return (
    <form ref={formRef} onSubmit={retainedSubmit(formAction)} className="space-y-3" noValidate>
      <div>
        <span className="label">{kind === "user" ? "Person freigeben" : "Gruppe freigeben"}</span>
        <Select key={`subject-${resetKey}`} name={kind === "user" ? "userId" : "groupId"} ariaLabel={kind === "user" ? "Person" : "Gruppe"} placeholder={kind === "user" ? "Person …" : "Gruppe …"} searchable searchPlaceholder="Suchen …" options={options} />
      </div>
      <div className="flex items-end gap-2">
        <div className="min-w-0 flex-1">
          <span className="label">Zugriff</span>
          <Select key={`level-${resetKey}`} name="accessLevel" ariaLabel="Zugriff für neue Freigabe" defaultValue="read" options={ACCESS_LEVEL_OPTIONS} />
        </div>
        <button className="btn-primary shrink-0" disabled={pending} aria-label={kind === "user" ? "Person freigeben" : "Gruppe freigeben"}>Freigeben</button>
      </div>
      <Feedback state={state} />
    </form>
  );
}
