// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

"use server";

import { reportErrorMessage } from "@/lib/reports/errors";
import { moveToTrash } from "@/lib/trash";
import { activeRows } from "@/lib/trash-visibility";
import { and as trashAnd } from "drizzle-orm";

import { acceptsApplications, CLOSED_BOARD_MESSAGE, lockLocationBoard, missingBoardFields, missingBoardFieldsMessage, NO_APPLICATION_UPLOADS_MESSAGE } from "@/lib/location-board-fields";
import { boardRoleIssues } from "@/lib/application-board-roles";
import { revalidatePath } from "next/cache";
import { and, eq, max } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/lib/db";
import { boards, boardStatuses, locations, type Board } from "@/lib/db/schema";
import { requireAdmin } from "@/lib/auth";
import { isForeignKeyViolation, isUniqueViolation } from "@/lib/db-errors";
import { APPLICATION_REQUIRED_CARD_FIELD_KEYS } from "@/lib/constants";
import { parseDbId } from "@/lib/ids";
import { sanitizeSingleLine } from "@/lib/text";

export type State = { error?: string; success?: string };

// sanitizeSingleLine statt roher String: trimmt (vorher unterlief „Zentrale "
// die Eindeutigkeitsprüfung), entfernt NUL (pg-Fehler → 500) und lässt
// Nur-Zero-Width-Namen als leer durchfallen — wie bei den Feedback-Bereichen.
const nameSchema = z.object({
  name: z
    .preprocess(sanitizeSingleLine, z.string())
    .pipe(z.string().min(1, "Name erforderlich.").max(80, "Der Name darf höchstens 80 Zeichen haben.")),
});

async function createModuleLocation(module:"locations"|"finance", formData:FormData):Promise<State> {
  await requireAdmin();
  const parsed = nameSchema.safeParse({ name: formData.get("name") });
  if (!parsed.success) {
    return { error: parsed.error.issues[0]?.message ?? "Ungültig." };
  }
  const exists = await db
    .select({ id: locations.id })
    .from(locations)
    .where(trashAnd(activeRows.locations, and(eq(locations.name, parsed.data.name),eq(locations.module,module))))
    .limit(1);
  if (exists.length) return { error: "Standort-Name bereits vergeben." };

  const [row] = await db.select({ m: max(locations.position) }).from(locations).where(activeRows.locations);
  try {
    await db.insert(locations).values({
      name: parsed.data.name,
      module,
      enabled: false,
      position: (row?.m ?? -1) + 1,
    });
  } catch (e) {
    // Zwei Admins legen gleichzeitig denselben Namen an: Die Prüfung oben sieht
    // den anderen Datensatz noch nicht, der UNIQUE-Index schlägt zu. Vorher war
    // das ein 500er statt einer verständlichen Meldung.
    if (isUniqueViolation(e)) {
      return { error: "Standort-Name bereits vergeben." };
    }
    throw e;
  }
  revalidatePath("/admin/standorte");
  revalidatePath("/admin/finanzantraege-formular");
  revalidatePath("/");
  return { success: `Standort „${parsed.data.name}" angelegt.` };
}

export async function createLocationAction(_previous:State,form:FormData):Promise<State>{return createModuleLocation("locations",form);}
export async function createFinanceLocationAction(_previous:State,form:FormData):Promise<State>{return createModuleLocation("finance",form);}

export async function renameLocationAction(
  locationId: number,
  _prev: State,
  formData: FormData,
): Promise<State> {
  await requireAdmin();
  if (parseDbId(locationId) == null) return { error: "Standort nicht gefunden." };
  const parsed = nameSchema.safeParse({ name: formData.get("name") });
  if (!parsed.success) {
    return { error: parsed.error.issues[0]?.message ?? "Ungültig." };
  }
  const [currentLocation]=await db.select().from(locations).where(trashAnd(activeRows.locations, eq(locations.id,locationId)));
  if(!currentLocation)return {error:"Standort nicht gefunden."};
  const clash = await db
    .select({ id: locations.id })
    .from(locations)
    .where(trashAnd(activeRows.locations, and(eq(locations.name, parsed.data.name),eq(locations.module,currentLocation.module))))
    .limit(1);
  if (clash[0] && clash[0].id !== locationId) {
    return { error: "Standort-Name bereits vergeben." };
  }
  try {
    const updated = await db
      .update(locations)
      .set({ name: parsed.data.name })
      .where(trashAnd(activeRows.locations, eq(locations.id, locationId)))
      .returning({ id: locations.id });
    if (!updated.length) return { error: "Standort nicht gefunden." };
  } catch (e) {
    if (isUniqueViolation(e)) {
      return { error: "Standort-Name bereits vergeben." };
    }
    throw e;
  }
  revalidatePath("/admin/standorte");
  revalidatePath("/admin/finanzantraege-formular");
  revalidatePath("/");
  return { success: "Umbenannt." };
}

