// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
"use client";
import { useEffect, useState } from "react";
import { Select } from "@/components/Select";
import { useFormAction } from "@/components/useFormAction";
import { addFinanceSourceAction, type State } from "@/app/finanzen/actions";
import { linkFinanceCashbookAction, financeSourceAccountAction } from "@/app/finanzen/cashbook-actions";
export function CashbookLinkForm({ id, bookId, books }: {
    id: number;
    bookId: number | null;
    books: {
        id: number;
        name: string;
    }[];
}) { const [state, action, pending, formRef] = useFormAction<State>(linkFinanceCashbookAction.bind(null, id), {}); return <form ref={formRef} action={action} onReset={e => e.preventDefault()} className="space-y-3"><p className="text-sm text-slate-500">Tatsächliche Ausgaben stammen aus diesem Kassenbuch. In der Live-Ansicht zählen alle Buchungen. Vor dem Zahlungsabschluss zählt je Haushaltstitel mindestens der eingeplante Betrag; höhere Zahlungen bleiben sichtbar. Danach zählen nur die Buchungen.</p><Select ariaLabel="Kassenbuch" portal searchable name="cashbookId" defaultValue={bookId ? String(bookId) : ""} options={[{ value: "", label: "Kein Kassenbuch (bisherige Berechnung)" }, ...books.map(b => ({ value: String(b.id), label: b.name }))]}/><button disabled={pending} className="btn-primary">Speichern</button>{state.error && <p role="alert" className="text-sm text-red-700">{state.error}</p>}<p role="status" className="text-sm">{state.success}</p></form>; }
export function SourceAccountForm({ id, boardId, accountId, accounts }: {
    id: number;
    boardId: number;
    accountId: number | null;
    accounts: {
        id: number;
        name: string;
    }[];
}) { const [state, action, pending, formRef] = useFormAction<State>(financeSourceAccountAction.bind(null, id, boardId), {}); return <form ref={formRef} action={action} onReset={e => e.preventDefault()} className="mt-3 space-y-2"><label className="label">Konto für dieses Antragsboard</label><Select ariaLabel="Konto für dieses Antragsboard" portal name="accountId" defaultValue={accountId ? String(accountId) : ""} options={[{ value: "", label: "Bisherige betroffene Konten verwenden" }, ...accounts.map(a => ({ value: String(a.id), label: a.name }))]}/><button className="btn-secondary" disabled={pending}>Konto speichern</button>{state.error && <p role="alert" className="text-sm text-red-700">{state.error}</p>}<p role="status" className="text-sm">{state.success}</p></form>; }
/** Quell-Board hinzufügen; mit verknüpftem Kassenbuch (`accounts` gesetzt) ist ein Konto Pflicht. */
export function AddSourceForm({ id, boards, accounts }: { id: number; boards: { id: number; name: string }[]; accounts: { id: number; name: string }[] | null }) {
  const [state, action, pending, formRef] = useFormAction<State>(addFinanceSourceAction.bind(null, id), {});
  const [boardId, setBoardId] = useState(""), [accountId, setAccountId] = useState("");
  useEffect(() => { if (state.success) { setBoardId(""); setAccountId(""); } }, [state]);
  return (
    <form ref={formRef} action={action} className="mt-3 flex flex-wrap items-end gap-2">
      <Select name="boardId" ariaLabel="Antragsboard" className="w-64" value={boardId} onChange={setBoardId} options={[{ value: "", label: "— Board wählen —" }, ...boards.map(b => ({ value: String(b.id), label: b.name }))]} />
      {accounts && <Select portal searchable name="accountId" ariaLabel="Konto des Antragsboards" value={accountId} onChange={setAccountId} options={[{ value: "", label: "Konto auswählen" }, ...accounts.map(a => ({ value: String(a.id), label: a.name }))]} />}
      <button disabled={pending} className="btn-secondary">Hinzufügen</button>
      <p role="status" className={`w-full text-sm ${state.error ? "text-danger-700" : ""}`}>{state.error ?? state.success}</p>
    </form>
  );
}
