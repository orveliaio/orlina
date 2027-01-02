// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
import { activeRows } from "@/lib/trash-visibility";
import { and as trashAnd } from "drizzle-orm";
import { effectiveDoneStatusId } from "@/lib/board-trigger-policy";
import {and,eq,inArray,isNull,ne,sql} from "drizzle-orm";
import {db} from "@/lib/db";
import {boards,boardStatuses,boardCardFields,cards,cardActivity,cardBudgetPlans,cardBudgetPositions,meetingAreas,meetings,meetingTopics,cardMeetingLinks,type User} from "@/lib/db/schema";
import {berlinYear,closedAccountYear} from "@/lib/finance-accounts";
import {canAccessBoard} from "@/lib/authz";
import {MeetingError} from "./access";
import {berlinInputDate} from "./validation";
import {doneSinceForStatus} from "@/lib/done-archive";
import {applyStatusTriggerAssignments} from "@/lib/trigger-assignments";
import {archiveAfterCommit} from "@/lib/archive";
import {lockColumnOrder} from "@/lib/card-move";
import {bookedFinalStatusError} from "@/lib/card-final-status";
type Tx=Parameters<Parameters<typeof db.transaction>[0]>[0];
export const WITHDRAWN_PLAN_ERROR="Dieser Antrag wurde zurückgezogen und kann nicht mehr eingeplant werden.";
export type FinancialMove={cardId:number;targetId:number;moved:boolean};
/** Offene Sitzungen, in denen der Antrag außer in `meetingId` noch vorgeschlagen oder eingeplant ist. */
const otherFinanceMeetings=(tx:Tx,cardId:number,meetingId:number)=>tx.selectDistinct({id:meetings.id,areaId:meetings.areaId}).from(meetingTopics).innerJoin(meetings,and(activeRows.meetings,eq(meetings.id,meetingTopics.meetingId)))
 .where(and(activeRows.meetingTopics,eq(meetingTopics.financeCardId,cardId),eq(meetingTopics.transferred,false),inArray(meetingTopics.state,["proposed","scheduled"]),ne(meetings.id,meetingId),ne(meetings.state,"closed")));
/**
 * Vor `touchMeeting` aufrufen, wenn ein Finanzantrag eingeplant wird: sperrt neben der Zielsitzung auch die
 * Sitzungen, aus denen er dabei herausfällt, erst alle Bereiche, dann alle Sitzungen aufsteigend. `further` sind
 * weitere Sitzungen, die derselbe Vorgang ändert.
 */
