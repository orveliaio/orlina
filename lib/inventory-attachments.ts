// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

import { activeRows } from "@/lib/trash-visibility";
import { and as trashAnd } from "drizzle-orm";
import { join } from "node:path";
import { and, desc, eq, isNull, ne, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import {
  inventoryAttachments,
  inventoryLoans,
  type InventoryAttachment,
} from "@/lib/db/schema";
import { parseDbId } from "@/lib/ids";
import { isLoanContractOpen } from "@/lib/inventory-loans";
import { deleteStoredFile, saveNamedFile } from "@/lib/attachments";
import { inventoryFileFields, logFileEvent, prehashStoredFile, PUBLIC_ACTOR, userActor } from "@/lib/file-audit";
import {
  INVENTORY_ATTACHMENT_KINDS,
  INVENTORY_ATTACHMENT_LABELS,
  type InventoryAttachmentKind,
  type ListedAttachment,
} from "@/lib/inventory-attachment-kinds";

// Für bestehende Server-Importe aus diesem Modul weiterreichen.
export {
  INVENTORY_ATTACHMENT_KINDS,
  INVENTORY_ATTACHMENT_LABELS,
  type InventoryAttachmentKind,
};

const listed = {
  id: inventoryAttachments.id,
  kind: inventoryAttachments.kind,
  filename: inventoryAttachments.filename,
  mime: inventoryAttachments.mime,
  uploadedAt: inventoryAttachments.uploadedAt,
  fromBorrower: sql<boolean>`${inventoryAttachments.uploadedBy} is null`,
};

/** Alle Dateien eines Gegenstands, nach Art gruppiert (neueste zuerst). */
export async function listInventoryAttachments(
  itemId: number,
): Promise<Record<InventoryAttachmentKind, ListedAttachment[]>> {
  const rows = await db
    .select(listed)
    .from(inventoryAttachments)
    .where(trashAnd(activeRows.inventoryAttachments, eq(inventoryAttachments.itemId, itemId)))
    .orderBy(desc(inventoryAttachments.uploadedAt));
  const grouped: Record<InventoryAttachmentKind, ListedAttachment[]> = {
    receipt: [],
    loan_request: [],
    loan_contract: [],
    student_card: [],
    other: [],
  };
  for (const r of rows) {
    const k = r.kind as InventoryAttachmentKind;
    if (grouped[k]) grouped[k].push(r);
  }
  return grouped;
}

/**
 * Unterlagen gelöschter Leihvorgänge: Verträge und Anträge bleiben beim Löschen eines Vorgangs als Historie am
 * Gegenstand (`loan_id` wird NULL). Ohne eigene Liste wären sie nirgends zu sehen und nicht mehr löschbar.
 */
export async function listDetachedLoanAttachments(itemId: number): Promise<ListedAttachment[]> {
  if (parseDbId(itemId) == null) return [];
  return db
    .select(listed)
    .from(inventoryAttachments)
    .where(trashAnd(activeRows.inventoryAttachments, and(eq(inventoryAttachments.itemId, itemId), isNull(inventoryAttachments.loanId), ne(inventoryAttachments.kind, "receipt"))))
    .orderBy(desc(inventoryAttachments.uploadedAt));
}

/** Dateien, die an einen konkreten Entleihvorgang/Anfrage gebunden sind. */
export async function listLoanAttachments(
  loanId: number,
): Promise<ListedAttachment[]> {
  if (parseDbId(loanId) == null) return [];
  return db
    .select(listed)
    .from(inventoryAttachments)
    .where(trashAnd(activeRows.inventoryAttachments, eq(inventoryAttachments.loanId, loanId)))
    .orderBy(desc(inventoryAttachments.uploadedAt));
}

export async function getInventoryAttachmentById(
  id: number,
): Promise<InventoryAttachment | undefined> {
  if (parseDbId(id) == null) return undefined;
  const [row] = await db
    .select()
    .from(inventoryAttachments)
    .where(trashAnd(activeRows.inventoryAttachments, eq(inventoryAttachments.id, id)))
    .limit(1);
  return row;
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Datei speichern + Anhang-Zeile anlegen. Gibt die Anhang-ID zurück.
 * Ohne `uploadedBy` stammt die Datei aus dem öffentlichen Status-Link
 * (Protokoll: „Antragsteller (öffentlich)"). Anhang und Dateiprotokoll werden
 * gemeinsam gespeichert. `check` läuft davor in derselben Transaktion; wirft es,
 * wird auch die Datei wieder entfernt.
 */
export async function addInventoryAttachment(
  itemId: number,
  kind: InventoryAttachmentKind,
  file: File,
  uploadedBy: number | null,
  loanId: number | null = null,
  details: Record<string, unknown> = {},
  check?: (tx: Tx) => Promise<number | void>,
): Promise<number> {
  const saved = await saveNamedFile(join("inventory", String(itemId)), file);
  try {
    return await db.transaction(async (tx) => {
      const resolvedItemId = (await check?.(tx)) ?? itemId;
      const [row] = await tx
        .insert(inventoryAttachments)
        .values({
          itemId: resolvedItemId,
          loanId,
          kind,
          filename: saved.filename,
          path: saved.relPath,
          mime: saved.mime,
          size: saved.size,
          uploadedBy,
        })
        .returning();
      await logFileEvent(tx, { ...inventoryFileFields(row), action: "upload", actor: uploadedBy == null ? PUBLIC_ACTOR : userActor(uploadedBy), sha256: saved.sha256,
        details: { source: uploadedBy == null ? "public" : "web", ...details } });
      return row.id;
    });
  } catch (e) {
    // DB-Insert gescheitert → frisch geschriebene Datei wieder entfernen.
    await deleteStoredFile(saved.relPath);
    throw e;
  }
}

/** Verständliche Ablehnung eines öffentlichen Vertragsuploads. */
export class LoanContractError extends Error {}

const MAX_SIGNED_UPLOADS = 5;

/**
 * Unterschriebenen Leihvertrag aus dem öffentlichen Status-Link anhängen. Stand
 * und Anzahl werden unter der Zeilensperre des Vorgangs geprüft: Die Dateien sind
 * für den Entleiher unlöschbar, parallele Uploads dürfen die Grenze nicht umgehen.
 */
export async function addSignedLoanContract(loanId: number, itemId: number, file: File): Promise<number> {
  return addInventoryAttachment(itemId, "loan_contract", file, null, loanId, { publicContract: "Unterschriebener Leihvertrag über den Status-Link" }, async (tx) => {
    const [loan] = await tx.select({ itemId: inventoryLoans.itemId, status: inventoryLoans.status, cardId: inventoryLoans.cardId }).from(inventoryLoans)
      .where(trashAnd(activeRows.inventoryLoans, eq(inventoryLoans.id, loanId))).for("update");
    if (!loan || !(await isLoanContractOpen(loan, tx))) throw new LoanContractError("Für diesen Vorgang sind derzeit keine Uploads möglich.");
    const [signed] = await tx.select({ count: sql<number>`count(*)::int` }).from(inventoryAttachments)
      .where(and(eq(inventoryAttachments.loanId, loanId), eq(inventoryAttachments.kind, "loan_contract"), isNull(inventoryAttachments.uploadedBy)));
    if (signed.count >= MAX_SIGNED_UPLOADS) throw new LoanContractError("Maximale Anzahl erreicht.");
    return loan.itemId;
  });
}

/**
 * Sofortiges Löschen (kein Papierkorb) — mit unveränderlichem Protokolleintrag.
 * „changed": Die Datei wurde zwischenzeitlich ersetzt (z. B. PDF-Bearbeitung);
 * es wird nichts gelöscht.
 */
export async function deleteInventoryAttachment(id: number, actorUserId: number): Promise<"deleted" | "missing" | "changed"> {
  const [row] = await db
    .select()
    .from(inventoryAttachments)
    .where(trashAnd(activeRows.inventoryAttachments, eq(inventoryAttachments.id, id)))
    .limit(1);
  if (!row) return "missing";
  // Prüfsumme vor dem Löschen und außerhalb der Transaktion ermitteln. Gelöscht
  // wird nur, wenn der Speicherpfad noch derselbe ist (sonst passten Prüfsumme
  // und entfernte Datei nicht zusammen).
  const sha256 = await prehashStoredFile("inventory_attachments", row.id, row.path);
  const result = await db.transaction(async (tx) => {
    const [gone] = await tx.delete(inventoryAttachments).where(and(eq(inventoryAttachments.id, id), eq(inventoryAttachments.path, row.path))).returning();
    if (!gone) {
      const [still] = await tx.select({ id: inventoryAttachments.id }).from(inventoryAttachments).where(eq(inventoryAttachments.id, id));
      return still ? "changed" as const : "missing" as const;
    }
    await logFileEvent(tx, { ...inventoryFileFields(gone), action: "delete", actor: userActor(actorUserId), sha256, details: { source: "web", finallyDeleted: true } });
    return "deleted" as const;
  });
  if (result === "deleted") await deleteStoredFile(row.path);
  return result;
}

/** Anhänge eines Gegenstands einer bestimmten Art (für die öffentliche/interne Anzeige). */
export async function countInventoryAttachments(
  itemId: number,
  kind: InventoryAttachmentKind,
): Promise<number> {
  const rows = await db
    .select({ id: inventoryAttachments.id })
    .from(inventoryAttachments)
    .where(
      trashAnd(activeRows.inventoryAttachments, and(
        eq(inventoryAttachments.itemId, itemId),
        eq(inventoryAttachments.kind, kind),
      )),
    );
  return rows.length;
}
