// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
import {Client} from "pg";
import {EventEmitter} from "node:events";
import {env} from "@/lib/env";
import {parseLiveChange,type LiveChange} from "@/lib/live-topics";
const globalState=globalThis as unknown as {__appChangeEmitter?:EventEmitter;__appChangeStarted?:boolean;__appChangeTimer?:ReturnType<typeof setTimeout>;__appChangeTopics?:Set<LiveChange>};
const emitter=globalState.__appChangeEmitter??=new EventEmitter();emitter.setMaxListeners(0);
const topics=globalState.__appChangeTopics??=new Set();
function changed(changes:LiveChange[]){for(const change of changes)topics.add(change);if(globalState.__appChangeTimer)return;globalState.__appChangeTimer=setTimeout(()=>{globalState.__appChangeTimer=undefined;const sent=topics.has("all")?["all"]:[...topics];topics.clear();emitter.emit("change",sent);},750);globalState.__appChangeTimer.unref();}
function start(){
 if(globalState.__appChangeStarted)return;globalState.__appChangeStarted=true;
 function connect(){const client=new Client({connectionString:env.DATABASE_URL});let down=false;
  function reconnect(){if(down)return;down=true;client.removeAllListeners();client.on("error",()=>{});void client.end().catch(()=>{});setTimeout(connect,2000).unref();}
  client.on("notification",message=>{if(message.channel==="app_change")changed(parseLiveChange(message.payload));});client.on("error",reconnect);client.on("end",reconnect);
  void client.connect().then(()=>client.query("LISTEN app_change")).then(()=>changed(["all"])).catch(reconnect);
 }
 connect();
}
/** Only coarse area names (lib/live-topics.ts); no table names, IDs, counts, tokens or business data enter the browser stream. */
export function subscribeAppChanges(callback:(changes:LiveChange[])=>void):()=>void{start();emitter.on("change",callback);return()=>{emitter.off("change",callback);};}