export async function deleteLocationAction(locationId: number, confirmation?: unknown): Promise<{ error?: string } | void> {
  const user=await requireAdmin();
  try { await moveToTrash(user, "location", locationId, confirmation); }
  catch(error) { return {error:reportErrorMessage(error, "Verschieben in den Papierkorb fehlgeschlagen.", "admin/standorte")}; }
  revalidatePath("/admin/standorte"); revalidatePath("/intern", "layout"); revalidatePath("/");
}

/** Warum ein Board (noch) keine Anträge annehmen kann; dieselben Bedingungen wie im öffentlichen Formular. */
async function routingProblem(module: string, board: Board, tx: Parameters<Parameters<typeof db.transaction>[0]>[0]): Promise<string | null> {
  if (board.closedAt) return CLOSED_BOARD_MESSAGE;
  if (!acceptsApplications(board)) return NO_APPLICATION_UPLOADS_MESSAGE;
  const missing = await missingBoardFields(board.id, APPLICATION_REQUIRED_CARD_FIELD_KEYS, tx);
  if (missing.length) return missingBoardFieldsMessage(missing);
  const roles = module === "finance" ? await boardRoleIssues(board, tx) : [];
  return roles.length ? `Bitte zuerst die Pflichtspalten in den Boardeinstellungen festlegen: ${roles.join(" ")}` : null;
}

export async function setLocationTargetAction(
  locationId: number,
  _prev: State,
  formData: FormData,
): Promise<State> {
  await requireAdmin();
  if (parseDbId(locationId) == null) return { error: "Standort nicht gefunden." };
  // „Kein Ziel gewählt" (leer) und „ungültiger Wert" (NaN/Nachkommastellen)
  // strikt trennen: `Number("abc")` ist NaN und damit falsy — ein kaputter
  // Wert hätte sonst STILL das Routing entfernt und den Standort deaktiviert.
  const boardStr = String(formData.get("boardId") ?? "").trim();
  const statusStr = String(formData.get("statusId") ?? "").trim();

  if (!boardStr) {
    const updated = await db
      .update(locations)
      .set({ targetBoardId: null, targetStatusId: null, enabled: false })
      .where(trashAnd(activeRows.locations, eq(locations.id, locationId)))
      .returning({ id: locations.id });
    if (!updated.length) return { error: "Standort nicht gefunden." };
    revalidatePath("/admin/standorte");
    revalidatePath("/admin/finanzantraege-formular");
    revalidatePath("/");
    return { success: "Ziel entfernt (Standort deaktiviert)." };
  }
  const boardId = parseDbId(boardStr);
  if (boardId == null) {
    return { error: "Ungültiges Ziel-Board." };
  }
  if (!statusStr) {
    return { error: "Bitte auch eine Ziel-Spalte wählen." };
  }
  const statusId = parseDbId(statusStr);
  if (statusId == null) {
    return { error: "Ungültige Ziel-Spalte." };
  }
  try {
    const result = await db.transaction(async (tx) => {
      await lockLocationBoard(tx, boardId);
      const [sourceLocation] = await tx.select().from(locations).where(trashAnd(activeRows.locations, eq(locations.id, locationId))).for("update");
      if (!sourceLocation) return { error: "Standort nicht gefunden." };
      // Leih-System-Boards scheiden als Ziel aus: Sie tragen ausschließlich die
      // Tracking-Karten der Leihvorgänge, und die öffentlichen Kartenrouten weisen
      // Karten von dort mit 404 ab (lib/public-status.ts).
      const [zielBoard] = await tx
        .select()
        .from(boards)
        .where(trashAnd(activeRows.boards, eq(boards.id, boardId)))
        .limit(1);
      if (!zielBoard) return { error: "Ungültiges Ziel-Board." };
      if (sourceLocation.module === "finance" && !zielBoard.isApplicationBoard) return { error: "Im Finanzanträge-Formular sind nur Antragsboards als Ziel erlaubt." };
      if (zielBoard.inventoryBoardId != null) {
        return {
          error:
            "Leihvorgang-Boards können kein Ziel sein — sie werden über das Inventar verwaltet. Bitte ein normales Board wählen.",
        };
      }
      const [status] = await tx
        .select({ id: boardStatuses.id })
        .from(boardStatuses)
        .where(trashAnd(activeRows.boardStatuses, and(eq(boardStatuses.id, statusId), eq(boardStatuses.boardId, boardId))))
        .limit(1);
      if (!status) {
        return { error: "Die Spalte gehört nicht zum gewählten Board." };
      }
      const problem = await routingProblem(sourceLocation.module, zielBoard, tx);
      if (problem) return { error: problem };
      const updated = await tx.update(locations)
        .set({ targetBoardId: boardId, targetStatusId: statusId })
        .where(trashAnd(activeRows.locations, eq(locations.id, locationId))).returning({ id: locations.id });
      if (!updated.length) return { error: "Standort nicht gefunden." };
    });
    if (result?.error) return result;
  } catch (e) {
    // Board/Spalte wurde zwischen Prüfung und UPDATE gelöscht (RESTRICT-FK).
    if (isForeignKeyViolation(e)) {
      return {
        error: "Board oder Spalte wurde zwischenzeitlich gelöscht. Bitte neu wählen.",
      };
    }
    throw e;
  }
  revalidatePath("/admin/standorte");
  revalidatePath("/admin/finanzantraege-formular");
  revalidatePath("/");
  return { success: "Ziel gespeichert." };
}

