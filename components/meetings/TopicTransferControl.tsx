// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
"use client";
import {useState} from "react";
import {useRouter} from "next/navigation";
import {Modal} from "@/components/Modal";
import {Select} from "@/components/Select";
import {SubmitButton} from "@/components/SubmitButton";
import {useFormAction} from "@/components/useFormAction";
import {Forward} from "lucide-react";
import {Icon} from "@/components/ui/Icon";
import {transferTopicInlineAction,proposePersonalTopicAction,type MeetingActionState} from "@/app/intern/sitzungen/actions";
// `compact`: quadratischer Icon-Button für Tagesordnungszeilen (zugänglicher Name und Tooltip bleiben der volle Text).
export function TopicTransferControl({id,targets,personal=false,scheduled=false,compact=false}:{id:number;targets:{value:string;label:string}[];personal?:boolean;scheduled?:boolean;compact?:boolean}){
 const [open,setOpen]=useState(false);
 if(!targets.length)return null;
 return <>{compact?<button type="button" className="btn-secondary w-9 shrink-0 px-0" aria-label={personal?"Zur Sitzung vorschlagen":"In andere Sitzung übernehmen"} title={personal?"Zur Sitzung vorschlagen":"In andere Sitzung übernehmen"} onClick={()=>setOpen(true)}><Icon icon={Forward}/></button>:<button type="button" className="btn-secondary btn-wrap max-w-full" onClick={()=>setOpen(true)}><Icon icon={Forward}/>{personal?"Zur Sitzung vorschlagen":"In andere Sitzung übernehmen"}</button>}<Modal open={open} onClose={()=>setOpen(false)} title={personal?"Thema zur Sitzung vorschlagen":"TOP in andere Sitzung übernehmen"} manageFocus portal><TransferForm id={id} targets={targets} personal={personal} scheduled={scheduled} onDone={()=>setOpen(false)}/></Modal></>;
}
/** Eigene Komponente, damit Eingaben und Fehlermeldung mit dem Schließen des Dialogs enden. */
function TransferForm({id,targets,personal,scheduled,onDone}:{id:number;targets:{value:string;label:string}[];personal:boolean;scheduled:boolean;onDone:()=>void}){
 const router=useRouter();
 const [state,action,,formRef]=useFormAction(async(previous:MeetingActionState,form:FormData):Promise<MeetingActionState>=>{
  const result=await (personal?proposePersonalTopicAction:transferTopicInlineAction)(id,previous,form);
  if(result.success){onDone();router.refresh();}
  return result;
 },{} as MeetingActionState);
 return <form ref={formRef} action={action} className="space-y-4"><p className="text-sm text-slate-500">{personal?"Dein Thema bleibt im Themenspeicher. Dort siehst du anschließend, für welche Sitzung es vorgeschlagen oder eingeplant ist.":scheduled?"Dieser eingeplante TOP verschwindet aus der bisherigen Sitzungsübersicht. In der neuen Sitzung wird er zunächst vorgeschlagen.":"Dieser TOP bleibt mit seinem bisherigen Status in der aktuellen Sitzung sichtbar. In der neuen Sitzung wird er zunächst vorgeschlagen."} Unter-TOPs behalten in der bisherigen Sitzung jeweils ihren eigenen Verlauf.</p><div><label className="label">Zielsitzung</label><Select portal name="meetingId" ariaLabel="Zielsitzung" options={targets} placeholder="Sitzung auswählen …"/></div><label className="flex items-start gap-2 text-sm"><input type="checkbox" name="confirmDisclosure" required className="mt-1"/>Ich gebe die Inhalte und Sitzungsunterlagen für den Teilnehmerkreis der Zielsitzung frei. Karten behalten ihre Board-Rechte.</label><SubmitButton className="btn-primary btn-wrap max-w-full">Vorschlagen</SubmitButton>{state.error&&<p role="alert" className="text-sm text-red-700">{state.error}</p>}</form>;
}
