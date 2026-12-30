// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
"use client";
import {Select} from "@/components/Select";
import {useServerValue} from "@/components/useServerValue";
import {MeetingActionForm} from "./ActionForm";
import {DefaultTopicEditor} from "./DefaultTopicEditor";
import {applyMeetingTemplateAction,saveAreaDefaultsAction} from "@/app/vorlagen/sitzungsbereiche/actions";
import type {DefaultTopic} from "@/lib/meetings/presets";
export function AreaDefaultTopics({areaId,revision,initial,templateId,templates,includeMiscellaneous}:{areaId:number;revision:number;initial:DefaultTopic[];templateId:number|null;templates:{id:number;name:string}[];includeMiscellaneous:boolean}){
 const [misc,setMisc]=useServerValue(includeMiscellaneous);
 return <div className="space-y-6"><p className="text-sm text-slate-500">Standard-TOPs werden bei jeder neuen Sitzung samt Unter-TOPs als eigenständige bearbeitbare Kopie eingeplant. Bestehende Sitzungen bleiben unverändert. Begrüßung und Regularien stehen immer zuerst; die Reihenfolge der beiden übrigen Bereiche bleibt separat einstellbar.</p><MeetingActionForm preserveValues action={applyMeetingTemplateAction.bind(null,areaId)} submit="Vorlage übernehmen"><input type="hidden" name="revision" value={revision}/><div><label className="label">Sitzungsbereichsvorlage</label><Select portal name="templateId" ariaLabel="Sitzungsbereichsvorlage" defaultValue={String(templateId??"")} options={[{value:"",label:"Ohne Standard-TOPs"},...templates.map(template=>({value:String(template.id),label:template.name}))]}/></div><p className="text-sm text-slate-500">Übernehmen ersetzt die unten gespeicherten Standard-TOPs dieses Bereichs durch eine Kopie der ausgewählten Vorlage. Die zentrale Vorlage bleibt bei Anpassungen unverändert.</p></MeetingActionForm><MeetingActionForm preserveValues action={saveAreaDefaultsAction.bind(null,areaId)} submit="Standard-TOPs speichern"><input type="hidden" name="revision" value={revision}/><label className="flex items-start gap-2 text-sm"><input type="checkbox" name="includeMiscellaneous" checked={misc} onChange={e=>setMisc(e.target.checked)} className="mt-1"/>Sonstiges als letzten TOP im öffentlichen Teil automatisch anlegen (nicht verschiebbar)</label><DefaultTopicEditor revision={revision} initial={initial}/></MeetingActionForm></div>;
}
