// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
import { isStorableText, sanitizeSingleLine } from "@/lib/text";
import { z } from "zod";
import { MAX_AMOUNT_CENTS } from "@/lib/money";
import type { CashbookPayment } from "@/lib/cashbook-types";
import { validDate, validIban, validPurpose } from "./checks";
const text = (max: number, required = true) => z.preprocess(sanitizeSingleLine, required ? z.string().min(1).max(max) : z.string().max(max));
export const signaturePlaceDateSchema = z.object({ place: text(100), date: z.string().refine(validDate) }).strict();
export const paymentSchema = z.object({ cardId: z.number().int().positive().nullable(), business: z.boolean(), number: z.string().max(200), receiptIds: z.array(z.number().int().positive()).max(100).refine(ids=>new Set(ids).size===ids.length), amount: z.number().int().min(0).max(MAX_AMOUNT_CENTS), budgetTitle: text(200), holder: text(200), iban: z.string().transform(s => s.replace(/\s/g, "").toUpperCase()).refine(validIban, "Bitte eine gültige IBAN eingeben."), bank: text(200), purpose: text(1000, false), place: text(200, false).default(""), date: z.string().refine(value => value === "" || validDate(value), "Bitte ein gültiges Datum auswählen.").default("") }).strict();
export function validatePayment(value: unknown): CashbookPayment {
    const result = paymentSchema.safeParse(value);
    if (!result.success) {
        const names: Record<string, string> = { budgetTitle: "Haushaltstitel", holder: "Kontoinhaber", bank: "Bank", place: "Ort", purpose: "Verwendungszweck" };
        const messages = result.error.issues.map(issue => { const key = String(issue.path[0] ?? ""); if (key === "iban")
            return "Bitte eine gültige IBAN eingeben."; if (key === "date")
            return "Bitte ein gültiges Datum auswählen."; if (key === "amount")
            return "Bitte einen gültigen Betrag zwischen 0,00 € und 20.000.000,00 € eingeben."; return names[key] ? `Bitte ${names[key]} vollständig ausfüllen und die zulässige Textlänge beachten.` : "Bitte einen gültigen Antrag und passende Quittungen auswählen."; });
        throw new Error([...new Set(messages)].join(" "));
    }
    return result.data;
}
const incomeSchema = (minimum: number) => z.object({ amount: z.number().int().min(minimum).max(MAX_AMOUNT_CENTS), budgetTitle: text(200), holder: text(200), purpose: text(1000, false).default("") }).strict();
/** Einnahme: Betrag, Einnahmetitel, „Erhalten von“ und optionaler Verwendungszweck. Übrige Zahlungsfelder bleiben leer.
 * 0,00 € ist nur als Korrektur zulässig, um eine irrtümlich gebuchte Einnahme aufzuheben. */
export function validateIncome(value: unknown, correction = false): CashbookPayment {
    const source = value && typeof value === "object" ? value as Record<string, unknown> : {};
    const result = incomeSchema(correction ? 0 : 1).safeParse({ amount: source.amount, budgetTitle: source.budgetTitle, holder: source.holder, purpose: source.purpose ?? "" });
    if (!result.success) {
        const names: Record<string, string> = { budgetTitle: "Einnahmetitel", holder: "Erhalten von", purpose: "Verwendungszweck" };
        const messages = result.error.issues.map(issue => { const key = String(issue.path[0] ?? ""); return key === "amount" ? `Bitte einen gültigen Betrag zwischen ${correction ? "0,00" : "0,01"} € und 20.000.000,00 € eingeben.` : `Bitte ${names[key] ?? "alle Angaben"} vollständig ausfüllen und die zulässige Textlänge beachten.`; });
        throw new Error([...new Set(messages)].join(" "));
    }
    return { cardId: null, business: false, number: "", receiptIds: [], iban: "", bank: "", place: "", date: "", ...result.data };
}
/** Freie Angaben der Einstellungen landen in einer JSON-Spalte: NUL und halbe Surrogatpaare ließen das Speichern scheitern. */
const stored = (max: number) => z.string().max(max).refine(isStorableText);
export const cashbookConfigSchema = z.object({ bookingNumbering:z.object({prefix:z.string().trim().min(1).max(30).refine(value=>!/[\x00-\x1f\x7f]/.test(value)).refine(isStorableText),digits:z.number().int().min(1).max(12),year:z.string().regex(/^(?:[1-9]\d{3})?$/).optional(),code:z.string().trim().max(30).refine(value=>!/[\x00-\x1f\x7f/\\]/.test(value)).refine(isStorableText).optional()}).strict().default({prefix:"B",digits:4}), speakerId: z.number().int().positive().nullable(), financeId: z.number().int().positive().nullable(), officeId: z.number().int().positive().nullable(), numbering: z.object({ prefix: stored(40), year: stored(40), code: stored(40), separator: stored(5), padding: z.number().int().min(0).max(12) }).strict(), sourceBoardIds: z.array(z.number().int().positive()).max(100), templatePath: z.null().optional().default(null), mapping: z.record(z.string().refine(key => ["amount", "holder", "iban", "bank", "purpose", "budgetTitle", "number", "speakerPlaceDate", "financePlaceDate"].includes(key)), stored(500)).optional().default({}), purposeTemplate: stored(4000).refine(validPurpose) }).strict();
export * from "./checks";