export async function lockFinanceMeetings(tx:Tx,cardId:number,meeting:{id:number;areaId:number},further:{id:number;areaId:number}[]=[]){
 const affected=[...new Map([...await otherFinanceMeetings(tx,cardId,meeting.id),...further,meeting].map(row=>[row.id,row])).values()];
 for(const areaId of [...new Set(affected.map(row=>row.areaId))].sort((a,b)=>a-b))await tx.select({id:meetingAreas.id}).from(meetingAreas).where(eq(meetingAreas.id,areaId)).for("share");
 for(const id of affected.map(row=>row.id).sort((a,b)=>a-b))await tx.select({id:meetings.id}).from(meetings).where(eq(meetings.id,id)).for("update");
}
/** Ein Antrag steht nur auf einer offenen Tagesordnung: Wer ihn neu einplant, zieht ihn aus den anderen zurück. */
export async function withdrawOtherFinanceTopics(tx:Tx,cardId:number,meetingId:number){
 const others=await otherFinanceMeetings(tx,cardId,meetingId);
 if(!others.length)return;
 const ids=others.map(row=>row.id);
 await tx.update(meetingTopics).set({state:"withdrawn"}).where(and(activeRows.meetingTopics,eq(meetingTopics.financeCardId,cardId),eq(meetingTopics.transferred,false),inArray(meetingTopics.state,["proposed","scheduled"]),inArray(meetingTopics.meetingId,ids)));
 await tx.update(meetings).set({revision:sql`${meetings.revision}+1`}).where(inArray(meetings.id,ids));
}
/** Existing financial occurrences use the same card side effects when planned again. */
export async function scheduleFinancialCard(tx:Tx,user:User,cardId:number,meeting:{id?:number;areaId:number;startsAt:Date|null},parentId?:number|null):Promise<FinancialMove>{
 if(parentId!=null){const [parent]=await tx.select().from(meetingTopics).where(trashAnd(activeRows.meetingTopics, eq(meetingTopics.id,parentId)));if(!parent?.isFinanceTopic||parent.transferred||!["scheduled","treated"].includes(parent.state))throw new MeetingError("Bitte zuerst den Finanzanträge-Haupt-TOP einplanen.");}
 if(!meeting.startsAt)throw new MeetingError("Bitte zuerst das Sitzungsdatum festlegen.");
 const [area]=await tx.select().from(meetingAreas).where(eq(meetingAreas.id,meeting.areaId)).for("share");
 // Über die Sitzungsauswahl der Karte entstehen Finanz-TOPs auch in Bereichen mit einem anderen oder ohne
 // Antragsboard. Maßgeblich ist deshalb das Board der Karte; nur das Board des Bereichs hat eine Zielspalte.
 const [source]=await tx.select({boardId:cards.boardId}).from(cards).where(and(activeRows.cards,eq(cards.id,cardId)));
 // Wie `moveCard`: erst die Spaltenordnung des Boards, dann Board und Karte. Aufrufer, die Board oder Karte schon
 // vorher sperren, nehmen diese Sperre selbst zuerst (hier dann ohne Wirkung).
 if(source!=null&&area?.financeBoardId===source.boardId&&area.financeTargetStatusId!=null)await lockColumnOrder(tx,source.boardId);
 const [board]=source==null?[]:await tx.select().from(boards).where(and(activeRows.boards,eq(boards.id,source.boardId))).for("share");
 if(!board||board.inventoryBoardId!=null||!await canAccessBoard(user,board,"write"))throw new MeetingError("Zum Einplanen ist Schreibzugriff auf das Antragsboard der Karte erforderlich.");
 const [target]=area?.financeBoardId!==board.id||area.financeTargetStatusId==null?[]:await tx.select().from(boardStatuses).where(and(activeRows.boardStatuses,eq(boardStatuses.id,area.financeTargetStatusId),eq(boardStatuses.boardId,board.id))).for("share");
 const [card]=await tx.select().from(cards).where(and(activeRows.cards,eq(cards.id,cardId),eq(cards.boardId,board.id),isNull(cards.archivedAt))).for("update");
 if(!card)throw new MeetingError("Die Finanzantragskarte ist nicht mehr auf ihrem Antragsboard verfügbar.");
 if(card.withdrawnAt)throw new MeetingError(WITHDRAWN_PLAN_ERROR);
 if(meeting.id!=null&&board.fiscalYearId==null){
  const [targetMeeting]=await tx.select({startsAt:meetings.startsAt}).from(meetings).where(and(activeRows.meetings,eq(meetings.id,meeting.id)));
  const [existingLink]=await tx.select({meetingId:cardMeetingLinks.meetingId}).from(cardMeetingLinks).where(eq(cardMeetingLinks.cardId,card.id)).for("update");
  if(existingLink?.meetingId!==meeting.id){
   const [oldMeeting]=existingLink?.meetingId!=null?await tx.select({startsAt:meetings.startsAt}).from(meetings).where(and(activeRows.meetings,eq(meetings.id,existingLink.meetingId))):[];
   const oldYear=berlinYear(oldMeeting?.startsAt??card.createdAt);
   const newYear=berlinYear((targetMeeting?.startsAt??meeting.startsAt)??card.createdAt);
   if(oldYear!==newYear){
    const [plan]=await tx.select().from(cardBudgetPlans).where(and(activeRows.cardBudgetPlans,eq(cardBudgetPlans.cardId,card.id)));
    const positions=plan?[]:await tx.select({accountId:cardBudgetPositions.accountId}).from(cardBudgetPositions).where(and(activeRows.cardBudgetPositions,eq(cardBudgetPositions.cardId,card.id)));
    const accs=[...new Set(plan?plan.allocations.flatMap(a=>a.accountId?[a.accountId]:[]):card.budgetMode==="positions"?positions.map(p=>p.accountId):card.accountId?[card.accountId]:[])];
    if(accs.length&&(await closedAccountYear(accs,oldYear,tx)||await closedAccountYear(accs,newYear,tx))){
     throw new MeetingError(`Die Sitzungsverknüpfung kann nicht gewechselt werden, weil das Haushaltsjahr ${oldYear} oder ${newYear} für mindestens ein eingeplantes Konto bereits abgeschlossen ist.`);
    }
   }
  }
 }
 const moved=target!=null&&card.statusId!==target.id;
 if(moved){const finalError=await bookedFinalStatusError(card.id,board,target.id,tx);if(finalError)throw new MeetingError(finalError);}
 const [last]=moved?await tx.select({position:sql<number>`coalesce(max(${cards.position}),-1)+1`}).from(cards).where(trashAnd(activeRows.cards, and(eq(cards.boardId,board.id),eq(cards.statusId,target.id),isNull(cards.archivedAt)))):[];
 const [field]=await tx.select({visible:boardCardFields.visible}).from(boardCardFields).where(and(eq(boardCardFields.boardId,board.id),eq(boardCardFields.fieldKey,"meeting")));
 await tx.update(cards).set({...(moved?{statusId:target.id,position:last.position,...(card.lockedAt?{}:{resubmittedAt:null}),doneSince:doneSinceForStatus(effectiveDoneStatusId(board),target.id,card.doneSince)}:{}),...(!card.lockedAt&&field?.visible?{meeting:berlinInputDate(meeting.startsAt).slice(0,10)}:{}),updatedAt:new Date()}).where(eq(cards.id,card.id));
 if(moved){const [source]=await tx.select({name:boardStatuses.name}).from(boardStatuses).where(trashAnd(activeRows.boardStatuses, eq(boardStatuses.id,card.statusId)));await tx.insert(cardActivity).values({cardId:card.id,userId:user.id,type:"status",detail:`${source?.name??"?"} → ${target.name} (Sitzungsplanung)`});}
 if(meeting.id!=null)await tx.insert(cardMeetingLinks).values({cardId:card.id,meetingId:meeting.id,updatedBy:user.id}).onConflictDoUpdate({target:cardMeetingLinks.cardId,set:{meetingId:meeting.id,updatedBy:user.id,revision:sql`${cardMeetingLinks.revision}+1`}});
 if(meeting.id!=null)await withdrawOtherFinanceTopics(tx,card.id,meeting.id);
 return {cardId:card.id,targetId:target?.id??card.statusId,moved};
}
export async function finishFinancialMove(move:FinancialMove|undefined){if(move?.moved){await applyStatusTriggerAssignments(move.cardId,move.targetId);await archiveAfterCommit(move.cardId);}if(move){const {syncCardCashbookDocuments}=await import("@/lib/cashbook/documents");await syncCardCashbookDocuments(move.cardId);}}
