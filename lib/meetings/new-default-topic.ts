// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
// Bewusst ohne zod: Dieses Modul landet auch im Browser. Die Prüfschemas stehen in presets.ts.
import type {DefaultTopic} from "./presets";
export const newDefaultTopic=(title="Neuer TOP"):DefaultTopic=>({title,description:"",motion:"",presenter:"",kind:"discussion",durationMinutes:5,confidential:false,section:"opening",children:[]});
