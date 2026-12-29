// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
"use server";
import { reportErrorMessage } from "@/lib/reports/errors";
import {requireAdmin} from "@/lib/auth";
import {revalidatePath} from "next/cache";
import {setApplicationModule,type ApplicationModule} from "@/lib/application-form-modules";
export async function changeApplicationModuleAction(module:ApplicationModule,enabled:boolean,revision:number,confirmation:string){
 const user=await requireAdmin();
 try{await setApplicationModule(user,module,enabled,revision,confirmation);}
 catch(error){return {error:reportErrorMessage(error, "Modul konnte nicht geändert werden.", "admin/standorte")};}
 for(const path of ["/","/admin/standorte","/admin/finanzantraege-formular"])revalidatePath(path);
 return {success:true};
}
