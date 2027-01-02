// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
import { and, eq, notInArray, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { boards, cards, cardActivity, cardBudgetPlans, cardBudgetPositions, cardMeetingLinks, meetingAreas, meetings, meetingTopics, meetingTopicCards, users, type User } from "@/lib/db/schema";
import { berlinYear, closedAccountYear } from "@/lib/finance-accounts";
import { canAccessBoard } from "@/lib/authz";
import { getVisibleFieldKeys } from "@/lib/board-fields";
import { activeRows } from "@/lib/trash-visibility";
import { accessibleMeetings, canManageMeeting, requireMeeting } from "./access";
import { touchMeeting } from "./service";
import { lockColumnOrder } from "@/lib/card-move";
import { berlinInputDate } from "./validation";
import { lockFinanceMeetings, scheduleFinancialCard, finishFinancialMove, withdrawOtherFinanceTopics, WITHDRAWN_PLAN_ERROR, type FinancialMove } from "./finance-status";
import { syncCardCashbookDocuments } from "@/lib/cashbook/documents";
import { parseDbId } from "@/lib/ids";

export async function meetingOptions(user:User) {
  return (await accessibleMeetings(user)).map(m=>({id:m.id,label:`${m.committee} · ${m.title}${m.startsAt?` · ${berlinInputDate(m.startsAt).slice(0,10).split("-").reverse().join(".")}`:" · Termin offen"}${m.state==="closed"?" · abgeschlossen":""}`}));
}
export async function cardMeetingInfo(user:User,cardId:number) {
  const [link]=await db.select().from(cardMeetingLinks).where(eq(cardMeetingLinks.cardId,cardId));
  if(!link?.meetingId)return {id:null,label:null,revision:link?.revision??-1};
  const meeting=await requireMeeting(user,link.meetingId).catch(()=>null);
  return {id:meeting?.id??null,label:meeting?`${meeting.committee} · ${meeting.title}`:"Verknüpfte Sitzung (kein Zugriff)",revision:link.revision};
}
/** A board writer may perform exactly this financial agenda operation with meeting read access.
 * Area -> meeting -> board -> card order matches the existing finance planner. */
export async function linkCardMeeting(user:User,cardId:number,meetingId:number|null,revision:number) {
  if(parseDbId(cardId)==null)throw new Error("Antrag nicht mehr verfügbar.");
  if(meetingId!==null&&parseDbId(meetingId)==null)throw new Error("Bitte eine gültige Sitzung auswählen.");
  const [source]=await db.select({card:cards,board:boards}).from(cards).innerJoin(boards,eq(boards.id,cards.boardId)).where(and(activeRows.cards,eq(cards.id,cardId)));
  if(!source?.board.isApplicationBoard||!await canAccessBoard(user,source.board,"write")||!(await getVisibleFieldKeys(source.board.id)).has("meeting"))throw new Error("Kein Schreibzugriff auf das Sitzungsfeld.");
  const target=meetingId==null?null:await requireMeeting(user,meetingId);
  const previous=await db.select().from(cardMeetingLinks).where(eq(cardMeetingLinks.cardId,cardId));
  const oldMeetingId=previous[0]?.meetingId;
  let move:FinancialMove|undefined;
  await db.transaction(async tx=>{
    const ids=[...new Set([oldMeetingId,target?.id].filter((id):id is number=>id!=null))].sort((a,b)=>a-b);
    // Eine Sitzung im Papierkorb ist eingefroren: Ihr TOP bleibt unverändert, die Karte lässt sich trotzdem lösen.
    const affected=ids.length?await tx.select().from(meetings).where(sql`${activeRows.meetings} and ${meetings.id} in (${sql.join(ids.map(id=>sql`${id}`),sql`,`)})`):[];
    if(target)await lockFinanceMeetings(tx,cardId,target,affected);
    else{
      for(const areaId of [...new Set(affected.map(m=>m.areaId))].sort((a,b)=>a-b))await tx.select().from(meetingAreas).where(eq(meetingAreas.id,areaId)).for("share");
      for(const id of ids)await tx.select().from(meetings).where(eq(meetings.id,id)).for("update");
    }
    const [actor]=await tx.select().from(users).where(eq(users.id,user.id)).for("share");
    // Das Einplanen kann die Karte in die Zielspalte des Bereichs verschieben: Spaltenordnung vor Board und Karte, wie `moveCard`.
    if(target)await lockColumnOrder(tx,source.board.id);
    const [liveBoard]=await tx.select().from(boards).where(and(activeRows.boards,eq(boards.id,source.board.id))).for("share");
    if(!actor?.isActive||!liveBoard||!await canAccessBoard(actor,liveBoard,"write"))throw new Error("Kein Schreibzugriff.");
    const [card]=await tx.select().from(cards).where(and(activeRows.cards,eq(cards.id,cardId))).for("update");
    if(!card||card.boardId!==liveBoard.id)throw new Error("Antrag nicht mehr verfügbar.");
    const [current]=await tx.select().from(cardMeetingLinks).where(eq(cardMeetingLinks.cardId,cardId)).for("update");
    if((current?.revision??-1)!==revision||(current?.meetingId??null)!==(oldMeetingId??null))throw new Error("Die Sitzungsverknüpfung wurde geändert. Bitte neu laden.");
    // Nach Erwerb der Sitzungssperren frisch laden, damit startsAt und state aktuell sind.
    const liveAffected=ids.length?await tx.select().from(meetings).where(sql`${activeRows.meetings} and ${meetings.id} in (${sql.join(ids.map(id=>sql`${id}`),sql`,`)})`):[];
    if(liveBoard.fiscalYearId==null){
      const oldMeeting=oldMeetingId?liveAffected.find(m=>m.id===oldMeetingId):undefined;
      const newMeeting=target?liveAffected.find(m=>m.id===target.id):undefined;
      const oldYear=berlinYear(oldMeeting?.startsAt??card.createdAt);
      const newYear=berlinYear(newMeeting?.startsAt??card.createdAt);
      if(oldYear!==newYear){
        const [plan]=await tx.select().from(cardBudgetPlans).where(and(activeRows.cardBudgetPlans,eq(cardBudgetPlans.cardId,cardId)));
        const positions=plan?[]:await tx.select({accountId:cardBudgetPositions.accountId}).from(cardBudgetPositions).where(and(activeRows.cardBudgetPositions,eq(cardBudgetPositions.cardId,cardId)));
        const accs=[...new Set(plan?plan.allocations.flatMap(a=>a.accountId?[a.accountId]:[]):card.budgetMode==="positions"?positions.map(p=>p.accountId):card.accountId?[card.accountId]:[])];
        if(accs.length&&(await closedAccountYear(accs,oldYear,tx)||await closedAccountYear(accs,newYear,tx))){
          throw new Error(`Die Sitzungsverknüpfung kann nicht gewechselt werden, weil das Haushaltsjahr ${oldYear} oder ${newYear} für mindestens ein eingeplantes Konto bereits abgeschlossen ist.`);
        }
      }
    }
    if(target){
      if(card.withdrawnAt)throw new Error(WITHDRAWN_PLAN_ERROR);
      const live=await requireMeeting(actor,target.id);
      const [existing]=await tx.select().from(meetingTopics).where(and(activeRows.meetingTopics,eq(meetingTopics.meetingId,live.id),eq(meetingTopics.financeCardId,cardId),eq(meetingTopics.transferred,false)));
      if(live.state==="closed"){
        const closedError="Diese Sitzung ist abgeschlossen. Für eine neue Einplanung muss ihre Verwaltung sie zuerst wieder öffnen.";
        if(!existing)throw new Error(closedError);
        if(!canManageMeeting(actor,live)){
          const [parent]=existing.parentId!=null?await tx.select({confidential:meetingTopics.confidential}).from(meetingTopics).where(and(activeRows.meetingTopics,eq(meetingTopics.id,existing.parentId))):[];
          if(existing.confidential||parent?.confidential)throw new Error(closedError);
        }
      }
      if(live.state!=="closed"){
        await touchMeeting(tx,live.id);
        let [root]=await tx.select().from(meetingTopics).where(and(activeRows.meetingTopics,eq(meetingTopics.meetingId,live.id),eq(meetingTopics.isFinanceTopic,true),eq(meetingTopics.transferred,false)));
        if((root?.confidential||existing?.confidential)&&!canManageMeeting(actor,live))throw new Error("Der Antrag kann derzeit nicht in diese Sitzung eingeplant werden. Bitte wende dich an die Sitzungsverwaltung.");
        const [max]=await tx.select({n:sql<number>`coalesce(max(${meetingTopics.position}),-1)+1`}).from(meetingTopics).where(and(activeRows.meetingTopics,eq(meetingTopics.meetingId,live.id)));
        if(!root)[root]=await tx.insert(meetingTopics).values({meetingId:live.id,title:"Finanzanträge",isFinanceTopic:true,kind:"decision",state:"scheduled",createdBy:actor.id,position:max.n}).returning();
        if(!["scheduled","treated"].includes(root.state))throw new Error("Der Finanzanträge-Haupt-TOP muss zunächst wieder eingeplant werden.");
        if(!existing){const [area]=await tx.select().from(meetingAreas).where(eq(meetingAreas.id,live.areaId));const [topic]=await tx.insert(meetingTopics).values({meetingId:live.id,parentId:root.id,section:root.section,confidential:root.confidential,title:"Finanzantrag",isFinanceItem:true,financeCardId:cardId,motion:area.financeMotionTemplate,kind:"decision",state:"scheduled",createdBy:actor.id,position:max.n+1}).returning();await tx.insert(meetingTopicCards).values({topicId:topic.id,cardId});}
        else if(!["scheduled","treated"].includes(existing.state))await tx.update(meetingTopics).set({state:"scheduled",parentId:root.id,section:root.section,confidential:root.confidential||existing.confidential}).where(eq(meetingTopics.id,existing.id));
        const [area]=await tx.select().from(meetingAreas).where(eq(meetingAreas.id,live.areaId));
        // Configured status transitions retain the normal source restrictions and card lock rules.
        if(!card.lockedAt&&area.financeBoardId===liveBoard.id&&area.financeTargetStatusId&&(!area.financeSourceStatusIds.length||area.financeSourceStatusIds.includes(card.statusId)))move=await scheduleFinancialCard(tx,actor,cardId,live,root.id);
        // Auch ohne Spaltenwechsel steht der Antrag nur auf einer offenen Tagesordnung.
        else await withdrawOtherFinanceTopics(tx,cardId,live.id);
      }
      if(!card.lockedAt)await tx.update(cards).set({meeting:live.startsAt?berlinInputDate(live.startsAt).slice(0,10):null,updatedAt:new Date()}).where(eq(cards.id,cardId));
    }else if(!card.lockedAt)await tx.update(cards).set({meeting:null,updatedAt:new Date()}).where(eq(cards.id,cardId));
    if(oldMeetingId&&oldMeetingId!==target?.id){const old=liveAffected.find(m=>m.id===oldMeetingId);if(old&&old.state!=="closed"){await tx.update(meetingTopics).set({state:"withdrawn"}).where(and(activeRows.meetingTopics,eq(meetingTopics.meetingId,oldMeetingId),eq(meetingTopics.financeCardId,cardId),eq(meetingTopics.transferred,false),notInArray(meetingTopics.state,["treated","withdrawn"])));await touchMeeting(tx,oldMeetingId);}}
    // scheduleFinancialCard may already have set the same link inside this transaction.
    const [latest]=await tx.select().from(cardMeetingLinks).where(eq(cardMeetingLinks.cardId,cardId));
    await tx.insert(cardMeetingLinks).values({cardId,meetingId,revision:(latest?.revision??-1)+1,updatedBy:user.id}).onConflictDoUpdate({target:cardMeetingLinks.cardId,set:{meetingId,revision:(latest?.revision??-1)+1,updatedBy:user.id}});
    await tx.insert(cardActivity).values({cardId,userId:user.id,type:"meeting",detail:target?`Sitzung verknüpft: ${target.title}`:"Sitzungsverknüpfung entfernt"});
  });
  await finishFinancialMove(move);await syncCardCashbookDocuments(cardId);
}
