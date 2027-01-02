// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
"use client";
import { useEffect, useRef, useState, useTransition } from "react";
import { revealAlert } from "@/components/reveal-alert";
import { useRouter } from "next/navigation";
import { callAction } from "@/components/callAction";
import { setCashbookFormError, useCashbookDraft, useCashbookFormError } from "./DraftContext";
import { ReceiptPicker } from "./ReceiptPicker";
import { BudgetTitleSelect } from "@/components/BudgetTitleSelect";
import type { BudgetTitleOption } from "@/lib/budget-title-catalog";
import { Select } from "@/components/Select";
import { centsToInput, parseEuroToCents } from "@/lib/money";
import { entryFields, type CashbookEntryKind, type CashbookPayment, type CashbookRole } from "@/lib/cashbook-types";
import { INCOME_TITLE_EMPTY } from "./IncomeEditor";
import { annexBPayeeAction, draftCashbookAction, generateCashbookAction, type CashbookActionState } from "@/app/intern/kassenbuch/actions";
import { InvoiceTakeover } from "./InvoiceTakeover";
import type { InvoiceSummary } from "@/lib/e-invoice/summary";
import { ACTION_ROW } from "@/components/ui/action-row";
export type Candidate = {
    id: number;
    label: string;
    number: string;
    receipts: {
        id: number;
        filename: string;
        invoice?: InvoiceSummary | null;
    }[];
    /** Antragsportal: aktuelle Fassung hat Überweisungsdaten aus Anlage B. */
    hasAnnexB?: boolean;
};
export function PaymentFields({ value, onChange, disabled = false, budgetTitles = [], preservedTitle, kind = "expense" }: {
    /** Einnahmen zeigen nur Betrag, Einnahmetitel, „Erhalten von“ und Zweck. */
    kind?: CashbookEntryKind;
    value: CashbookPayment;
    onChange: (value: CashbookPayment) => void;
    disabled?: boolean;
    budgetTitles?: BudgetTitleOption[];
    preservedTitle?: string;
}) { const [amount, setAmount] = useState(centsToInput(value.amount)); useEffect(() => { if (value.amount >= 0 && parseEuroToCents(amount) !== value.amount)
    setAmount(centsToInput(value.amount)); }, [value.amount, amount]); return <fieldset disabled={disabled} className="grid min-w-0 gap-4 sm:grid-cols-2">{entryFields(kind).map(field => field.key === "budgetTitle" ? <div key={field.key} className="min-w-0 text-sm"><span className="block">{field.label}</span><div className="mt-1"><BudgetTitleSelect {...(kind === "income" ? { ariaLabel: "Einnahmetitel", placeholder: "Einnahmetitel auswählen", emptyMessage: INCOME_TITLE_EMPTY } : {})} value={value.budgetTitle} options={budgetTitles} preservedValue={preservedTitle} disabled={disabled} onChange={budgetTitle=>onChange({...value,budgetTitle})}/></div></div> : <label key={field.key} className="min-w-0 text-sm">{field.label}{field.key === "amount" ? <input className="input mt-1" inputMode="decimal" value={amount} onChange={e => { setAmount(e.target.value); onChange({ ...value, amount: parseEuroToCents(e.target.value) ?? -1 }); }}/> : <input className={`input mt-1 ${field.key === "iban" ? "font-mono" : ""}`} maxLength={field.key === "purpose" ? 1000 : 200} value={value[field.key]} onChange={e => onChange({ ...value, [field.key]: e.target.value })}/>}</label>)}</fieldset>; }
