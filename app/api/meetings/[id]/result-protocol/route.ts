// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
import { parseApiId } from "@/lib/api";
import { contentDisposition } from "@/lib/attachments";
import { getCurrentUser } from "@/lib/auth";
import { requireMeeting } from "@/lib/meetings/access";
import { currentResultProtocol, protocolBytes } from "@/lib/meetings/result-protocol";
export const dynamic="force-dynamic";
const headers={"Cache-Control":"private, no-store","Vary":"Cookie","Referrer-Policy":"no-referrer","X-Content-Type-Options":"nosniff"};
export async function GET(_request:Request,{params}:{params:Promise<{id:string}>}){const user=await getCurrentUser();if(!user)return new Response("Unauthorized",{status:401,headers});const id=parseApiId((await params).id);if(!id)return new Response("Nicht verfügbar.",{status:404,headers});try{const meeting=await requireMeeting(user,id);const protocol=await currentResultProtocol(meeting.id);if(!protocol)return new Response("Kein Ergebnisprotokoll vorhanden.",{status:404,headers});return new Response(new Uint8Array(await protocolBytes(protocol)),{headers:{...headers,"Content-Type":"application/pdf","Content-Disposition":contentDisposition(protocol.filename,"inline")}});}catch{return new Response("Nicht verfügbar.",{status:404,headers});}}
