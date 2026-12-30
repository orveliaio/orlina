// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
import { filterAsync } from "@/lib/filter-async";
import { AutoSettingsLayout } from "@/components/ui/AutoSettingsLayout";
import { PageHeader } from "@/components/ui/PageHeader";
import { Icon } from "@/components/ui/Icon";
import { UsersRound } from "lucide-react";
import { activeRows } from "@/lib/trash-visibility";
import { and as trashAnd } from "drizzle-orm";
import {getVisibleFieldKeysForBoards} from "@/lib/board-fields";
import {AreaDefaultTopics} from "@/components/meetings/AreaDefaultTopics";
import {meetingTemplates} from "@/lib/meetings/templates";
import { notFound } from "next/navigation";
import { asc,eq,inArray,sql } from "drizzle-orm";
import { requireUser } from "@/lib/auth";
import { db } from "@/lib/db";
import { byText } from "@/lib/db/sort";
import { meetingAreaAccess,users,groups,boardStatuses,type User } from "@/lib/db/schema";
import { getAccessibleBoards,canManageBoard } from "@/lib/authz";
import { WordTemplateConfiguration } from "@/components/meetings/WordTemplateConfiguration";
import {wordTemplateSettings} from "@/lib/meetings/word";
import { FinanceConfiguration } from "@/components/meetings/FinanceConfiguration";
import { MeetingAreaManagementSettings } from "@/components/meetings/MeetingAreaManagementSettings";
import { getMeetingAreaManagementPeople } from "@/lib/board-management";
import { canManageArea, requireArea } from "@/lib/meetings/access";
import { parseApiId } from "@/lib/api";
import { ACCESS_LEVEL_OPTIONS } from "@/lib/access-level";
import { Avatar } from "@/components/Avatar";
import { Select } from "@/components/Select";
import { CollapsibleSection } from "@/components/board/CollapsibleSection";
import { AreaGeneralForm, MeetingActionForm } from "@/components/meetings/ActionForm";
import { DeleteConfirm } from "@/components/DeleteConfirm";
import { deleteMeetingAreaAction,areaGrantAction,saveAreaAction,saveAgendaSettingsAction } from "../../../actions";
/** Normale Boards, die die Person verwalten darf, mit sichtbaren Feldern und Spalten. */
async function financeBoardOptions(user:User) {
  const managed=await filterAsync((await getAccessibleBoards(user)).filter(board=>board.inventoryBoardId==null),board=>canManageBoard(user,board)),ids=managed.map(board=>board.id);
  if(!ids.length)return [];
  const [fields,statuses]=await Promise.all([getVisibleFieldKeysForBoards(ids),db.select({id:boardStatuses.id,name:boardStatuses.name,boardId:boardStatuses.boardId}).from(boardStatuses).where(trashAnd(activeRows.boardStatuses,inArray(boardStatuses.boardId,ids))).orderBy(asc(boardStatuses.position),asc(boardStatuses.id))]);
  return managed.map(board=>({fields:[...fields.get(board.id)!,...(board.isApplicationBoard?["planned_budget"]:[])],id:board.id,name:board.name,statuses:statuses.filter(status=>status.boardId===board.id).map(({id,name})=>({id,name}))}));
}
export default async function AreaSettings({params}:{params:Promise<{id:string}>}) {
  const user=await requireUser();const id=parseApiId((await params).id);if(!id)notFound();
  const area=await requireArea(user,id,"settings").catch(()=>null);if(!area)notFound();
  const fullManagement=canManageArea(user,area);
  const [managementPeople,word,templates,people,groupRows,grants,financeBoards]=await Promise.all([
    fullManagement?getMeetingAreaManagementPeople(id):null,
    wordTemplateSettings(user,id).then(info=>({info,error:""}),(error:unknown)=>({info:null,error:error instanceof Error?error.message:"Die Wordvorlage ist nicht lesbar."})),
    meetingTemplates(user),
    db.select({id:users.id,name:users.username,avatarPath:users.avatarPath,selectable:sql<boolean>`${users.isActive} and not ${users.isSystem}`}).from(users).orderBy(asc(byText(users.username))),
    db.select().from(groups).where(activeRows.groups).orderBy(asc(byText(groups.name))),
    db.select().from(meetingAreaAccess).where(eq(meetingAreaAccess.areaId,id)),
    financeBoardOptions(user),
  ]);
  return <div className="mx-auto max-w-settings"><PageHeader sticky breadcrumbs={[{label:"Sitzungsbereiche",href:"/intern/sitzungen"},{label:area.name,href:`/intern/sitzungen/bereich/${id}`},{label:"Einstellungen"}]} title="Bereichseinstellungen" meta={<span>{area.name}</span>}/>
    <AutoSettingsLayout>
    <CollapsibleSection group="Allgemein" title="Allgemein" defaultOpen><AreaGeneralForm action={saveAreaAction.bind(null,id)} name={area.name} description={area.description}/></CollapsibleSection>
    <CollapsibleSection group="Tagesordnung" title="Tagesordnung" defaultOpen><MeetingActionForm preserveValues action={saveAgendaSettingsAction.bind(null,id)}><p className="text-sm text-slate-500">Diese Einstellungen gelten für alle Sitzungen dieses Bereichs. Begrüßung und Regularien werden im öffentlichen Teil weitergezählt. Der nicht öffentliche Teil wird unabhängig nummeriert.</p>{([{name:"publicNumbering",label:"Nummerierung öffentlicher Teil"},{name:"nonPublicNumbering",label:"Nummerierung nicht öffentlicher Teil"}] as const).map(field=><div key={field.name}><label className="label">{field.label}</label><Select portal name={field.name} ariaLabel={field.label} defaultValue={area[field.name]} options={[{value:"arabic",label:"Arabisch (1, 2, 3)"},{value:"roman",label:"Römisch (I, II, III)"}]}/></div>)}<div><label className="label">Reihenfolge der Bereiche</label><Select portal name="firstSection" ariaLabel="Reihenfolge der Bereiche" defaultValue={area.firstSection} options={[{value:"public",label:"Öffentlich vor nicht öffentlich"},{value:"non_public",label:"Nicht öffentlich vor öffentlich"}]}/></div></MeetingActionForm></CollapsibleSection>
    <CollapsibleSection group="Tagesordnung" title="Standard-TOPs" defaultOpen><AreaDefaultTopics areaId={id} revision={area.defaultTopicsRevision} initial={area.defaultTopics} includeMiscellaneous={area.includeMiscellaneous} templateId={area.defaultTopicsTemplateId} templates={templates}/></CollapsibleSection>
    <CollapsibleSection group="Integrationen" title="Wordexport" defaultOpen><WordTemplateConfiguration templateKey={area.wordTemplatePath??"none"} areaId={id} name={area.wordTemplateName} revision={area.wordTemplateRevision} info={word.info} configuration={area.wordConfiguration} error={word.error}/></CollapsibleSection>
    <CollapsibleSection group="Integrationen" title="Finanzanträge" defaultOpen><FinanceConfiguration motionTemplate={area.financeMotionTemplate} areaId={id} boards={financeBoards} boardId={area.financeBoardId} sourceIds={area.financeSourceStatusIds} targetId={area.financeTargetStatusId}/></CollapsibleSection>
    <CollapsibleSection group="Zugriff" title="Freigaben" defaultOpen><p className="mb-3 text-sm text-slate-500">Freigaben gelten für alle bestehenden und zukünftigen Sitzungen dieses Bereichs. Bei mehreren direkten oder Gruppenfreigaben gelten die höchsten Rechte. Eigentümer und Admins behalten volle Rechte. Board-Rechte bleiben getrennt.</p>
      <div className="grid gap-3 sm:grid-cols-2">{(["user","group"] as const).map(subject=><MeetingActionForm preserveValues key={subject} action={areaGrantAction.bind(null,id)} compact submit="+" submitAriaLabel={subject==="user"?"Nutzer freigeben":"Gruppe freigeben"}><input type="hidden" name="subject" value={subject}/><div className="min-w-0 w-full"><label className="label">{subject==="user"?"Nutzer freigeben":"Gruppe freigeben"}</label><Select portal name="subjectId" ariaLabel={subject==="user"?"Nutzer freigeben":"Gruppe freigeben"} searchable searchPlaceholder={subject==="user"?"Nutzer suchen…":"Gruppe suchen…"} placeholder={subject==="user"?"Nutzer…":"Gruppe…"} options={(subject==="user"?people.filter(person=>person.selectable):groupRows).map(row=>({value:String(row.id),label:row.name}))}/></div><div className="w-full"><label className="label">Zugriff</label><Select portal name="accessLevel" ariaLabel={`Zugriff für neue ${subject==="user"?"Personenfreigabe":"Gruppenfreigabe"}`} defaultValue="read" options={ACCESS_LEVEL_OPTIONS}/></div></MeetingActionForm>)}</div>
      <div className="mt-4 space-y-2">{!grants.length&&<p className="text-sm text-slate-500">Noch keine Freigaben (nur Eigentümer &amp; Admins haben Zugriff).</p>}{grants.map(grant=>{const person=people.find(p=>p.id===grant.userId);const name=person?.name??groupRows.find(g=>g.id===grant.groupId)?.name??"Freigabe";return <div key={grant.id} className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-slate-200 px-3 py-2"><span className="inline-flex min-w-0 max-w-full items-center gap-2 text-sm"><span className="shrink-0">{person?<Avatar username={name} src={person.avatarPath?`/api/avatar/${person.id}`:null} size={22}/>:<Icon icon={UsersRound} size={16} className="text-muted" />}</span><span className="min-w-0 break-all">{name}{grant.groupId?" (Gruppe)":""}</span></span>
        <MeetingActionForm preserveValues action={areaGrantAction.bind(null,id)} compact><input type="hidden" name="subject" value={grant.userId?"user":"group"}/><input type="hidden" name="subjectId" value={grant.userId??grant.groupId??""}/><div className="w-full max-w-full sm:w-56"><Select portal name="accessLevel" ariaLabel={`Zugriff für ${name}`} defaultValue={grant.accessLevel} key={`${grant.id}-${grant.accessLevel}`} options={ACCESS_LEVEL_OPTIONS}/></div></MeetingActionForm>
        <MeetingActionForm preserveValues action={areaGrantAction.bind(null,id)} compact submit="Entfernen"><input type="hidden" name="subject" value={grant.userId?"user":"group"}/><input type="hidden" name="subjectId" value={grant.userId??grant.groupId??""}/><input type="hidden" name="accessLevel" value="remove"/></MeetingActionForm>
  </div>;})}</div>
    </CollapsibleSection>
    {managementPeople&&<CollapsibleSection group="Zugriff" title="Verwaltungsrechte vergeben"><MeetingAreaManagementSettings areaId={id} {...managementPeople}/></CollapsibleSection>}
    {fullManagement&&<CollapsibleSection group="Gefahrenzone" tone="danger" title="Sitzungsbereich löschen">
      <DeleteConfirm action={deleteMeetingAreaAction.bind(null,id)} confirmName={area.name} buttonLabel="Sitzungsbereich löschen" title={`Sitzungsbereich „${area.name}“ löschen`}/>
    </CollapsibleSection>}
    </AutoSettingsLayout>
  </div>;
}
