// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
"use client";
import { startTransition, useEffect, useRef } from "react";
import { useFormAction } from "@/components/useFormAction";
import { useDialogBusy } from "@/components/ui/dialog-busy";
import { revealAlert } from "@/components/reveal-alert";
import type { MeetingActionState } from "@/app/intern/sitzungen/actions";
export function MeetingActionForm({ action, children, submit = "Speichern", compact = false, preserveValues = false }: { action: (previous: MeetingActionState, form: FormData) => Promise<MeetingActionState>; children: React.ReactNode; submit?: string; compact?: boolean; preserveValues?:boolean }) {
  const formRef=useRef<HTMLFormElement>(null);
  const [state, dispatch, pending, retainOnError] = useFormAction<MeetingActionState>(action, {});
  useDialogBusy(pending);
  useEffect(()=>{if(preserveValues&&state.success)formRef.current?.dispatchEvent(new Event("reset",{bubbles:true,cancelable:true}));},[state,preserveValues]);
  useEffect(()=>{if(state.error)revealAlert(formRef.current);},[state]);
  return <form ref={preserveValues?formRef:retainOnError} onSubmit={preserveValues?event=>{event.preventDefault();const data=new FormData(event.currentTarget);startTransition(()=>dispatch(data));}:undefined} onReset={preserveValues?event=>event.preventDefault():undefined} action={preserveValues?undefined:dispatch} className={compact?"min-w-0 max-w-full flex flex-wrap items-end gap-2":"min-w-0 space-y-4"}>
    <fieldset disabled={pending} className={compact?"flex min-w-0 flex-1 flex-wrap items-end gap-2":"min-w-0 space-y-4"}>{children}</fieldset>
    <button className={compact?"btn-secondary btn-wrap max-w-full":"btn-primary btn-wrap max-w-full"} disabled={pending}>{pending ? "Wird gespeichert …" : submit}</button>
    {state.error && <p role="alert" className="text-sm text-red-700">{state.error}</p>}
    {state.success && <p role="status" className="text-sm text-green-700">{state.success}</p>}
  </form>;
}
