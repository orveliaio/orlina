// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
import {systemUserId} from "@/lib/system-user";
import { parseDbId } from "@/lib/ids";
import { activeRows } from "@/lib/trash-visibility";
import { and as trashAnd } from "drizzle-orm";
import {and,eq,inArray,isNull} from "drizzle-orm";
import {db} from "@/lib/db";
import { byText } from "@/lib/db/sort";
import {boards,financeBoards,inventoryBoards,boardOwners,financeBoardOwners,inventoryBoardOwners,roadmaps,roadmapOwners,users,type User} from "@/lib/db/schema";
export type OwnershipKind="board"|"finance"|"inventory"|"roadmap";
const resources={board:boards,finance:financeBoards,inventory:inventoryBoards,roadmap:roadmaps};
const memberships={board:boardOwners,finance:financeBoardOwners,inventory:inventoryBoardOwners,roadmap:roadmapOwners};
export class OwnershipError extends Error {}
export async function isResourceOwner(kind:OwnershipKind,resource:{id:number;ownerId:number},userId:number):Promise<boolean>{
  if(resource.ownerId===userId)return true;
  const t=memberships[kind];const [row]=await db.select({id:t.userId}).from(t).where(and(eq(t.boardId,resource.id),eq(t.userId,userId))).limit(1);return !!row;
}
export async function additionalOwnedIds(kind:OwnershipKind,userId:number){const t=memberships[kind];return db.select({id:t.boardId}).from(t).where(eq(t.userId,userId));}
export type ResourceOwner={id:number;username:string;name:string|null;isActive:boolean};
export async function resourceOwners(kind:OwnershipKind,id:number){return (await resourceOwnersOf(kind,[id])).get(id)!;}
/** Eigentümer vieler Bereiche mit drei Abfragen (Listen); jeder angefragte Bereich hat einen Eintrag. */
export async function resourceOwnersOf(kind:OwnershipKind,ids:number[]):Promise<Map<number,ResourceOwner[]>>{
  const result=new Map<number,ResourceOwner[]>(ids.map(id=>[id,[]]));if(!ids.length)return result;
  const t=resources[kind],m=memberships[kind];
  const [rows,extra]=await Promise.all([
    db.select({id:t.id,ownerId:t.ownerId}).from(t).where(and(inArray(t.id,ids),isNull(t.deletedAt))),
    db.select({id:m.boardId,userId:m.userId}).from(m).where(inArray(m.boardId,ids)),
  ]);
  if(!rows.length)return result;
  const people=await db.select({id:users.id,username:users.username,name:users.name,isActive:users.isActive}).from(users).where(inArray(users.id,[...new Set([...rows.map(row=>row.ownerId),...extra.map(row=>row.userId)])])).orderBy(byText(users.username));
  for(const row of rows){const owners=new Set([row.ownerId,...extra.filter(entry=>entry.id===row.id).map(entry=>entry.userId)]);result.set(row.id,people.filter(person=>owners.has(person.id)));}
  return result;
}
/** Lock the resource to serialize appointments, departures and last-owner checks. */
export async function changeOwnership(actor:User,kind:OwnershipKind,id:number,targetId:number,operation:"add"|"remove",confirmation:string){
  if(!Object.hasOwn(resources,kind))throw new OwnershipError("Ungültiges Board.");
  if(!actor.isActive||parseDbId(id)==null||parseDbId(targetId)==null||!["add","remove"].includes(operation))throw new OwnershipError("Ungültige Eigentümeränderung.");
  if(typeof confirmation!=="string"||confirmation.trim()!==(operation==="add"?"ERNENNEN":"ENTZIEHEN"))throw new OwnershipError("Bitte die Änderung durch Eingabe des Bestätigungsworts bestätigen.");
  if(kind==="board"){
    const [board]=await db.select({inventoryId:boards.inventoryBoardId}).from(boards).where(trashAnd(activeRows.boards, eq(boards.id,id)));
    if(board?.inventoryId!=null)return changeOwnership(actor,"inventory",board.inventoryId,targetId,operation,confirmation);
  }
  const t=resources[kind],m=memberships[kind];
  const denied="Kein Zugriff oder Bereich nicht gefunden.";
  await db.transaction(async tx=>{
    const [liveActor]=await tx.select().from(users).where(eq(users.id,actor.id)).for("share");
    if(!liveActor?.isActive)throw new OwnershipError(denied);
    // Berechtigung vor Zeilensperre und vor System-Eigentümer-Hinweis prüfen (kein Existenz-/System-Orakel).
    const [peek]=await tx.select({id:t.id,ownerId:t.ownerId}).from(t).where(and(eq(t.id,id),isNull(t.deletedAt)));
    if(!peek)throw new OwnershipError(denied);
    if(liveActor.role!=="admin"&&peek.ownerId!==actor.id){
      const [member]=await tx.select({id:m.userId}).from(m).where(and(eq(m.boardId,id),eq(m.userId,actor.id))).limit(1);
      if(!member)throw new OwnershipError(denied);
    }
    const [resource]=await tx.select({id:t.id,ownerId:t.ownerId}).from(t).where(and(eq(t.id,id),isNull(t.deletedAt))).for("update");
    if(!resource)throw new OwnershipError(denied);
    const extra=await tx.select({id:m.userId}).from(m).where(eq(m.boardId,id));const owners=new Set([resource.ownerId,...extra.map(x=>x.id)]);
    if(liveActor.role!=="admin"&&!owners.has(actor.id))throw new OwnershipError(denied);
    if(resource.ownerId===await systemUserId(tx))throw new OwnershipError("Dieser Bereich gehört zu einem Haushaltsjahr und damit dem System; die Eigentümerschaft kann nicht geändert werden.");
    if(operation==="add"){
      const [target]=await tx.select().from(users).where(and(eq(users.id,targetId),eq(users.isActive,true),eq(users.isSystem,false))).for("share");
      if(!target)throw new OwnershipError("Bitte eine aktive Person auswählen.");
      if(!owners.has(targetId))await tx.insert(m).values({boardId:id,userId:targetId});
      return;
    }
    if(liveActor.role!=="admin"&&actor.id!==targetId)throw new OwnershipError("Nur Admins dürfen anderen Personen die Eigentümerschaft entziehen.");
    if(!owners.has(targetId))throw new OwnershipError("Diese Person ist kein Eigentümer mehr.");
    if(owners.size===1)throw new OwnershipError("Dies ist der letzte Eigentümer. Ernenne zuerst mindestens eine weitere Person zum Eigentümer.");
    if(resource.ownerId===targetId){
      const successor=[...owners].filter(x=>x!==targetId).sort((a,b)=>a-b)[0];
      await tx.update(t).set({ownerId:successor}).where(and(eq(t.id,id),isNull(t.deletedAt)));
      await tx.delete(m).where(and(eq(m.boardId,id),eq(m.userId,successor)));
      if(kind==="inventory")await tx.update(boards).set({ownerId:successor}).where(and(eq(boards.inventoryBoardId,id),isNull(boards.deletedAt)));
    }
    await tx.delete(m).where(and(eq(m.boardId,id),eq(m.userId,targetId)));
  });
}
