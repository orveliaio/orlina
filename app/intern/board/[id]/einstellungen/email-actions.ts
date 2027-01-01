// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
"use server";
import { activeRows } from "@/lib/trash-visibility";
import { and as trashAnd } from "drizzle-orm";
import { and, eq } from "drizzle-orm";
import { notFound } from "next/navigation";
import { revalidatePath } from "next/cache";
import { requireUser } from "@/lib/auth";
import { canConfigureBoardSettings, getBoardById } from "@/lib/authz";
import { canConfigureInventorySettings, getInventoryBoardById } from "@/lib/inventory";
import { db } from "@/lib/db";
import { boardEmailRules, boards, boardStatuses, inventoryBoards } from "@/lib/db/schema";
import { parseEmailRecipients } from "@/lib/email-validation";

export async function saveBoardEmailRuleAction(boardId:number,statusId:number,_previous:{error?:string;success?:string},form:FormData):Promise<{error?:string;success?:string}> {
  const user=await requireUser();const board=await getBoardById(boardId);
  if(!board)notFound();
  if(board.inventoryBoardId!=null){const inventory=await getInventoryBoardById(board.inventoryBoardId);if(!inventory||inventory.loanBoardId!==board.id||!(await canConfigureInventorySettings(user,inventory)))notFound();}
  else if(!(await canConfigureBoardSettings(user,board)))notFound();
  if(!Number.isSafeInteger(statusId)||statusId<1||statusId>2147483647)return {error:"Ungültige Spalte."};
  const enabled=form.get("enabled")==="on";const raw=String(form.get("recipients")??"");
  if(raw.length>15000)return {error:"Zu viele Empfangsadressen."};
  const recipients=raw.trim()?parseEmailRecipients(raw):[];
  if(recipients===null||(enabled&&!recipients.length))return {error:"Bitte 1 bis 50 gültige E-Mail-Adressen angeben."};
  const outcome = await db.transaction(async (tx): Promise<{ error?: string }> => {
    const [liveBoard] = await tx.select().from(boards).where(trashAnd(activeRows.boards, eq(boards.id, board.id))).for("share");
    if (!liveBoard) return { error: "Das Board ist nicht mehr verfügbar." };
    if (liveBoard.closedAt) return { error: "Dieses Board ist abgeschlossen und kann nicht mehr geändert werden." };
    if (liveBoard.inventoryBoardId != null) {
      const [liveInv] = await tx.select().from(inventoryBoards).where(trashAnd(activeRows.inventoryBoards, eq(inventoryBoards.id, liveBoard.inventoryBoardId))).for("share");
      if (!liveInv || liveInv.loanBoardId !== liveBoard.id || !(await canConfigureInventorySettings(user, liveInv))) {
        return { error: "Kein Verwaltungszugriff." };
      }
    } else if (!(await canConfigureBoardSettings(user, liveBoard))) {
      return { error: "Kein Verwaltungszugriff." };
    }
    const [status]=await tx.select({id:boardStatuses.id}).from(boardStatuses).where(trashAnd(activeRows.boardStatuses, and(eq(boardStatuses.id,statusId),eq(boardStatuses.boardId,liveBoard.id))));
    if(!status)return {error:"Die Spalte gehört nicht zu diesem Board."};
    await tx.insert(boardEmailRules).values({statusId,enabled,recipients}).onConflictDoUpdate({target:boardEmailRules.statusId,set:{enabled,recipients}});
    return {};
  });
  if (outcome.error) return outcome;
  revalidatePath(`/intern/board/${boardId}/einstellungen`);
  if(board.inventoryBoardId!=null)revalidatePath(`/intern/inventar/${board.inventoryBoardId}/einstellungen`);
  return {success:"E-Mail-Regel gespeichert."};
}
