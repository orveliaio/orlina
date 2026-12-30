// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
"use server";
import { reportErrorMessage } from "@/lib/reports/errors";
import {redirect} from "next/navigation";
import {revalidatePath} from "next/cache";
import {asc,eq} from "drizzle-orm";
import {and as trashAnd} from "drizzle-orm";
import {requireAdmin} from "@/lib/auth";
import {createBoardFromTemplate,type TemplateRoleAssignment} from "@/lib/boards";
import { parseDbId } from "@/lib/ids";
import {sanitizeMultiLine,sanitizeSingleLine} from "@/lib/text";
import {db} from "@/lib/db";
import {boardTemplateStatuses} from "@/lib/db/schema";
import {activeRows} from "@/lib/trash-visibility";
import {applicationRoleIssues} from "@/lib/application-board-roles";
import {BoardConversionError,convertLegacyBoard} from "@/lib/board-conversion";

/** Spaltenrollen aus dem Erstell-Dialog (Indizes der Vorlagenspalten). */
function parseRoles(form:FormData,count:number):TemplateRoleAssignment{
 const valid=(value:number)=>Number.isSafeInteger(value)&&value>=0&&value<count;
 const one=(key:string)=>{const raw=String(form.get(`role_${key}`)??"");if(raw==="")return null;const value=Number(raw);return valid(value)?value:null;};
 const many=(key:string)=>[...new Set(form.getAll(`role_${key}`).map(Number))].filter(valid);
 return {lock:many("lock"),receipt:many("receipt"),amendment:many("amendment"),rejected:one("rejected"),withdrawn:one("withdrawn"),expired:one("expired"),completed:one("completed"),receipt_target:one("receipt_target"),resubmit:one("resubmit")};
}

export async function createApplicationBoardAction(_previous:{error?:string},form:FormData):Promise<{error?:string}>{
 const user=await requireAdmin(),name=sanitizeSingleLine(form.get("name")),description=sanitizeMultiLine(form.get("description"));
 if(!name||name.length>120||description.length>500)return {error:"Bitte einen Namen mit höchstens 120 Zeichen und eine Beschreibung mit höchstens 500 Zeichen eingeben."};
 const templateId=parseDbId(form.get("templateId"));
 if(templateId==null)return {error:"Bitte eine Spaltenvorlage wählen. Antragsboards brauchen Spalten mit Pflichtrollen."};
 const fiscalRaw=String(form.get("fiscalYearId")??"").trim();
 const fiscalYearId=fiscalRaw?parseDbId(fiscalRaw):null;
 if(fiscalRaw&&fiscalYearId==null)return {error:"Bitte ein gültiges Haushaltsjahr wählen."};
 const columns=await db.select({name:boardTemplateStatuses.name}).from(boardTemplateStatuses).where(trashAnd(activeRows.boardTemplateStatuses,eq(boardTemplateStatuses.templateId,templateId))).orderBy(asc(boardTemplateStatuses.position),asc(boardTemplateStatuses.id));
 if(!columns.length)return {error:"Die gewählte Vorlage hat keine Spalten."};
 // Die Rollen kommen als Positionen: Wurde die Vorlage inzwischen geändert, träfen sie andere Spalten.
 if(form.has("templateColumns")&&String(form.get("templateColumns"))!==JSON.stringify(columns.map(column=>column.name)))return {error:"Die Spaltenvorlage wurde inzwischen geändert. Bitte lade die Seite neu und ordne die Spalten erneut zu."};
 const attachmentFields=form.getAll("attachmentFields").map(String);
 const roles=parseRoles(form,columns.length);
 // Gleiche Prüfung wie in den Board-Einstellungen; Spalten-IDs sind hier die Indizes + 1.
 const id=(index:number|null|undefined)=>index==null?null:index+1;
 const issues=applicationRoleIssues({isApplicationBoard:true,attachmentFields,completedStatusId:id(roles.completed),expiredStatusId:id(roles.expired),rejectedStatusId:id(roles.rejected),withdrawnStatusId:id(roles.withdrawn),receiptToStatusId:id(roles.receipt_target),resubmitStatusId:id(roles.resubmit)},
  columns.map((column,index)=>({id:index+1,name:column.name,isLockColumn:roles.lock.includes(index),isReceiptTrigger:roles.receipt.includes(index),allowsAmendment:roles.amendment.includes(index)})),{settings:true});
 if(issues.length)return {error:`Bitte alle Pflichtspalten zuordnen: ${issues.join(" ")}`};
 let boardId:number;
 try{boardId=await createBoardFromTemplate(user.id,name,description||null,templateId,{attachmentFields,fiscalYearId,roles});}
 catch(error){return {error:reportErrorMessage(error, "Antragsboard konnte nicht erstellt werden.", "admin/antragsboards")};}
 redirect(`/intern/board/${boardId}`);
}

/** Altes Board (vor den Boardtypen) einmalig in ein Antragsboard umwandeln; danach fehlen meist noch Pflichtspalten. */
export async function convertLegacyBoardAction(boardId:number,confirmation?:string):Promise<{error?:string}>{
 const user=await requireAdmin();
 try{await convertLegacyBoard(user,boardId,confirmation);}
 catch(error){if(error instanceof BoardConversionError)return {error:error.message};throw error;}
 revalidatePath("/admin/antragsboards");revalidatePath("/admin/boards");revalidatePath("/admin/jahre","layout");revalidatePath("/intern","layout");
 return {};
}
