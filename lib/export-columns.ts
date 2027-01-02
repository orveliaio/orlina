// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
// Bewusst ohne zod: Dieses Modul landet auch im Browser. Die Prüfschemas stehen in lib/export-selection.ts.
import { formatAmount } from "@/lib/money";
import type { Cell, Column, Table } from "@/lib/export";
import type { ExportSelection } from "@/lib/export-selection";

export type ExportColumn = { id:string; label:string; type:"text"|"number"|"date" };
export const emptyExportSelection=():ExportSelection=>({search:"",filters:[],sort:[]});
export const exportColumns=(table:Table):ExportColumn[]=>table.columns.map((column,index)=>({id:column.key??`c${index}`,label:column.header,type:column.money?"number":column.date?"date":"text"}));

const dateLabel = new Intl.DateTimeFormat("de-DE", {
  day: "2-digit", month: "2-digit", year: "numeric", timeZone: "Europe/Berlin",
});
const timeLabel = new Intl.DateTimeFormat("de-DE", {
  dateStyle: "medium", timeStyle: "short", timeZone: "Europe/Berlin",
});

/** Display value of a cell (money, dates, IBAN groups), shared by PDF rendering and search. */
export function cellLabel(value: Cell | undefined, column: Column): string {
  if (value == null) return "";
  if (column.money && typeof value === "number") return formatAmount(value);
  if (value && column.date) {
    const date = new Date(String(value));
    if (Number.isFinite(date.getTime())) return (column.date === "datetime" ? timeLabel : dateLabel).format(date);
  }
  const text = String(value);
  if ((column.key === "iban" || column.header === "IBAN") && /^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(text.replace(/\s/g,""))) return text.replace(/\s/g,"").match(/.{1,4}/g)!.join(" ");
  return text;
}
