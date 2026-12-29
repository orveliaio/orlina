import { purgeTestResource, purgeTestMeetings } from "./helpers/trash-cleanup";
// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
// Zustände, die erst durch Papierkorb, Wiederherstellung, Weitergabe oder deaktivierte Konten entstehen.
import "dotenv/config";
import {test,after,before} from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {and,eq,inArray} from "drizzle-orm";
import {db,pool} from "../lib/db";
import * as s from "../lib/db/schema";
import * as service from "../lib/meetings/service";
import * as access from "../lib/meetings/access";
import {agendaTopics} from "../lib/meetings/agenda";
import {saveMeetingTemplate,deleteMeetingTemplate} from "../lib/meetings/templates";
import {moveToTrash,restoreTrashEntry} from "../lib/trash";
import {actAs,loadServerActions} from "./helpers/server-actions";

const suffix=randomUUID(),values={title:"TOP",description:"",motion:"",presenter:"",kind:"discussion",durationMinutes:10,confidential:false,state:"scheduled",outcome:"",section:"public"};
let admin:s.User,owner:s.User,writer:s.User,areaId:number;
const meeting=(title="Sitzung")=>service.saveMeeting(owner,null,{areaId,title,startsAt:"2026-11-10T18:00",submissionDeadline:"",location:"",chair:"",state:"planning"});
const rev=async(id:number)=>(await access.requireMeeting(owner,id)).revision;
const topic=async(id:number)=>(await db.select().from(s.meetingTopics).where(eq(s.meetingTopics.id,id)))[0];
const order=async(id:number)=>agendaTopics(await access.visibleTopics(owner,id),await access.requireMeeting(owner,id)).map(row=>row.id);
const restore=async(id:number)=>restoreTrashEntry(admin,(await pool.query("select id from trash_entries where kind='topic' and entity_id=$1 and state='trashed'",[id])).rows[0].id,"WIEDERHERSTELLEN");

before(async()=>{
 assert.match(new URL(process.env.DATABASE_URL!).pathname,/^\/orlina_workflows_test_/);
 [admin,owner,writer]=await db.insert(s.users).values((["admin","user","user"] as const).map((role,index)=>({username:`lifecycle-${index}-${suffix}`,role}))).returning();
 areaId=await service.saveArea(owner,null,"Lifecycle","");
 await service.saveAreaGrant(owner,areaId,"user",writer.id,"write");
});
after(async()=>{
 for(const row of await db.select().from(s.meetings).where(eq(s.meetings.areaId,areaId)))await purgeTestResource("meeting",row.id);
 await purgeTestMeetings(areaId);await db.delete(s.meetingAreas).where(eq(s.meetingAreas.id,areaId));
 await pool.end();
});

test("a restored TOP can be sorted although its position was reused",async()=>{
 const id=await meeting(),x=await service.createTopic(owner,id,{...values,title:"X"}),y=await service.createTopic(owner,id,{...values,title:"Y"});
 await moveToTrash(owner,"topic",y,"LÖSCHEN");
 const z=await service.createTopic(owner,id,{...values,title:"Z"});
 await restore(y);
 assert.equal((await topic(y)).position,(await topic(z)).position,"Ausgangslage: gleiche Position");
 for(const next of [[x,z,y],[y,x,z],[z,y,x]]){await service.reorderTopics(owner,id,next,await rev(id));assert.deepEqual(await order(id),next);}
});

test("a remaining sub-TOP stays editable after its main TOP moved on",async()=>{
 const id=await meeting(),target=await meeting("Folgesitzung"),parent=await service.createTopic(owner,id,values),child=await service.createTopic(owner,id,{...values,parentId:parent});
 await service.setTopicStatus(owner,child,"withdrawn",await rev(id));
 await service.transferTopic(owner,parent,target,true);
 await service.saveTopic(owner,child,{...values,title:"Ergänzt",parentId:parent,state:"withdrawn"},await rev(id),true);
 assert.equal((await topic(child)).title,"Ergänzt");
 await service.setTopicStatus(owner,child,"scheduled",await rev(id));
 assert.equal((await topic(child)).state,"scheduled");
 const other=await service.createTopic(owner,id,values);
 await assert.rejects(service.saveTopic(owner,other,{...values,parentId:parent},await rev(id),true),/weitergegeben/,"keine neue Zuordnung");
});

test("restoring never creates a second active proposal of the same personal topic",async()=>{
 const id=await meeting(),target=await meeting("Folgesitzung"),personal=await service.createTopic(writer,null,values);
 const first=await service.transferTopic(writer,personal,id,true);
 await moveToTrash(owner,"topic",first,"LÖSCHEN");
 const second=await service.transferTopic(writer,personal,target,true);
 await assert.rejects(restore(first),/andere Sitzung/);
 assert.ok((await topic(first)).deletedAt,"bleibt im Papierkorb");
 await service.setTopicStatus(owner,second,"deferred",await rev(target));
 await restore(first);
 assert.equal((await topic(first)).deletedAt,null);
});

