// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { gather } from "@/lib/db/gather";
import { boardAccounts, boardArchive, boardCardFields, boardOfficeRoles, boardOfficeStatuses, boards, boardStatuses, boardTriggerAssignees, boardTriggerAssignments } from "@/lib/db/schema";
import type { TriggerKind } from "@/lib/constants";

/** Abschnitte der Board-Einstellungen, die ihren Inhalt stets vollständig speichern. */
export type BoardSettingsSection = "roles" | "fields" | "accounts" | "office" | "done" | "archive" | "archiveTrigger" | "receiptTrigger" | `trigger:${TriggerKind}`;
type Executor = Pick<typeof db, "select">;

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("base64url").slice(0, 22);
const sorted = <T extends number | string>(values: T[]) => values.map(String).sort();

/**
 * Kennung des gespeicherten Inhalts je Abschnitt. Ein Formular schickt die Kennung mit, mit der es
 * geladen wurde; passt sie nicht mehr, hat inzwischen jemand anderes denselben Abschnitt gespeichert.
 */
export async function boardSettingsRevisions(boardId: number, executor: Executor = db): Promise<(section: BoardSettingsSection) => string> {
  const [[board], statuses, fields, accounts, [office], officeStatuses, [archive], triggers, triggerUsers] = await gather(executor, [
    () => executor.select().from(boards).where(eq(boards.id, boardId)),
    () => executor.select().from(boardStatuses).where(eq(boardStatuses.boardId, boardId)),
    () => executor.select().from(boardCardFields).where(eq(boardCardFields.boardId, boardId)),
    () => executor.select().from(boardAccounts).where(eq(boardAccounts.boardId, boardId)),
    () => executor.select().from(boardOfficeRoles).where(eq(boardOfficeRoles.boardId, boardId)),
    () => executor.select().from(boardOfficeStatuses).where(eq(boardOfficeStatuses.boardId, boardId)),
    () => executor.select().from(boardArchive).where(eq(boardArchive.boardId, boardId)),
    () => executor.select().from(boardTriggerAssignments).where(eq(boardTriggerAssignments.boardId, boardId)),
    () => executor.select().from(boardTriggerAssignees).where(eq(boardTriggerAssignees.boardId, boardId)),
  ]);
  const columns = (flag: "isLockColumn" | "allowsAmendment" | "isReceiptTrigger" | "isArchiveTrigger") => sorted(statuses.filter((status) => status[flag]).map((status) => status.id));
  return (section) => {
    if (section.startsWith("trigger:")) {
      const kind = section.slice("trigger:".length);
      return digest([triggers.find((row) => row.trigger === kind)?.clearAssignees ?? false, sorted(triggerUsers.filter((row) => row.trigger === kind).map((row) => row.userId))]);
    }
    switch (section) {
      case "roles": return digest([columns("isLockColumn"), columns("allowsAmendment"), columns("isReceiptTrigger"), board?.completedStatusId, board?.expiredStatusId, board?.rejectedStatusId, board?.withdrawnStatusId, board?.resubmitStatusId, board?.receiptToStatusId]);
      case "fields": return digest(sorted(fields.map((field) => `${field.fieldKey}:${field.visible}:${field.position}`)));
      case "accounts": return digest([sorted(accounts.map((row) => row.accountId)), board?.defaultAccountId]);
      case "office": return digest([office?.enabled ?? false, office?.userId ?? null, sorted(officeStatuses.map((row) => `${row.direction}:${row.statusId}`))]);
      case "done": return digest([board?.doneStatusId, board?.doneSweepTime]);
      case "archive": return digest([archive?.enabled ?? false, archive?.ncUrl, archive?.ncUsername, archive?.targetFolder, archive?.folderFields, archive?.folderSeparator]);
      case "archiveTrigger": return digest(columns("isArchiveTrigger"));
      default: return digest(columns("isReceiptTrigger"));
    }
  };
}

export const SETTINGS_CONFLICT = "Diese Einstellungen hat inzwischen jemand anderes geändert. Der neue Stand ist jetzt übernommen, deine eigenen Änderungen stehen noch im Formular. Bitte prüfen und erneut speichern.";

/** Ohne mitgeschickte Kennung (ältere offene Seiten) wird wie bisher gespeichert. */
export async function settingsConflict(boardId: number, section: BoardSettingsSection, data: FormData, executor: Executor = db): Promise<{ error: string } | null> {
  const sent = data.get("revision");
  return sent == null || sent === (await boardSettingsRevisions(boardId, executor))(section) ? null : { error: SETTINGS_CONFLICT };
}
