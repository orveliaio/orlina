// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

"use client";

import { useActionState } from "react";
import { Select } from "@/components/Select";
import { callAction } from "@/components/callAction";
import { useServerSelection, useServerValue } from "@/components/useServerValue";
import { useRetainedForm } from "@/components/useRetainedForm";
import { saveOfficeRoleAction } from "@/app/intern/board/[id]/einstellungen/actions";

type State = { error?: string; success?: string };

export function OfficeRoleForm({ boardId, people, statuses, initial, revision }: {
  boardId: number;
  people: { id: number; username: string; name: string | null }[];
  statuses: { id: number; name: string }[];
  initial: { enabled: boolean; userId: number | null; sourceStatusIds: number[]; targetStatusIds: number[] };
  revision: string;
}) {
  const [enabled, setEnabled] = useServerValue(initial.enabled);
  const [userId, setUserId] = useServerValue(initial.userId == null ? "" : String(initial.userId));
  const [sources, setSources] = useServerSelection(initial.sourceStatusIds);
  const [targets, setTargets] = useServerSelection(initial.targetStatusIds);
  const columns = { source: [sources, setSources], target: [targets, setTargets] } as const;
  const [state, action, pending] = useActionState((previous: State, form: FormData): Promise<State> => callAction(() => saveOfficeRoleAction(boardId, previous, form)), {});
  const formRef = useRetainedForm();
  return <form ref={formRef} action={action} className="space-y-4">
    <input type="hidden" name="revision" value={revision} />
    <p className="text-sm text-slate-500">Die Bürokraft darf bei lesendem Board-Zugriff ausschließlich Karten aus den gewählten Ausgangsspalten in die gewählten Zielspalten verschieben. Karteninhalte, Kommentare und Anhänge bleiben unveränderbar. Vorhandene Schreibrechte aus direkten oder Gruppenfreigaben haben Vorrang.</p>
    <label className="flex items-center gap-3 text-sm font-medium"><input type="checkbox" name="enabled" className="switch" checked={enabled} disabled={pending} onChange={event => setEnabled(event.target.checked)} />Bürokraft aktivieren</label>
    <div className="max-w-md"><label className="label">Person mit Board-Zugriff</label>
      <Select name="userId" ariaLabel="Bürokraft auswählen" value={userId} onChange={setUserId} disabled={!enabled || pending} searchable placeholder="Person auswählen …"
        options={people.map(person => ({ value: String(person.id), label: person.name ? `${person.name} (${person.username})` : person.username }))} />
    </div>
    <div className="grid gap-4 sm:grid-cols-2">{(["source", "target"] as const).map(direction => <fieldset key={direction} disabled={!enabled || pending} className="space-y-2 rounded-lg border border-slate-200 p-3">
      <legend className="px-1 text-sm font-semibold">{direction === "source" ? "Erlaubte Ausgangsspalten" : "Erlaubte Zielspalten"}</legend>
      {statuses.map(status => <label key={status.id} className="flex items-center gap-2 text-sm [overflow-wrap:anywhere]">
        <input type="checkbox" name={direction === "source" ? "sourceStatusIds" : "targetStatusIds"} value={status.id} checked={columns[direction][0].includes(status.id)} onChange={event => { const on = event.target.checked; columns[direction][1](ids => on ? [...ids, status.id] : ids.filter(id => id !== status.id)); }} />{status.name}
      </label>)}
    </fieldset>)}</div>
    <button type="submit" className="btn-primary" disabled={pending}>{pending ? "Wird gespeichert …" : "Bürokraft-Einstellung speichern"}</button>
    {state.error && <p role="alert" className="text-sm text-red-700">{state.error}</p>}
    {state.success && <p role="status" className="text-sm text-green-700">{state.success}</p>}
  </form>;
}