test("a main TOP with a sub-TOP in the recycle bin explains why it cannot be subordinated",async()=>{
 const id=await meeting(),root=await service.createTopic(owner,id,values),parent=await service.createTopic(owner,id,values),child=await service.createTopic(owner,id,{...values,parentId:parent});
 const subordinate=async()=>service.saveTopic(owner,parent,{...values,parentId:root},await rev(id),true);
 await assert.rejects(subordinate(),/mit Unter-TOPs/);
 await moveToTrash(owner,"topic",child,"LÖSCHEN");
 await assert.rejects(subordinate(),/Papierkorb/);
});

test("a restored sub-TOP follows the current section of its main TOP",async()=>{
 const id=await meeting(),parent=await service.createTopic(owner,id,values),child=await service.createTopic(owner,id,{...values,parentId:parent});
 await moveToTrash(owner,"topic",child,"LÖSCHEN");
 await service.setTopicStatus(owner,parent,"scheduled",await rev(id),"non_public");
 await restore(child);
 assert.equal((await topic(child)).section,"non_public");
 assert.deepEqual(await order(id),[parent,child]);
});

test("withdrawn finance items never enter the personal topics",async()=>{
 const id=await meeting(),root=await service.createTopic(owner,id,values);
 const [item]=await db.insert(s.meetingTopics).values({meetingId:id,parentId:root,title:"Finanzantrag",isFinanceItem:true,state:"withdrawn",kind:"decision",createdBy:writer.id,position:5}).returning();
 const own=await service.createTopic(writer,id,{...values,title:"Eigener TOP"});
 await service.setTopicStatus(owner,own,"withdrawn",await rev(id));
 const listed=(await access.personalTopics(writer)).map(row=>row.id);
 assert.ok(listed.includes(own));assert.ok(!listed.includes(item.id));
 await assert.rejects(service.personalTopicForAction(writer,item.id),/Finanzanträge-TOP/);
});

test("area grants need an available person, removal always works",async()=>{
 const [inactive,former]=await db.insert(s.users).values([{username:`inactive-${suffix}`,isActive:false},{username:`former-${suffix}`}]).returning();
 const [system]=await db.select().from(s.users).where(eq(s.users.isSystem,true));
 await service.saveAreaGrant(owner,areaId,"user",former.id,"read");
 await db.update(s.users).set({isActive:false}).where(eq(s.users.id,former.id));
 for(const id of [inactive.id,former.id,...(system?[system.id]:[])])await assert.rejects(service.saveAreaGrant(owner,areaId,"user",id,"write"),/nicht verfügbar/);
 await service.saveAreaGrant(owner,areaId,"user",former.id,"remove");
 assert.equal((await db.select().from(s.meetingAreaAccess).where(and(eq(s.meetingAreaAccess.areaId,areaId),inArray(s.meetingAreaAccess.userId,[inactive.id,former.id])))).length,0);
});

test("template names in the recycle bin are reported as taken",async()=>{
 const name=`Vorlage ${suffix}`,id=await saveMeetingTemplate(admin,null,name,"",[],0),other=await saveMeetingTemplate(admin,null,`${name} 2`,"",[],0);
 await deleteMeetingTemplate(admin,id,0,name);
 await assert.rejects(saveMeetingTemplate(admin,null,name,"",[],0),/auch im Papierkorb/);
 await assert.rejects(saveMeetingTemplate(admin,other,name,"",[],0),/auch im Papierkorb/);
});

test("board templates: taken names give a message, copies always find a free name",async()=>{
 const {api,close}=await loadServerActions({boards:"app/vorlagen/boards/actions.ts"});
 const form=(name:string)=>{const data=new FormData();data.set("name",name);return data;};
 const byName=async(name:string)=>(await db.select().from(s.boardTemplates).where(eq(s.boardTemplates.name,name)))[0];
 try{
  actAs(admin);
  const name=`${suffix} `.padEnd(120,"x");
  await assert.rejects(api.boards.createTemplateAction({},form(name)),/redirect/);
  const original=await byName(name);
  await assert.rejects(api.boards.duplicateTemplateAction(original.id),/redirect/);
  await assert.rejects(api.boards.duplicateTemplateAction(original.id),/redirect/);
  const copy=await byName(`${name.slice(0,113)} - copy`);
  assert.ok(copy);assert.ok(await byName(`${name.slice(0,111)} - copy 2`));
  await moveToTrash(admin,"board_template",copy.id,"LÖSCHEN",{entityName:copy.name});
  assert.match((await api.boards.createTemplateAction({},form(copy.name))).error,/auch im Papierkorb/);
  assert.match((await api.boards.renameTemplateAction(original.id,{},form(copy.name))).error,/auch im Papierkorb/);
  await assert.rejects(api.boards.duplicateTemplateAction(original.id),/redirect/,"Kopie im Papierkorb belegt den Namen");
  assert.ok(await byName(`${name.slice(0,111)} - copy 3`));
  assert.deepEqual(await api.boards.renameTemplateAction(original.id,{},form(name)),{success:"Gespeichert."});
 }finally{actAs(undefined);await close();}
});
