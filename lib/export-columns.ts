// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
// Bewusst ohne zod: Dieses Modul landet auch im Browser. Die Prüfschemas stehen in lib/export-selection.ts.
import type { Table } from "@/lib/export";
import type { ExportSelection } from "@/lib/export-selection";

export type ExportColumn = { id:string; label:string; type:"text"|"number"|"date" };
export const emptyExportSelection=():ExportSelection=>({search:"",filters:[],sort:[]});
export const exportColumns=(table:Table):ExportColumn[]=>table.columns.map((column,index)=>({id:column.key??`c${index}`,label:column.header,type:column.money?"number":column.date?"date":"text"}));