export async function toggleLocationEnabledAction(
  locationId: number,
): Promise<State> {
  await requireAdmin();
  if (parseDbId(locationId) == null) return { error: "Standort nicht gefunden." };
  const [loc] = await db
    .select()
    .from(locations)
    .where(trashAnd(activeRows.locations, eq(locations.id, locationId)))
    .limit(1);
  if (!loc) return { error: "Standort nicht gefunden." };
  if (!loc.enabled && (!loc.targetBoardId || !loc.targetStatusId)) {
    return { error: "Erst Ziel-Board und Spalte festlegen, dann aktivieren." };
  }
  // Bedingtes UPDATE statt „gelesenen Stand zurückschreiben": Zwischen dem
  // SELECT oben und dem UPDATE kann ein zweiter Admin das Ziel entfernt (und
  // damit deaktiviert) haben — der Standort wäre danach aktiviert OHNE
  // Routingziel. `enabled` wird deshalb zusätzlich als Compare-and-Swap
  // geprüft, und beim Aktivieren muss das Ziel in derselben Anweisung noch
  // gesetzt sein.
  const geaendert = await db.transaction(async (tx) => {
    if (!loc.enabled && loc.targetBoardId){
      await lockLocationBoard(tx, loc.targetBoardId);
      const [targetBoard]=await tx.select().from(boards).where(trashAnd(activeRows.boards, eq(boards.id,loc.targetBoardId)));
      if(!targetBoard)return {error:"Das Ziel-Board ist nicht mehr verfügbar."};
      if(loc.module==="finance"&&!targetBoard.isApplicationBoard)return {error:"Bitte ein Antragsboard als Ziel wählen."};
      const problem=await routingProblem(loc.module,targetBoard,tx);
      if(problem)return {error:problem};
    }
    const updated = await tx
      .update(locations)
      .set({ enabled: !loc.enabled })
      .where(
        trashAnd(activeRows.locations,
        loc.enabled
          ? and(eq(locations.id, locationId), eq(locations.enabled, true))
          : and(
              eq(locations.id, locationId),
              eq(locations.enabled, false),
              eq(locations.targetBoardId, loc.targetBoardId!),
              eq(locations.targetStatusId, loc.targetStatusId!),
            )),
      )
      .returning({ id: locations.id });
    return updated;
  });
  revalidatePath("/admin/standorte");
  revalidatePath("/admin/finanzantraege-formular");
  revalidatePath("/");
  if("error" in geaendert)return geaendert;
  if (!geaendert.length) {
    return {
      error:
        "Der Standort wurde zwischenzeitlich geändert. Bitte die Seite neu laden.",
    };
  }
  return { success: loc.enabled ? "Deaktiviert." : "Aktiviert." };
}
