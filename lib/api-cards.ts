// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

import { bookedFinalStatusError } from "@/lib/card-final-status";
import { moveToTrash } from "@/lib/trash";
import { activeRows } from "@/lib/trash-visibility";
import { and as trashAnd } from "drizzle-orm";
import { effectiveDoneStatusId } from "@/lib/board-trigger-policy";
import { and, asc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/lib/db";
import {
  accounts,
  boardStatuses,
  cardActivity,
  cards,
  priorities,
  type Board,
  type Card,
  type User,
} from "@/lib/db/schema";
import {
  canAccessBoard,
  canEditBoard,
  canMoveBoardCard,
  getBoardById,
  getBoardMemberUsers,
} from "@/lib/authz";
import {
  assigneeActivityDetail,
  deadlineActivityDetail,
} from "@/lib/activity";
import { setCardAssignees } from "@/lib/assignees";
import { archiveAfterCommit } from "@/lib/archive";
import { CardMoveError, columnCards, lockColumnOrder, lockOpenBoard, writeColumnOrder } from "@/lib/card-move";
import { applyStatusTriggerAssignments } from "@/lib/trigger-assignments";
import { LoanCapacityError, loanActivationError, syncLoanFromCard } from "@/lib/inventory-loans";
import { assignCardNumberTx } from "@/lib/numbering";
import { MAX_AMOUNT_CENTS } from "@/lib/money";
import { sanitizeMultiLine, sanitizeSingleLine } from "@/lib/text";
import { API_FIELD_TO_KEY, getVisibleFieldKeys } from "@/lib/board-fields";
import { generateToken, isTokenConflict } from "@/lib/token";
import { doneSinceForStatus } from "@/lib/done-archive";
import { BUDGET_FIELDS, budgetPositionsInputSchema } from "@/lib/card-budget";
import { limitArrayLength } from "@/lib/zod-limits";
import { BudgetValidationError, guardBudgetCardUpdate, writeBudgetPositions } from "@/lib/card-budget-db";
import { cardPlanYear, closedAccountYear } from "@/lib/finance-accounts";
import { CardFrozenError } from "@/lib/card-freeze";
import { isPortalCard, lockedSubmissionKeys, PORTAL_SUBMISSION_API_KEYS, PORTAL_SUBMISSION_LOCKED_MESSAGE } from "@/lib/application-portal/locked-fields";

const dateRe = /^\d{4}-\d{2}-\d{2}$/;
/** Echtes Kalenderdatum (nicht nur Format) — weist z. B. 2026-99-99 ab. */
function isValidApiDate(s: string): boolean {
  if (!dateRe.test(s)) return false;
  const d = new Date(s + "T00:00:00Z");
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}
const date = z
  .string()
  .refine(isValidApiDate, "Datum muss ein gültiges Datum (YYYY-MM-DD) sein")
  .nullish();

/**
 * Eingangsbereinigung der freien Texte (`lib/text.ts`) als zod-`preprocess` —
 * dieselbe Grenze wie im öffentlichen Formular und in `saveCardAction`.
 *
 * WARUM ÜBERHAUPT: NUL lehnt PostgreSQL ab. Ein `notes: "a\u0000b"` lief bis in
 * den UPDATE durch und ließ den Handler mit einem Datenbankfehler abbrechen —
 * der Client bekam einen 500er statt einer Validierungsmeldung. TAB/CR sprengen
 * zusätzlich den WinAnsi-Encoder der PDF-Eingangsbestätigung.
 *
 * WARUM TYP-ERHALTEND: Nicht-Strings werden UNVERÄNDERT durchgereicht, damit
 * `z.string()` sie mit einer klaren Meldung abweist. Würde hier stumpf
 * bereinigt, machte die API aus `applicant: 42` still einen leeren String und
 * antwortete mit 200 — obwohl die OpenAPI-Spezifikation `string` zusichert.
 */
const singleLineInput = (v: unknown): unknown =>
  typeof v === "string" ? sanitizeSingleLine(v) : v;
const multiLineInput = (v: unknown): unknown =>
  typeof v === "string" ? sanitizeMultiLine(v) : v;

/** Schreibbare Kartenfelder über die API (POST/PATCH). */
export const cardWriteSchema = z
  .object({
    // Einzeilig bereinigt (NUL, TAB, CR) — dieselbe Eingangsgrenze wie beim
    // öffentlichen Formular, damit die PDF-Bestätigung nicht an intern
    // eingefügten Steuerzeichen scheitert. Die Längengrenzen greifen NACH der
    // Bereinigung, also auf dem Wert, der tatsächlich gespeichert wird.
    title: z.preprocess(singleLineInput, z.string().min(1).max(200)).optional(),
    budgetPositions: budgetPositionsInputSchema.optional(),
    budgetRevision: z.number().int().min(0).max(2147483647).optional(),
    applicant: z.preprocess(singleLineInput, z.string().max(200)).nullish(),
    // 60 = kanonische Länge des Haushaltstitels (Matching-Schlüssel der
    // Finanzübersicht, wie Web-UI und Plan-Editor). Vorher erlaubte das Schema
    // 200 Zeichen und buildCardValues kürzte still auf 60 — der Client bekam
    // 200 OK, gespeichert war aber etwas anderes.
    budgetTitle: z.preprocess(singleLineInput, z.string().max(60)).nullish(),
    number: z.preprocess(singleLineInput, z.string().max(100)).nullish(),
    statusId: z.number().int().positive().max(2147483647).optional(),
    position: z.number().int().min(0).max(2147483647).optional(),
    priorityId: z.number().int().positive().max(2147483647).nullish(),
    accountId: z.number().int().positive().max(2147483647).nullish(),
    assigneeUserIds: limitArrayLength(z.array(z.number().int().positive().max(2147483647)).max(50), 50).optional(),
    creatorUserId: z.number().int().positive().max(2147483647).nullish(),
    deadline: date,
    meeting: date,
    decisionRef: z.preprocess(singleLineInput, z.string().max(200)).nullish(),
    instructionDate: date,
    transferDate: date,
    requestedAmountCents: z.number().int().min(0).max(MAX_AMOUNT_CENTS).nullish(),
    approvedAmountCents: z.number().int().min(0).max(MAX_AMOUNT_CENTS).nullish(),
    actualAmountCents: z.number().int().min(0).max(MAX_AMOUNT_CENTS).nullish(),
    // Mehrzeilig: innere Umbrüche sind Inhalt und bleiben erhalten.
    notes: z.preprocess(multiLineInput, z.string().max(20000)).nullish(),
    applicantNote: z
      .preprocess(multiLineInput, z.string().max(20000))
      .nullish(),
    // true = archivieren (ausblenden), false = wiederherstellen.
    archived: z.boolean().optional(),
  })
  .strict();

export type CardWriteInput = z.infer<typeof cardWriteSchema>;

export type ApiResult<T> =
  | { ok: true; value: T }
  | { ok: false; status: number; error: string };

const fail = (status: number, error: string): ApiResult<never> => ({
  ok: false,
  status,
  error,
});

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type CardColumns = Partial<typeof cards.$inferInsert>;

/**
 * Validiert die referenziellen Felder (Status/Priorität/Konto/Nutzer) und baut
 * ein Spalten-Objekt für die angegebenen Felder. Schreibt nichts.
 */
async function buildCardValues(
  board: Board,
  input: CardWriteInput,
  memberIds: Set<number>,
): Promise<ApiResult<{ value: CardColumns; assigneeUserIds?: number[] }>> {
  // Nur am Board AKTIVIERTE optionale Felder dürfen geschrieben werden — sonst
  // erlaubte die API mehr als die Web-UI (die deaktivierte Felder ausblendet
  // und serverseitig ignoriert). Titel/Status/Position sind Kern-Operationen.
  const visible = await getVisibleFieldKeys(board.id);
  for (const [inputKey, fieldKey] of Object.entries(API_FIELD_TO_KEY)) {
    if (inputKey in input && !visible.has(fieldKey)) {
      return fail(
        400,
        `Feld '${inputKey}' ist auf diesem Board nicht aktiviert.`,
      );
    }
  }

  if (board.isApplicationBoard && "meeting" in input) {
    return fail(
      400,
      "Das Sitzungsdatum auf Antragsboards wird über die Sitzungsverknüpfung verwaltet und kann nicht direkt gesetzt werden.",
    );
  }

  const v: CardColumns = {};

  if ("title" in input && input.title) v.title = input.title.trim().slice(0, 200);
  if ("applicant" in input)
    v.applicant = input.applicant ? String(input.applicant).slice(0, 200) : "";
  if ("budgetTitle" in input)
    v.budgetTitle = input.budgetTitle
      ? String(input.budgetTitle).slice(0, 60) // wie Plan-haushaltstitel (Matching-Schlüssel)
      : null;
  if ("number" in input)
    v.number =
      input.number && input.number.trim() ? input.number.trim().slice(0, 100) : null;
  if ("deadline" in input) v.deadline = input.deadline ?? null;
  if ("meeting" in input) v.meeting = input.meeting ?? null;
  if ("decisionRef" in input)
    v.decisionRef = input.decisionRef ? String(input.decisionRef).slice(0, 200) : null;
  if ("instructionDate" in input) v.instructionDate = input.instructionDate ?? null;
  if ("transferDate" in input) v.transferDate = input.transferDate ?? null;
  if ("requestedAmountCents" in input)
    v.requestedAmount = input.requestedAmountCents ?? null;
  if ("approvedAmountCents" in input)
    v.approvedAmount = input.approvedAmountCents ?? null;
  if ("actualAmountCents" in input) v.actualAmount = input.actualAmountCents ?? null;
  if ("notes" in input) v.notes = input.notes ?? null;
  if ("applicantNote" in input) v.applicantNote = input.applicantNote ?? null;
  if ("archived" in input) {
    // Das Web kennt KEIN manuelles Archivieren (nur den Done-Spalten-Scheduler).
    // Wiederherstellen (archived=false) darf im Web jedes Board-Mitglied → erlaubt.
    if (input.archived === true) {
      return fail(
        400,
        "Manuelles Archivieren ist nicht möglich (nur Wiederherstellen).",
      );
    }
    v.archivedAt = null;
    // Die Done-Archiv-Uhr setzt updateCardViaApi anhand der gesperrten Zeile neu.
  }

  if ("statusId" in input && input.statusId != null) {
    const [s] = await db
      .select({ id: boardStatuses.id })
      .from(boardStatuses)
      .where(
        trashAnd(activeRows.boardStatuses, and(
          eq(boardStatuses.id, input.statusId),
          eq(boardStatuses.boardId, board.id),
        )),
      )
      .limit(1);
    if (!s) return fail(400, `statusId ${input.statusId} gehört nicht zu diesem Board.`);
    v.statusId = input.statusId;
  }

  if ("priorityId" in input) {
    if (input.priorityId == null) v.priorityId = null;
    else {
      const [p] = await db
        .select({ id: priorities.id })
        .from(priorities)
        .where(trashAnd(activeRows.priorities, eq(priorities.id, input.priorityId)))
        .limit(1);
      if (!p) return fail(400, `priorityId ${input.priorityId} existiert nicht.`);
      v.priorityId = input.priorityId;
    }
  }

  if ("accountId" in input) {
    if (input.accountId == null) v.accountId = null;
    else {
      const [a] = await db
        .select({ id: accounts.id })
        .from(accounts)
        .where(trashAnd(activeRows.accounts, eq(accounts.id, input.accountId)))
        .limit(1);
      if (!a) return fail(400, `accountId ${input.accountId} existiert nicht.`);
      v.accountId = input.accountId;
    }
  }

  let assigneeUserIds: number[] | undefined;
  if ("assigneeUserIds" in input && input.assigneeUserIds) {
    const ids = [...new Set(input.assigneeUserIds)];
    for (const id of ids) {
      if (!memberIds.has(id))
        return fail(400, `assigneeUserId ${id} hat keinen Zugriff auf dieses Board.`);
    }
    assigneeUserIds = ids;
  }

  if ("creatorUserId" in input) {
    if (input.creatorUserId == null) v.creatorUserId = null;
    else if (!memberIds.has(input.creatorUserId))
      return fail(
        400,
        `creatorUserId ${input.creatorUserId} hat keinen Zugriff auf dieses Board.`,
      );
    else v.creatorUserId = input.creatorUserId;
  }

  return { ok: true, value: { value: v, assigneeUserIds } };
}

/**
 * Schreibt die Positionen der Zielspalte neu, sodass `cardId` an Index `index`
 * steht (oder ans Ende, wenn `index` fehlt). Spiegelt die Drag&Drop-Logik.
 */
async function repositionCard(
  tx: Tx,
  boardId: number,
  statusId: number,
  cardId: number,
  index?: number,
): Promise<void> {
  const current = await columnCards(tx, boardId, statusId);
  const ids = current.map((r) => r.id).filter((id) => id !== cardId);
  const idx = index == null ? ids.length : Math.max(0, Math.min(index, ids.length));
  ids.splice(idx, 0, cardId);
  await writeColumnOrder(tx, current, ids);
}

async function freshCard(cardId: number): Promise<Card> {
  const [c] = await db.select().from(cards).where(trashAnd(activeRows.cards, eq(cards.id, cardId))).limit(1);
  return c;
}

/** Karte laden + Board-Zugriff des Nutzers prüfen (404 sonst). */
export async function loadApiCard(
  user: User,
  cardId: number,
): Promise<ApiResult<{ board: Board; card: Card }>> {
  const [card] = await db.select().from(cards).where(trashAnd(activeRows.cards, eq(cards.id, cardId))).limit(1);
  if (!card) return fail(404, "Karte nicht gefunden.");
  const board = await getBoardById(card.boardId);
  if (!board || !(await canAccessBoard(user, board)))
    return fail(404, "Karte nicht gefunden.");
  return { ok: true, value: { board, card } };
}

export const deleteCardSchema=z.object({confirmation:z.literal("LÖSCHEN")}).strict();

/** Keep the card and its files in the board bin for 30 days. */
export async function deleteCardViaApi(user:User, cardId:number, confirmation:unknown):Promise<void> {
  await moveToTrash(user,"card",cardId,confirmation);
}

/** Neue Karte über die API anlegen. */
export async function createCardViaApi(
  user: User,
  board: Board,
  input: CardWriteInput,
): Promise<ApiResult<Card>> {
  if (!input.title || !input.title.trim())
    return fail(400, "Feld 'title' ist erforderlich.");
  if (input.budgetPositions && ["budgetTitle", "accountId", "requestedAmountCents", "approvedAmountCents", "actualAmountCents"].some((key) => key in input))
    return fail(400, "Haushaltspositionen und direkte Kartenbeträge/Kontozuordnung dürfen nicht gemeinsam geändert werden.");
  if (input.budgetRevision != null && (!input.budgetPositions || input.budgetRevision !== 0))
    return fail(400, "Beim Anlegen ist budgetRevision nur mit Haushaltspositionen und dem Wert 0 erlaubt.");
  const visible = input.budgetPositions ? await getVisibleFieldKeys(board.id) : null;

  const members = await getBoardMemberUsers(board);
  const built = await buildCardValues(
    board,
    input,
    new Set(members.map((m) => m.id)),
  );
  if (!built.ok) return built;
  const { value: v, assigneeUserIds } = built.value;

  // Zielspalte: explizit oder erste Spalte des Boards.
  let statusId = v.statusId;
  if (statusId == null) {
    const [first] = await db
      .select({ id: boardStatuses.id })
      .from(boardStatuses)
      .where(trashAnd(activeRows.boardStatuses, eq(boardStatuses.boardId, board.id)))
      .orderBy(asc(boardStatuses.position))
      .limit(1);
    if (!first) return fail(400, "Board hat keine Spalten.");
    statusId = first.id;
  }

  let newId: number | undefined;
  for (let attempt = 0; ; attempt++) {
    try {
      newId = await db.transaction(async (tx) => {
        // Wie beim Verschieben: Spaltenordnung und offenes Board sperren, bevor eine Kartenzeile gehalten wird.
        await lockColumnOrder(tx, board.id);
        await lockOpenBoard(tx, board);
        const [maxRow] = await tx
          .select({ m: sql<number>`coalesce(max(${cards.position}), -1)` })
          .from(cards)
          .where(trashAnd(activeRows.cards, and(eq(cards.boardId, board.id), eq(cards.statusId, statusId))));
        const [c] = await tx
          .insert(cards)
          .values({
            ...v,
            boardId: board.id,
            statusId,
            title: v.title ?? input.title!.trim().slice(0, 200),
            applicant: v.applicant ?? "",
            token: generateToken(),
            creatorUserId: v.creatorUserId ?? user.id,
            accountId: "accountId" in v ? v.accountId : board.defaultAccountId ?? null,
            position: (maxRow?.m ?? -1) + 1,
            doneSince: doneSinceForStatus(effectiveDoneStatusId(board), statusId, null),
          })
          .returning();
        if (input.budgetPositions) {
          await writeBudgetPositions(tx, c, input.budgetPositions, 0, visible!);
        } else if (c.accountId != null && Object.keys(BUDGET_FIELDS).some((key) => key in v)) {
          const year = await cardPlanYear(c.id, tx);
          if (await closedAccountYear([c.accountId], year, tx)) {
            throw new BudgetValidationError(`Das Haushaltsjahr ${year} ist für dieses Konto bereits abgeschlossen.`);
          }
        }
        await tx.insert(cardActivity).values({
          cardId: c.id,
          userId: user.id,
          type: "created",
          detail: "Karte erstellt (API)",
        });
        // Gewünschte Einfüge-Position anwenden (Spec: „ohne position am Ende
        // der Spalte" — mit position also an dieser Stelle). Vorher wurde das
        // Feld beim Anlegen stillschweigend ignoriert und die Karte landete
        // trotz 201 immer am Spaltenende.
        if (input.position != null) {
          await repositionCard(tx, board.id, statusId, c.id, input.position);
        }
        if (assigneeUserIds?.length) {
          await setCardAssignees(c.id, assigneeUserIds, tx);
        }
        // Antragsnummer atomar mit der Anlage vergeben (falls Board-Nummerierung aktiv).
        await assignCardNumberTx(tx, board.id, c.id);
        return c.id;
      });
      break;
    } catch (e) {
      if (e instanceof BudgetValidationError) return fail(400, e.message);
      if (e instanceof CardMoveError) return fail(409, e.message);
      if (isTokenConflict(e) && attempt < 5) continue;
      throw e;
    }
  }

  // Archive published trigger statuses; unconfirmed lock columns wait.
  await archiveAfterCommit(newId!);
  const created = await freshCard(newId!);
  return created ? { ok: true, value: created } : fail(404, "Karte nicht gefunden.");
}

/** Bestehende Karte über die API ändern / verschieben. */
export async function updateCardViaApi(
  user: User,
  board: Board,
  card: Card,
  input: CardWriteInput,
): Promise<ApiResult<Card>> {
  const fullWrite = await canEditBoard(user, board);
  const statusOnly = Object.keys(input).length === 1 && typeof input.statusId === "number";
  if (!fullWrite && (!statusOnly || !(await canMoveBoardCard(user, board, card, input.statusId!)))) return fail(403, "Nur ausdrücklich erlaubte Statuswechsel sind zulässig.");
  if (card.lockedAt && Object.keys(input).some(key => !["statusId", "position"].includes(key))) return fail(409, new CardFrozenError().message);
  if (lockedSubmissionKeys(input, PORTAL_SUBMISSION_API_KEYS).length && await isPortalCard(card.id)) return fail(409, PORTAL_SUBMISSION_LOCKED_MESSAGE);
  if ("title" in input && (!input.title || !input.title.trim()))
    return fail(400, "Feld 'title' darf nicht leer sein.");
  if (input.budgetPositions && ["budgetTitle", "accountId", "requestedAmountCents", "approvedAmountCents", "actualAmountCents"].some((k) => k in input)) return fail(400, "Haushaltspositionen und direkte Kartenbeträge/Kontozuordnung dürfen nicht gemeinsam geändert werden.");
  if (input.budgetPositions && input.budgetRevision == null) return fail(400, "budgetRevision ist für Positionsänderungen erforderlich.");
  if (input.budgetRevision != null && !input.budgetPositions) return fail(400, "budgetRevision darf nur gemeinsam mit budgetPositions gesetzt werden.");

  const members = await getBoardMemberUsers(board);
  const built = await buildCardValues(
    board,
    input,
    new Set(members.map((m) => m.id)),
  );
  if (!built.ok) return built;
  const { value: builtCols, assigneeUserIds } = built.value;
  const update: CardColumns = { ...builtCols };

  // Zielspalte (bereits gegen das Board validiert). Ob es ein Wechsel ist,
  // entscheidet erst die gesperrte Zeile in der Transaktion.
  const requestedStatusId = update.statusId ?? null;
  delete update.statusId;
  const [target] = requestedStatusId == null ? [] : await db
    .select({ id: boardStatuses.id, name: boardStatuses.name })
    .from(boardStatuses)
    .where(trashAnd(activeRows.boardStatuses, eq(boardStatuses.id, requestedStatusId)))
    .limit(1);
  if (requestedStatusId != null && !target) return fail(400, `statusId ${requestedStatusId} gehört nicht zu diesem Board.`);
  if (target && target.id !== card.statusId) {
    const finalError = await bookedFinalStatusError(card.id, board, target.id);
    if (finalError) return fail(409, finalError);
  }

  const mayReposition = "position" in input || (target != null && target.id !== card.statusId);
  if (Object.keys(update).length === 0 && !mayReposition && !input.budgetPositions && assigneeUserIds === undefined) {
    return { ok: true, value: card }; // nichts zu tun
  }

  update.updatedAt = new Date();
  const visible = input.budgetPositions ? await getVisibleFieldKeys(board.id) : null;
  let moved = false;
  try { await db.transaction(async (tx) => {
    // Reihenfolge wie beim Verschieben im Board: erst Spaltenordnung (bei Positionsänderung),
    // immer offenes Board (FOR SHARE), dann Karte (FOR UPDATE).
    if (target || "position" in input) {
      await lockColumnOrder(tx, board.id);
    }
    await lockOpenBoard(tx, board);
    const shortage = target && board.inventoryBoardId != null ? await loanActivationError(tx, card.id, target.id) : null;
    const fresh = await guardBudgetCardUpdate(tx, card.id, update);
    // Übertrag ins Folgejahr während der Anfrage: Spalten und Felder gehörten sonst zum bisherigen Board.
    if (fresh.boardId !== board.id) throw new CardMoveError("Die Karte wurde inzwischen auf ein anderes Board übertragen. Bitte neu laden.");
    if (fresh.lockedAt && Object.keys(input).some(key => !["statusId", "position"].includes(key))) throw new CardFrozenError();
    if (!fullWrite && (!(await canMoveBoardCard(user, board, fresh, input.statusId!, tx)) || fresh.statusId !== card.statusId)) throw new OfficeMoveDenied();
    if (input.budgetPositions) await writeBudgetPositions(tx, fresh, input.budgetPositions, input.budgetRevision!, visible!);
    moved = target != null && target.id !== fresh.statusId;
    if (moved) {
      // Erneut unter der Kartensperre: Eine Buchung kann seit der Prüfung oben entstanden sein.
      const finalError = await bookedFinalStatusError(card.id, board, target.id, tx);
      if (finalError) throw new CardMoveError(finalError);
      if (shortage) throw new LoanCapacityError(shortage);
      const [source] = await tx.select({ name: boardStatuses.name }).from(boardStatuses).where(eq(boardStatuses.id, fresh.statusId));
      Object.assign(update, {
        statusId: target.id,
        doneSince: doneSinceForStatus(effectiveDoneStatusId(board), target.id, fresh.doneSince),
        // Statuswechsel hebt „Nachgereicht" auf und holt weggeräumte Karten zurück.
        ...(fresh.lockedAt ? {} : { resubmittedAt: null, archivedAt: null }),
      });
      await tx.insert(cardActivity).values({ cardId: card.id, userId: user.id, type: "status", detail: `${source?.name ?? "?"} → ${target.name}` });
    }
    // In der Done-Spalte wiederhergestellt: Uhr neu starten. Mit der alten räumte der nächste Lauf
    // die Karte sofort wieder weg, ganz ohne Zeitpunkt nie mehr.
    if (!moved && "archivedAt" in update && fresh.archivedAt) update.doneSince = doneSinceForStatus(effectiveDoneStatusId(board), fresh.statusId, null);
    await tx.update(cards).set(update).where(eq(cards.id, card.id));
    if (moved || "position" in input) {
      await repositionCard(tx, board.id, moved ? target.id : fresh.statusId, card.id, input.position);
    }
    if (assigneeUserIds !== undefined) {
      const { added, removed } = await setCardAssignees(card.id, assigneeUserIds, tx);
      const nameOf = (id: number) => members.find(m => m.id === id)?.username ?? "?";
      const detail = assigneeActivityDetail(added.map(nameOf), removed.map(nameOf));
      if (detail) await tx.insert(cardActivity).values({ cardId: card.id, userId: user.id, type: "assignee", detail });
    }
    if ("deadline" in update && (update.deadline ?? null) !== (fresh.deadline ?? null)) {
      await tx.insert(cardActivity).values({
        cardId: card.id,
        userId: user.id,
        type: "deadline",
        detail: deadlineActivityDetail(fresh.deadline, update.deadline ?? null),
      });
    }
  }); } catch (e) {
    if (e instanceof CardFrozenError || e instanceof LoanCapacityError || e instanceof CardMoveError) return fail(409, e.message);
    if (e instanceof OfficeMoveDenied) return fail(403, "Dieser Statuswechsel ist nicht mehr erlaubt. Bitte neu laden.");
    if (e instanceof BudgetValidationError) return fail(400, e.message);
    throw e;
  }

  if (moved) {
    // Explicit assignments are committed with the move and take precedence.
    if (assigneeUserIds === undefined) await applyStatusTriggerAssignments(card.id, target.id);
    // Nur auf System-/Leihboards den verknüpften Vorgang ableiten.
    if (board.inventoryBoardId != null) {
      await syncLoanFromCard(card.id, target.id);
    }
    await archiveAfterCommit(card.id);
  }

  const updated = await freshCard(card.id);
  return updated ? { ok: true, value: updated } : fail(404, "Karte nicht gefunden.");
}

class OfficeMoveDenied extends Error {}