export function PaymentEditor({ bookId, entryId, revision, initial, role: initialRole, candidates, previewNumber, hasForm = false, budgetTitles = [], title, businessInvoices = [] }: {
    /** E-Rechnungen, die am Geschäftsbedarfsentwurf bereits hochgeladen sind. */
    businessInvoices?: InvoiceSummary[];
    /** Optional card heading (entry view). */
    title?: string;
    hasForm?: boolean;
    bookId: number;
    entryId: number | null;
    revision: number;
    initial: CashbookPayment;
    role: CashbookRole | null;
    candidates: Candidate[];
    previewNumber: string;
    budgetTitles?: BudgetTitleOption[];
}) {
    const draftState = useCashbookDraft();
    const [value, setRawValue] = useState(initial), [role, setRole] = useState<CashbookRole | "">(initialRole ?? ""), [error, setError] = useState(""), [saving, setSaving] = useState(false), [opening, startOpening] = useTransition();
    const pending = saving || opening, formError = useCashbookFormError(entryId, revision);
    const serverKey = JSON.stringify([initial, initialRole, revision]);
    const lastServerKey = useRef(serverKey);
    useEffect(() => {
        if (draftState.dirty || pending || serverKey === lastServerKey.current) return;
        lastServerKey.current = serverKey;
        setRawValue(initial);
        setRole(initialRole ?? "");
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [serverKey, draftState.dirty, pending]);
    const router = useRouter();
    const candidate = candidates.find(c => c.id === value.cardId);
    const invoices = value.business ? (initial.business ? businessInvoices : []) : (candidate?.receipts ?? []).flatMap(receipt => receipt.invoice && value.receiptIds.includes(receipt.id) ? [receipt.invoice] : []);
    function setValue(next: CashbookPayment) { setRawValue(next); draftState.setDirty(true); }
    const root = useRef<HTMLElement>(null);
    useEffect(() => { if (error || formError) revealAlert(root.current); }, [error, formError]);
    async function save(generate: boolean) {
        if (pending) return;
        if (!role) return setError("Bitte zuerst die eigene Rolle auswählen.");
        setSaving(true); setError("");
        const result: CashbookActionState = await callAction(() => draftCashbookAction(bookId, entryId, revision, value, role));
        if (!result.id) {
            setError(result.error ?? "Speichern fehlgeschlagen. Bitte erneut versuchen.");
            setSaving(false);
            return;
        }
        const id = result.id, saved = entryId ? revision + 1 : 0;
        if (generate) {
            const created: CashbookActionState = await callAction(() => generateCashbookAction(id, saved));
            if (created.error) setCashbookFormError(id, saved, created.error);
        }
        draftState.setDirty(false);
        startOpening(() => { router.push(`/intern/kassenbuch/vorgang/${id}`); router.refresh(); });
        // Eine neue Buchung bleibt gesperrt, bis ihr Vorgang offen ist: Ein zweites Speichern legte sie doppelt an.
        if (entryId) setSaving(false);
    }
    async function takePayee(cardId: number) {
        setSaving(true); setError("");
        const payee: Awaited<ReturnType<typeof annexBPayeeAction>> = await callAction(() => annexBPayeeAction(bookId, cardId));
        if (payee.error) setError(payee.error);
        else setValue({ ...value, holder: payee.holder ?? value.holder, iban: payee.iban ?? value.iban, bank: payee.bank ?? value.bank });
        setSaving(false);
    }
    return <section ref={root} data-live-refresh-managed data-live-refresh-dirty={draftState.dirty} data-live-refresh-block={draftState.dirty || pending} className="card space-y-5 p-5">{title && <h2 className="text-base font-semibold text-primary">{title}</h2>}<fieldset disabled={pending} className="min-w-0 space-y-5"><label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={value.business} onChange={e => setValue({ ...value, business: e.target.checked, cardId: null, receiptIds: [], number: e.target.checked ? previewNumber : "" })}/>Geschäftsbedarf</label><div><label className="label">Antrag auswählen</label><Select ariaLabel="Antrag auswählen" portal searchable disabled={value.business} value={value.cardId ? String(value.cardId) : ""} onChange={id => { const c = candidates.find(c => c.id === Number(id)); setValue({ ...value, cardId: c?.id ?? null, receiptIds: [], number: c?.number ?? "" }); }} options={[{ value: "", label: "Bitte Antrag auswählen" }, ...candidates.map(c => ({ value: String(c.id), label: c.label }))]}/></div>{value.business ? <p className="rounded-lg bg-slate-50 p-3 text-sm">Geschäftsbedarfsnummer: <strong>{entryId ? value.number : previewNumber}</strong>{!entryId && <span className="block text-xs text-slate-500">Vorschau – die Nummer wird beim Speichern verbindlich vergeben.</span>}</p> : <ReceiptPicker bookId={bookId} receipts={candidate?.receipts ?? []} selectedIds={value.receiptIds} onChange={receiptIds => setValue({ ...value, receiptIds })} hasApplication={!!candidate}/>}{!initialRole && <div><label className="label">In welcher Rolle bearbeitest du den Vorgang?</label><Select ariaLabel="In welcher Rolle bearbeitest du den Vorgang?" value={role} onChange={role => { setRole(role as CashbookRole); draftState.setDirty(true); }} options={[{ value: "", label: "Bitte eigene Rolle auswählen" }, { value: "speaker", label: "Sprecher / Sprecherin" }, { value: "finance", label: "Finanzreferent / Finanzreferentin" }]}/></div>}{!value.business && candidate?.hasAnnexB && <div className="flex flex-wrap items-center gap-x-3 gap-y-2"><button type="button" className="btn-secondary btn-wrap max-w-full" onClick={() => void takePayee(candidate.id)}>Überweisungsdaten aus Anlage B übernehmen</button><span className="text-xs text-slate-500">Übernimmt Kontoinhaber, IBAN und Bank. Der Betrag wird nicht übernommen; alles bleibt änderbar.</span></div>}<InvoiceTakeover invoices={invoices} application={!value.business} onApply={patch => setValue({ ...value, ...patch })}/><PaymentFields value={value} onChange={setValue} budgetTitles={budgetTitles} preservedTitle={entryId?initial.budgetTitle:undefined}/></fieldset><div className={ACTION_ROW}><button disabled={pending} className="btn-secondary" onClick={() => void save(false)}>Entwurf speichern</button><button disabled={pending} className="btn-primary" onClick={() => void save(true)}>{hasForm ? "Formular neu generieren" : "Anweisungsformular erstellen"}</button></div>{value.business && !entryId && <p className="text-sm text-slate-500">Speichere zunächst den Entwurf, um die Quittungen für den Geschäftsbedarf hochzuladen.</p>}{formError && !error && <p role="alert" className="text-sm text-red-700">Der Entwurf ist gespeichert, das Anweisungsformular konnte aber nicht erstellt werden: {formError}</p>}{error && <p role="alert" className="text-sm text-red-700">{error}</p>}</section>;
}
