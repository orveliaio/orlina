// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
// Bewusst ohne zod: Dieses Modul landet auch im Browser. Die Prüfschemas stehen in validation.ts.
import { formatCents } from "@/lib/money";
import { purposeFields, type CashbookPayment } from "@/lib/cashbook-types";
export function validDate(value: string) { const d = new Date(value + "T12:00:00Z"); return /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value; }
export function validIban(value: string) { const s = value.replace(/\s/g, "").toUpperCase(); if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(s))
    return false; const digits = (s.slice(4) + s.slice(0, 4)).replace(/[A-Z]/g, c => String(c.charCodeAt(0) - 55)); let r = 0; for (const d of digits)
    r = (r * 10 + Number(d)) % 97; return r === 1; }
export function renderPurpose(template: string, data: CashbookPayment, receipts: string[]) { return template.replace(/\{\{\s*(\w+)\s*\}\}/g, (_, key: string) => key === "receipts" ? receipts.map(name => name.replace(/\.[^.]+$/, "")).join(", ") : key === "amount" ? formatCents(data.amount) : Object.hasOwn(data, key) ? String(data[key as keyof CashbookPayment] ?? "") : "").replace(/\s+/g, " ").trim()
    // Trennzeichen „/“ ohne Inhalt auf einer Seite (z. B. leerer Verwendungszweck) entfallen.
    .replace(/(?:\s*\/\s*){2,}/g, " / ").replace(/^\/\s*|\s*\/$/g, "").trim(); }
export function validPurpose(template: string) { return template.length <= 4000 && [...template.matchAll(/\{\{([^]*?)\}\}/g)].every(m => purposeFields.includes(m[1].trim() as typeof purposeFields[number])) && !/[{}]{2}/.test(template.replace(/\{\{[^]*?\}\}/g, "")); }
