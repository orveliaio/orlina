// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

"use client";

import { useFormAction } from "@/components/useFormAction";
import { useServerValue } from "@/components/useServerValue";
import { Select } from "@/components/Select";
import { assignAccountFinanceBoardAction, updateAccountIbanAction, type State } from "@/app/admin/accounts/actions";
import { DeleteConfirm } from "@/components/DeleteConfirm";
import { RenameWithConfirm } from "@/components/admin/RenameWithConfirm";
import { groupIban } from "@/lib/application-portal/model";
import {
  deleteAccountAction,
  renameAccountAction,
} from "@/app/admin/accounts/actions";

const normalizedIban = (value: string) => value.replace(/\s+/g, "").toUpperCase();

export function AccountRow({
  account, financeBoards,
}: {
  account: { id: number; name: string; iban?: string | null; financeBoardId?:number|null };
  financeBoards:{id:number;name:string}[];
}) {
  const [state, action, pending, formRef] = useFormAction(assignAccountFinanceBoardAction.bind(null,account.id),{} as State);
  const [ibanState, ibanAction, ibanPending, ibanRef] = useFormAction(updateAccountIbanAction.bind(null, account.id), {} as State);
  const [iban, setIban] = useServerValue(groupIban(account.iban ?? ""), normalizedIban);
  return (
    <div className="card space-y-3 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="w-full min-w-0 sm:w-auto"><RenameWithConfirm
          inputClassName="input min-w-0 w-full sm:w-64"
          currentName={account.name}
          action={renameAccountAction.bind(null, account.id)}
          entityLabel="Konto"
        /></div>
        <DeleteConfirm
          action={deleteAccountAction.bind(null, account.id)}
          compact
          buttonLabel="Löschen"
          buttonClassName="btn-danger"
          title={`Konto „${account.name}" löschen`}
          message="Bei betroffenen Karten erscheint das Konto-Feld danach leer."
        />
      </div>
      <div className="grid gap-3 border-t border-subtle pt-3 lg:grid-cols-2">
        <form ref={ibanRef} action={ibanAction} noValidate className="flex min-w-0 flex-wrap items-end gap-2">
          <div className="min-w-56 flex-1">
            <label className="label" htmlFor={`account-iban-${account.id}`}>IBAN *</label>
            <input
              id={`account-iban-${account.id}`}
              name="iban"
              className="input font-mono"
              placeholder="DE89 3704 0044 0532 0130 00"
              maxLength={42}
              autoComplete="off"
              disabled={ibanPending}
              value={iban}
              onChange={(e) => setIban(e.target.value.toUpperCase())}
              // Erst beim Verlassen gruppieren: Beim Tippen spränge der Cursor ans Ende.
              onBlur={() => setIban(groupIban(iban))}
              required
            />
          </div>
          <button className="btn-secondary" disabled={ibanPending}>IBAN speichern</button>
          {!account.iban && <p className="w-full text-xs text-amber-800">Noch keine IBAN hinterlegt – wird für Anweisungsanordnungen im Kassenbuch benötigt.</p>}
          {(ibanState.error || ibanState.success) && <p role={ibanState.error ? "alert" : "status"} className={`w-full text-sm ${ibanState.error ? "text-red-700" : "text-slate-600"}`}>{ibanState.error ?? ibanState.success}</p>}
        </form>
        <form ref={formRef} action={action} className="flex min-w-0 flex-wrap items-end gap-2">
          <div className="min-w-56 flex-1"><label className="label" htmlFor={`account-finance-${account.id}`}>Finanzboard für Haushaltstitel</label><Select key={String(account.financeBoardId)} id={`account-finance-${account.id}`} ariaLabel={`Finanzboard für Konto ${account.name}`} name="financeBoardId" portal searchable disabled={pending} defaultValue={account.financeBoardId ? String(account.financeBoardId) : ""} options={[{value:"",label:"Nicht zugeordnet"},...financeBoards.map(board=>({value:String(board.id),label:board.name}))]}/></div>
          <button className="btn-secondary" disabled={pending}>Zuordnung speichern</button>
          <p className="w-full text-xs text-slate-500">Ersatz für Jahre ohne eigene Finanzübersicht: Gibt es für dieses Konto eine Finanzübersicht des jeweiligen Haushaltsjahres, liefert diese die Titel.</p>
          {(state.error||state.success)&&<p role={state.error?"alert":"status"} className={`w-full text-sm ${state.error?"text-red-700":"text-slate-600"}`}>{state.error??state.success}</p>}
        </form>
      </div>
    </div>
  );
}
