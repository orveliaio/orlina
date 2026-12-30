// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
"use client";
import { Select } from "@/components/Select";
import { useRetainedFormAction } from "@/components/useRetainedForm";
import { useServerSelection, useServerValue } from "@/components/useServerValue";
import { saveTemplateRolesAction } from "@/app/vorlagen/boards/actions";
import { ROLE_LABELS, TEMPLATE_ROLES, type TemplateRole } from "@/lib/application-board-role-types";

type State = { error?: string; success?: string };
type Column = { id: number; name: string; role: TemplateRole | null; isLockColumn: boolean; isReceiptTrigger: boolean; allowsAmendment: boolean };

/** Vorbelegte Spaltenrollen für Antragsboards, die aus dieser Vorlage entstehen. */
export function TemplateRolesForm({ templateId, columns }: { templateId: number; columns: Column[] }) {
  const [state, action, pending, formRef] = useRetainedFormAction((previous: State, form: FormData): Promise<State> => saveTemplateRolesAction(templateId, previous, form), {});
  const serverRoles = Object.fromEntries(TEMPLATE_ROLES.map((role) => [role, String(columns.find((column) => column.role === role)?.id ?? "")])) as Record<TemplateRole, string>;
  const [roles, setRoles] = useServerValue(serverRoles);
  const [locks, setLocks] = useServerSelection(columns.filter((c) => c.isLockColumn).map((c) => c.id));
  const [receipts, setReceipts] = useServerSelection(columns.filter((c) => c.isReceiptTrigger).map((c) => c.id));
  const [amendments, setAmendments] = useServerSelection(columns.filter((c) => c.allowsAmendment).map((c) => c.id));
  // Nach dem Löschen einer Spalte bleibt die übrige, noch ungespeicherte Auswahl stehen.
  const chosen = (role: TemplateRole) => columns.some((column) => String(column.id) === roles[role]) ? roles[role] : "";
  const options = [{ value: "", label: "Keine" }, ...columns.map((column) => ({ value: String(column.id), label: column.name }))];
  const toggle = (setter: typeof setLocks, id: number, on: boolean) => setter((prev) => (on ? (prev.includes(id) ? prev : [...prev, id]) : prev.filter((item) => item !== id)));
  const checks = (name: string, label: string, selected: number[], setter: typeof setLocks) => <fieldset disabled={pending}><legend className="label">{label}</legend><div className="grid gap-2 sm:grid-cols-2">{columns.map((column) => <label key={column.id} className="flex items-center gap-2 rounded-lg bg-slate-50 p-2 text-sm"><input type="checkbox" name={name} value={column.id} checked={selected.includes(column.id)} onChange={(e) => toggle(setter, column.id, e.target.checked)} />{column.name}</label>)}</div></fieldset>;
  return <form ref={formRef} action={action} noValidate className="space-y-4">
    <p className="text-sm text-slate-600">Diese Rollen werden beim Erstellen eines Antragsboards vorgeschlagen und dort noch einmal bestätigt. Auf normalen Boards haben sie keine Wirkung.</p>
    <div className="grid gap-3 sm:grid-cols-2">{TEMPLATE_ROLES.map((role) => <div key={role}><label className="label">{ROLE_LABELS[role]}</label><Select ariaLabel={ROLE_LABELS[role]} name={role} value={chosen(role)} onChange={(value) => setRoles((prev) => ({ ...prev, [role]: value }))} options={options} /></div>)}</div>
    {checks("lock", "Sperrspalten", locks, setLocks)}
    {checks("receipt", "Quittungen einreichbar in", receipts, setReceipts)}
    {checks("amendment", "Änderungseinreichung möglich in", amendments, setAmendments)}
    <button className="btn-primary" disabled={pending}>Spaltenrollen speichern</button>
    {state.error && <p role="alert" className="text-sm text-red-700">{state.error}</p>}
    {state.success && <p role="status" className="text-sm text-green-700">{state.success}</p>}
  </form>;
}
