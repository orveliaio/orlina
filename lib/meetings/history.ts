// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
import { activeRows } from "@/lib/trash-visibility";
import { and as trashAnd } from "drizzle-orm";
import {asc,eq,inArray} from "drizzle-orm";
import {db} from "@/lib/db";
import {meetingTopics,meetingTopicActivity,type User} from "@/lib/db/schema";
import {requireTopic} from "./access";
export type TopicHistoryEntry={id:number;meetingId:number;meetingTitle:string;state:typeof meetingTopicActivity.$inferSelect.state;transferred:boolean;eventId?:number;occurredAt?:string;baseline?:boolean};
/** Resolve each destination separately; membership of a source never grants destination access. */
export async function topicDestinations(user:User,ids:number[]){
 const result:Record<number,TopicHistoryEntry[]>={};if(!ids.length)return result;
 const rows=await db.select({id:meetingTopics.id,previous:meetingTopics.previousTopicId}).from(meetingTopics).where(trashAnd(activeRows.meetingTopics, inArray(meetingTopics.previousTopicId,ids))).orderBy(asc(meetingTopics.id));
 const targets=await Promise.all(rows.map(row=>requireTopic(user,row.id).catch(()=>null)));
 for(const [index,row] of rows.entries()){const target=targets[index];if(target?.meeting){const {topic,meeting}=target;(result[row.previous!]??=[]).push({id:topic.id,meetingId:meeting.id,meetingTitle:meeting.title,state:topic.state,transferred:topic.transferred});}/* No destination metadata without live access. */}
 return result;
}
export async function personalTopicHistory(user:User,id:number):Promise<TopicHistoryEntry[]>{
 const {topic,meeting}=await requireTopic(user,id);if(meeting)return topic.createdBy===user.id&&topic.state==="withdrawn"&&topic.originTopicId==null?[{id:topic.id,meetingId:meeting.id,meetingTitle:meeting.title,state:"withdrawn",transferred:false,baseline:true}]:[];
 const rows=await db.select().from(meetingTopicActivity).where(eq(meetingTopicActivity.originTopicId,topic.id)).orderBy(asc(meetingTopicActivity.occurredAt),asc(meetingTopicActivity.id));const result:TopicHistoryEntry[]=[];
 const visible=new Map(await Promise.all([...new Set(rows.flatMap(row=>row.topicId??[]))].map(async topicId=>[topicId,await requireTopic(user,topicId).catch(()=>null)] as const)));
 for(const row of rows){
  if(row.topicId==null)continue;
  const current=visible.get(row.topicId);
  if(current?.meeting)result.push({id:row.topicId,eventId:row.id,meetingId:current.meeting.id,meetingTitle:current.meeting.title,state:row.state,transferred:false,occurredAt:row.occurredAt.toISOString(),baseline:row.baseline});
 }
 return result;
}
