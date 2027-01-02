// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
import { z } from "zod";
import { sanitizeSingleLine, sanitizeMultiLine } from "@/lib/text";
import { berlinDateTime } from "@/lib/dates";
export { berlinInputDate } from "@/lib/dates";

const line = (max: number) => z.preprocess(sanitizeSingleLine, z.string().max(max));
const text = z.preprocess(sanitizeMultiLine, z.string().max(10000));
export const meetingInput = z.object({ title: line(200).pipe(z.string().min(1)), areaId: z.coerce.number().int().positive(), location: line(500), chair: line(200), state: z.enum(["planning", "invited", "held", "closed"]), startsAt: z.string(), submissionDeadline: z.string() });
export const agendaSettingsInput = z.object({ publicNumbering: z.enum(["arabic", "roman"]), nonPublicNumbering: z.enum(["arabic", "roman"]), firstSection: z.enum(["public", "non_public"]) });
export const topicInput = z.object({ section: z.enum(["opening", "public", "non_public"]).default("public"), parentId: z.preprocess(value => value == null || value === "" ? null : value, z.coerce.number().int().positive().max(2147483647).nullable()).default(null), title: line(200).pipe(z.string().min(1)), description: text, motion: text, presenter: line(200), kind: z.enum(["information", "discussion", "decision"]), durationMinutes: z.coerce.number().int().min(1).max(480), confidential: z.boolean(), state: z.enum(["proposed", "scheduled", "treated", "deferred", "withdrawn"]), outcome: text });
/** Wall-clock Berlin time, independent of the Node host's timezone; rejects DST gaps. */
export function parseBerlinDate(raw: string): Date | null {
  if (!raw) return null;
  if (!/^20\d{2}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(raw)) throw new Error("Ungültiger Termin.");
  const date = berlinDateTime(raw);
  if (!date) throw new Error("Dieser Zeitpunkt existiert in Europe/Berlin nicht.");
  return date;
}
export * from "./labels";
