// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

import { withOriginals } from "@/lib/e-invoice/files";
import { activeRows } from "@/lib/trash-visibility";
import { and as trashAnd } from "drizzle-orm";
import {
  and,
  asc,
  desc,
  eq,
  getTableColumns,
  gt,
  inArray,
  isNotNull,
  isNull,
  notInArray,
  ne,
  or,
  sql,
} from "drizzle-orm";
import { emailAddressSchema } from "@/lib/email-validation";
import { queueConfirmation } from "@/lib/email";
import { db } from "@/lib/db";
import { byText } from "@/lib/db/sort";
import {
  attachments,
  boardStatuses,
  cardActivity,
  cards,
  inventoryAttachments,
  inventoryBoardFields,
  inventoryBoards,
  inventoryDefects,
  inventoryItems,
  inventoryLoanItems,
  inventoryLoans,
  users,
  type InventoryDefect,
  type InventoryLoan,
} from "@/lib/db/schema";
import { deleteStoredFile } from "@/lib/attachments";
import { cardFileFields, inventoryFileFields, knownFileSha, logFileEvent, prehashStoredFiles, PUBLIC_ACTOR, SYSTEM_ACTOR, userActor } from "@/lib/file-audit";
import { finalizeCardFileTrash, prehashCardFiles } from "@/lib/attachment-trash";
import { dbErrorWithoutParams } from "@/lib/db-errors";
import { generateToken, isTokenConflict } from "@/lib/token";
import { parseDbId, isTokenShape } from "@/lib/ids";
import { sanitizeMultiLine, sanitizeSingleLine } from "@/lib/text";
import {
  LOAN_CONTRACT_PROVIDED_COLUMN,
  LOAN_CONTRACT_SIGNED_COLUMN,
} from "@/lib/boards";

// Drizzle-Transaktionshandle (für Helfer, die in einer bestehenden Tx laufen).
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Eine reservierte Einheit eines Vorgangs: ein konkretes Stück + Menge. Gruppen
 * liefern je Stück quantity=1; ein Mengen-Gegenstand liefert EIN Stück mit der
 * gewünschten Anzahl.
 */
export type LoanUnit = { itemId: number; quantity: number };

/**
 * Aufgabentracking: Hat das Inventar-Board der Stücke ein Ziel-Board gesetzt,
 * wird für den Vorgang eine Karte angelegt und mit ihm verknüpft: für Anfragen
 * in der ersten Spalte, für sofort laufende Ausleihen (`running`) direkt in der
 * „ausgeliehen"-Spalte — nur dort gilt der Gegenstand als entliehen.
 * Ohne Ziel-Board passiert nichts.
 */
async function maybeCreateTrackingCard(
  tx: Tx,
  units: LoanUnit[],
  loanId: number,
  info: { borrower: string; borrowerEmail:string|null; purpose: string | null },
  running = false,
): Promise<void> {
  const leadId = units[0]?.itemId;
  if (leadId == null) return;
  const totalQty = units.reduce((s, u) => s + u.quantity, 0);
  const [firstItem] = await tx
    .select({ boardId: inventoryItems.boardId, name: inventoryItems.name })
    .from(inventoryItems)
    .where(trashAnd(activeRows.inventoryItems, eq(inventoryItems.id, leadId)))
    .limit(1);
  if (!firstItem) return;

  const [invBoard] = await tx
    .select({ loanBoardId: inventoryBoards.loanBoardId, activeStatusId: inventoryBoards.loanActiveStatusId })
    .from(inventoryBoards)
    .where(trashAnd(activeRows.inventoryBoards, eq(inventoryBoards.id, firstItem.boardId)))
    .limit(1);
  if (!invBoard?.loanBoardId) return;

  const columns = await tx
    .select({ id: boardStatuses.id })
    .from(boardStatuses)
    .where(trashAnd(activeRows.boardStatuses, eq(boardStatuses.boardId, invBoard.loanBoardId)))
    .orderBy(asc(boardStatuses.position));
  // Ohne eingerichtete „ausgeliehen"-Spalte zählt der Vorgangsstatus selbst
  // (siehe getActiveLoanMap); dann genügt die erste Spalte.
  const column = (running && columns.find((c) => c.id === invBoard.activeStatusId)) || columns[0];
  if (!column) return;

  let title = firstItem.name || "Leihgegenstand";
  if (totalQty > 1) title = `${title} ×${totalQty}`;

  const [maxRow] = await tx
    .select({ m: sql<number>`coalesce(max(${cards.position}), -1)` })
    .from(cards)
    .where(
      trashAnd(activeRows.cards, and(
        eq(cards.boardId, invBoard.loanBoardId),
        eq(cards.statusId, column.id),
      )),
    );
  const position = (maxRow?.m ?? -1) + 1;

  const [card] = await tx
    .insert(cards)
    .values({
      boardId: invBoard.loanBoardId,
      statusId: column.id,
      title,
      applicant: info.borrower || "—",
      submitterEmail:info.borrowerEmail,
      token: generateToken(), // eigener Token; wird nicht veröffentlicht
      notes: info.purpose,
      position,
    })
    .returning({ id: cards.id });

  await tx.insert(cardActivity).values({
    cardId: card.id,
    userId: null,
    type: "created",
    detail: "Leihvorgang aus dem Inventar angelegt",
  });
  await tx
    .update(inventoryLoans)
    .set({ cardId: card.id })
    .where(eq(inventoryLoans.id, loanId));
}

// ---------------------------------------------------------------------------
// Entleihvorgänge
// ---------------------------------------------------------------------------

export type LoanInput = {
  borrower: string;
  borrowerEmail: string | null;
  purpose: string | null;
  startDate: string | null;
  endDate: string | null;
  notes: string | null;
};

/**
 * Eingangsbereinigung der freien Texte eines Vorgangs (`lib/text.ts`) — hier im
 * gemeinsamen Service, damit ÖFFENTLICHE Anfrage und interner Weg nicht
 * auseinanderlaufen (dasselbe Muster wie `submitPublicApplication`). Ohne sie
 * wanderten NUL- und andere Steuerzeichen bis in den INSERT: NUL lehnt
 * PostgreSQL ab — die öffentliche Anfrage endete dann in einem von außen
 * auslösbaren 500 statt einer Validierungsmeldung.
 */
function normalizeLoanInput(data: LoanInput): LoanInput {
  const single = (v: string | null): string | null => {
    if (v == null) return null;
    const s = sanitizeSingleLine(v);
    return s === "" ? null : s;
  };
  return {
    borrower: sanitizeSingleLine(data.borrower),
    borrowerEmail: single(data.borrowerEmail),
    purpose: single(data.purpose),
    startDate: data.startDate,
    endDate: data.endDate,
    // Mehrzeilig: innere Umbrüche sind Inhalt (interne Notizen).
    notes: data.notes == null ? null : sanitizeMultiLine(data.notes) || null,
  };
}

/** Alle Entleihvorgänge, die ein Gegenstand (mit)betrifft (neueste zuerst). */
/** Interne Liste der Vorgänge eines Gegenstands — OHNE öffentlichen Status-Token. */
export type InternalInventoryLoan = Omit<InventoryLoan, "token">;
const { token: _publicLoanToken, ...internalLoanColumns } = getTableColumns(inventoryLoans);

export async function listLoans(itemId: number): Promise<InternalInventoryLoan[]> {
  const rows = await db
    .select({ l: internalLoanColumns })
    .from(inventoryLoanItems)
    .innerJoin(inventoryLoans, trashAnd(activeRows.inventoryLoans, eq(inventoryLoans.id, inventoryLoanItems.loanId)))
    .where(eq(inventoryLoanItems.itemId, itemId))
    .orderBy(desc(inventoryLoans.createdAt));
  return rows.map((r) => r.l);
}

/** Interner Vorgang — OHNE öffentlichen Status-Token (öffentlich: `getLoanByToken`). */
export async function getLoanById(
  loanId: number,
): Promise<InternalInventoryLoan | undefined> {
  if (parseDbId(loanId) == null) return undefined;
  const [row] = await db
    .select(internalLoanColumns)
    .from(inventoryLoans)
    .where(trashAnd(activeRows.inventoryLoans, eq(inventoryLoans.id, loanId)))
    .limit(1);
  return row;
}

/**
 * Die konkreten Stücke eines Vorgangs inkl. der ihm zugeordneten MENGE
 * (Einzel-/Gruppenstücke: 1; Mengen-Gegenstand: die reservierte Anzahl).
 */
export async function getLoanItems(
  loanId: number,
  opts: { showNumber?: boolean } = {},
): Promise<
  { id: number; number: string | null; name: string; quantity: number }[]
> {
  const showNumber = opts.showNumber !== false;
  const rows = await db
    .select({
      id: inventoryItems.id,
      number: inventoryItems.number,
      name: inventoryItems.name,
      quantity: inventoryLoanItems.quantity,
    })
    .from(inventoryLoanItems)
    .innerJoin(inventoryItems, trashAnd(activeRows.inventoryItems, eq(inventoryItems.id, inventoryLoanItems.itemId)))
    .where(eq(inventoryLoanItems.loanId, loanId))
    .orderBy(byText(showNumber ? inventoryItems.number : inventoryItems.name), inventoryItems.id);
  return showNumber ? rows : rows.map((row) => ({ ...row, number: null }));
}

/**
 * Bestätigte/zugeordnete Gesamtmenge eines Vorgangs = Summe der Mengen aller
 * zugeordneten Stücke (Gruppen: 1 je Stück; Mengen-Gegenstand: die Anzahl).
 */
export async function getConfirmedQuantity(loanId: number): Promise<number> {
  const [row] = await db
    .select({
      n: sql<number>`coalesce(sum(${inventoryLoanItems.quantity}), 0)::int`,
    })
    .from(inventoryLoanItems)
    .where(eq(inventoryLoanItems.loanId, loanId));
  return row?.n ?? 0;
}

/** Aktualisiert den Titel der Tracking-Karte anhand Leit-Stück + Stückzahl. */
export async function updateTrackingCardTitle(loanId: number): Promise<void> {
  const loan = await getLoanById(loanId);
  if (!loan?.cardId) return;
  const [lead] = await db
    .select({ name: inventoryItems.name })
    .from(inventoryItems)
    .where(trashAnd(activeRows.inventoryItems, eq(inventoryItems.id, loan.itemId)))
    .limit(1);
  const [cnt] = await db
    .select({
      n: sql<number>`coalesce(sum(${inventoryLoanItems.quantity}), 1)::int`,
    })
    .from(inventoryLoanItems)
    .where(eq(inventoryLoanItems.loanId, loanId));
  let title = lead?.name || "Leihgegenstand";
  if ((cnt?.n ?? 1) > 1) title = `${title} ×${cnt.n}`;
  await db
    .update(cards)
    .set({ title, updatedAt: new Date() })
    .where(eq(cards.id, loan.cardId));
}

/**
 * Stücke der Obergruppe eines Vorgangs, von denen noch mindestens eine EINHEIT
 * zusätzlich buchbar ist (`free` = noch freie Menge FÜR diesen Vorgang). Enthält
 * bewusst auch bereits zugeordnete Mengen-Stücke — von ihnen lässt sich eine
 * weitere Einheit ergänzen, solange Bestand frei ist. Leer, wenn das Leit-Stück
 * keiner Obergruppe angehört.
 */
export async function getAddableGroupUnits(
  loanId: number,
  opts: { showNumber?: boolean } = {},
): Promise<
  { id: number; number: string | null; name: string; free: number }[]
> {
  const showNumber = opts.showNumber !== false;
  const loan = await getLoanById(loanId);
  if (!loan) return [];
  const [lead] = await db
    .select({
      boardId: inventoryItems.boardId,
      groupName: inventoryItems.groupName,
    })
    .from(inventoryItems)
    .where(trashAnd(activeRows.inventoryItems, eq(inventoryItems.id, loan.itemId)))
    .limit(1);
  if (!lead?.groupName) return [];
  const candidates = await db
    .select({
      id: inventoryItems.id,
      number: inventoryItems.number,
      name: inventoryItems.name,
    })
    .from(inventoryItems)
    .where(
      trashAnd(activeRows.inventoryItems, and(
        eq(inventoryItems.boardId, lead.boardId),
        eq(inventoryItems.groupName, lead.groupName),
        eq(inventoryItems.condition, "active"),
        eq(inventoryItems.lendable, true),
      )),
    )
    .orderBy(byText(showNumber ? inventoryItems.number : inventoryItems.name), inventoryItems.id);
  if (!candidates.length) return [];

  const free = await getFreeQuantities(
    candidates.map((c) => c.id),
    { excludeLoanId: loanId },
  );
  return candidates
    .map((c) => ({ ...c, number: showNumber ? c.number : null, free: free.get(c.id) ?? 0 }))
    .filter((c) => c.free > 0);
}

/**
 * EINE weitere Einheit desselben Stücks/derselben Obergruppe zuordnen. Ist das
 * Stück bereits zugeordnet, wird seine Menge um 1 erhöht (Mengen-Stück),
 * andernfalls eine neue Zeile mit Menge 1 angelegt. Ohne freie Restmenge
 * passiert nichts.
 */
export async function addLoanItem(
  loanId: number,
  itemId: number,
): Promise<void> {
  await db.transaction(async (tx) => {
    // ZWEI Sperren, IMMER in dieser Reihenfolge (siehe LOAN_ITEMS_LOCK_NS):
    //  1. Stück-Sperre — gegen gleichzeitige Anfragen auf denselben Bestand
    //     (`createLoanRequest`/`createLoan` nehmen dieselbe Sperre).
    //  2. Vorgangs-Sperre — gegen ein gleichzeitiges `removeLoanItem` AM SELBEN
    //     Vorgang. Ohne sie konnten Zuordnen und Entfernen ineinanderlaufen:
    //     Das Entfernen las die Mengen, das Zuordnen erhöhte sie dazwischen,
    //     und die anschließende DELETE-/Reduzier-Entscheidung fiel auf einem
    //     veralteten Stand (zwei Einheiten weg statt einer).
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(${LOAN_REQUEST_LOCK_NS}, ${itemId})`,
    );
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(${LOAN_ITEMS_LOCK_NS}, ${loanId})`,
    );
    const [loan] = await tx
      .select({ itemId: inventoryLoans.itemId, status: inventoryLoans.status })
      .from(inventoryLoans)
      .where(trashAnd(activeRows.inventoryLoans, eq(inventoryLoans.id, loanId)))
      .limit(1);
    if (!loan || ["returned", "rejected", "withdrawn"].includes(loan.status)) return;
    const [lead] = await tx
      .select({
        boardId: inventoryItems.boardId,
        groupName: inventoryItems.groupName,
      })
      .from(inventoryItems)
      .where(trashAnd(activeRows.inventoryItems, eq(inventoryItems.id, loan.itemId)))
      .limit(1);
    const [target] = await tx
      .select({
        boardId: inventoryItems.boardId,
        groupName: inventoryItems.groupName,
      })
      .from(inventoryItems)
      .where(trashAnd(activeRows.inventoryItems, eq(inventoryItems.id, itemId)))
      .limit(1);
    // Nur Stücke derselben Obergruppe/desselben Boards zulassen, und nur wenn
    // das Obergruppen-Feld am Inventar aktiviert ist (sonst kein Gruppen-Orakel).
    if (
      !lead ||
      !target ||
      !lead.groupName ||
      target.boardId !== lead.boardId ||
      target.groupName !== lead.groupName
    ) {
      return;
    }
    const [groupField] = await tx
      .select({ fieldKey: inventoryBoardFields.fieldKey })
      .from(inventoryBoardFields)
      .where(
        and(
          eq(inventoryBoardFields.boardId, lead.boardId),
          eq(inventoryBoardFields.fieldKey, "group"),
          eq(inventoryBoardFields.visible, true),
        ),
      )
      .limit(1);
    if (!groupField) return;
    // Keine Überbuchung: nur zuordnen, wenn noch eine Einheit frei ist.
    const free = await getFreeQuantities([itemId], {
      excludeLoanId: loanId,
      tx,
    });
    if ((free.get(itemId) ?? 0) < 1) return;

    await tx
      .insert(inventoryLoanItems)
      .values({ loanId, itemId, quantity: 1 })
      .onConflictDoUpdate({
        target: [inventoryLoanItems.loanId, inventoryLoanItems.itemId],
        set: { quantity: sql`${inventoryLoanItems.quantity} + 1` },
      });
  });
  await updateTrackingCardTitle(loanId);
}

/**
 * EINE zugeordnete Einheit wieder entfernen: Menge > 1 wird reduziert, bei
 * Menge 1 fällt die Zeile weg. Die letzte Einheit des Vorgangs bleibt immer
 * bestehen; verschwindet die Zeile des Leit-Stücks, wandert die Leit-Rolle.
 */
export async function removeLoanItem(
  loanId: number,
  itemId: number,
): Promise<void> {
  // Lesen + Ändern + Leit-Stück-Umzug atomar (kein TOCTOU zwischen den Schritten).
  await db.transaction(async (tx) => {
    // Serialisieren gegen ein zweites Entfernen ODER ein Zuordnen AM SELBEN
    // VORGANG (`addLoanItem` nimmt dieselbe Sperre). Eine Transaktion allein
    // reichte nicht: Unter READ COMMITTED sehen zwei gleichzeitige Aufrufe
    // beide dieselbe Ausgangsmenge, und beide zogen 1 ab.
    // Bei Menge 2 endete das auf 0 und verletzte
    // `inventory_loan_items_quantity` (CHECK quantity >= 1) → HTTP 500; beim
    // `totalUnits <= 1`-Tor konnte so sogar der letzte Stück-Eintrag
    // verschwinden und ein Vorgang ohne Stück zurückbleiben.
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(${LOAN_ITEMS_LOCK_NS}, ${loanId})`,
    );
    const [loanCheck] = await tx
      .select({ status: inventoryLoans.status })
      .from(inventoryLoans)
      .where(trashAnd(activeRows.inventoryLoans, eq(inventoryLoans.id, loanId)))
      .limit(1);
    if (!loanCheck || ["returned", "rejected", "withdrawn"].includes(loanCheck.status)) return;
    const rows = await tx
      .select({
        id: inventoryLoanItems.itemId,
        quantity: inventoryLoanItems.quantity,
      })
      .from(inventoryLoanItems)
      .where(eq(inventoryLoanItems.loanId, loanId));
    const row = rows.find((r) => r.id === itemId);
    const totalUnits = rows.reduce((s, r) => s + r.quantity, 0);
    // Letzte verbleibende Einheit bleibt (ein Vorgang ohne Stück ergibt nichts).
    if (!row || totalUnits <= 1) return;

    if (row.quantity > 1) {
      // Mengen-Zeile: nur um eine Einheit reduzieren, Zeile bleibt bestehen.
      // `quantity > 1` steht zusätzlich in der WHERE-Klausel — als zweiter
      // Riegel gegen die CHECK-Verletzung, unabhängig von der Sperre oben.
      await tx
        .update(inventoryLoanItems)
        .set({ quantity: sql`${inventoryLoanItems.quantity} - 1` })
        .where(
          and(
            eq(inventoryLoanItems.loanId, loanId),
            eq(inventoryLoanItems.itemId, itemId),
            gt(inventoryLoanItems.quantity, 1),
          ),
        );
      return;
    }

    await tx
      .delete(inventoryLoanItems)
      .where(
        and(
          eq(inventoryLoanItems.loanId, loanId),
          eq(inventoryLoanItems.itemId, itemId),
        ),
      );
    const [loan] = await tx
      .select({ itemId: inventoryLoans.itemId })
      .from(inventoryLoans)
      .where(trashAnd(activeRows.inventoryLoans, eq(inventoryLoans.id, loanId)))
      .limit(1);
    if (loan && loan.itemId === itemId) {
      const nextLead = rows.find((r) => r.id !== itemId)?.id;
      if (nextLead != null) {
        await tx
          .update(inventoryLoans)
          .set({ itemId: nextLead })
          .where(eq(inventoryLoans.id, loanId));
        // Anhänge dieses Vorgangs mit dem neuen Leit-Stück umhängen, damit sie
        // nicht am entfernten Stück zurückbleiben oder bei dessen Löschung verloren gehen.
        const movedFiles = await tx
          .update(inventoryAttachments)
          .set({ itemId: nextLead })
          .where(and(eq(inventoryAttachments.loanId, loanId), eq(inventoryAttachments.itemId, itemId)))
          .returning();
        for (const file of movedFiles) {
          await logFileEvent(tx, {
            ...inventoryFileFields(file),
            action: "move",
            actor: SYSTEM_ACTOR,
            sha256: await knownFileSha(tx, "inventory_attachments", file.id, file.path),
            details: { reason: "loan_lead_changed", loanId, fromItemId: itemId, toItemId: nextLead },
          });
        }
      }
    }
  });
  await updateTrackingCardTitle(loanId);
}

/**
 * Neuen Entleihvorgang anlegen — reserviert 1..n konkrete Stücke. `itemIds[0]`
 * ist das Leit-Stück (loans.item_id), alle Stücke landen in loan_items.
 *
 * Wie die öffentliche Anfrage gegen Überbuchung abgesichert: dieselben
 * Stück-Sperren (`loanRequestLockIds`) und dieselbe Prüfung der freien Menge
 * INNERHALB der Sperren. Vorher lief der interne Weg ganz ohne beides — die
 * Vorprüfung der Server-Action griff nur bei Mengen-Gegenständen und war
 * ohnehin ein TOCTOU-Fenster; ein bereits verliehenes Einzelstück ließ sich so
 * ein zweites Mal ausleihen. Bei zu wenig freier Menge wirft die Funktion
 * `LoanCapacityError` — der Aufrufer entscheidet, wie er das meldet.
 */
export async function createLoan(
  units: LoanUnit[],
  createdBy: number | null,
  rawData: LoanInput,
): Promise<number> {
  const data = normalizeLoanInput(rawData);
  const totalQty = units.reduce((s, u) => s + u.quantity, 0);
  // maybeCreateTrackingCard vergibt einen Karten-Token; kollidiert er (faktisch
  // unmöglich), bricht die Transaktion ab → erneut versuchen (wie createLoanRequest).
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      return await db.transaction(async (tx) => {
        // Sperrreihenfolge und Prüfung identisch zu createLoanRequest, damit
        // öffentlicher und interner Weg nicht auseinanderlaufen können.
        for (const lockItemId of loanRequestLockIds(units)) {
          await tx.execute(
            sql`SELECT pg_advisory_xact_lock(${LOAN_REQUEST_LOCK_NS}, ${lockItemId})`,
          );
        }
        const free = await getFreeQuantities(
          units.map((u) => u.itemId),
          { tx },
        );
        for (const u of units) {
          if (u.quantity > (free.get(u.itemId) ?? 0)) {
            throw new LoanCapacityError();
          }
        }

        const [row] = await tx
          .insert(inventoryLoans)
          .values({
            itemId: units[0].itemId,
            createdBy,
            requestedQuantity: totalQty,
            ...data,
          })
          .returning({ id: inventoryLoans.id });
        await tx.insert(inventoryLoanItems).values(
          units.map((u) => ({
            loanId: row.id,
            itemId: u.itemId,
            quantity: u.quantity,
          })),
        );
        await maybeCreateTrackingCard(tx, units, row.id, {
          borrower: data.borrower,
          borrowerEmail:data.borrowerEmail,
          purpose: data.purpose,
        }, true);
        return row.id;
      });
    } catch (e) {
      if (isTokenConflict(e)) continue;
      throw e;
    }
  }
  throw new Error("Konnte den Vorgang nicht anlegen (Token-Kollision).");
}

/** Vorgang als zurückgegeben markieren (beendet den laufenden Entleihzeitraum). */
export async function returnLoan(loanId: number): Promise<void> {
  await db.transaction(async (tx) => {
    const [loan] = await tx
      .select({ id: inventoryLoans.id, status: inventoryLoans.status, cardId: inventoryLoans.cardId, loanBoardId: inventoryBoards.loanBoardId, loanActiveStatusId: inventoryBoards.loanActiveStatusId })
      .from(inventoryLoans)
      .innerJoin(inventoryItems, eq(inventoryItems.id, inventoryLoans.itemId))
      .innerJoin(inventoryBoards, eq(inventoryBoards.id, inventoryItems.boardId))
      .where(trashAnd(activeRows.inventoryLoans, eq(inventoryLoans.id, loanId)))
      .for("update", { of: inventoryLoans });
    if (!loan || loan.status !== "active") return;
    // Bei aktivem Kartentracking steuert ausschließlich die Spalte auf dem Leihboard den Status.
    if (loan.cardId != null && loan.loanBoardId != null && loan.loanActiveStatusId != null) return;
    await tx
      .update(inventoryLoans)
      .set({ returnedAt: new Date(), status: "returned" })
      .where(and(eq(inventoryLoans.id, loanId), eq(inventoryLoans.status, "active")));
  });
}

export async function deleteLoan(loanId: number, actorUserId: number | null = null): Promise<void> {
  // Alle Datenbankschritte in EINER Transaktion. Vorher waren es vier einzelne
  // Anweisungen: Brach eine davon ab (Verbindungsabbruch, Neustart), blieb ein
  // halb gelöschter Vorgang zurück — etwa gelöschte Ausweiszeilen bei noch
  // existierendem Vorgang oder ein gelöschter Vorgang mit verwaister
  // Tracking-Karte auf dem Leihboard.
  //
  // Die Dateien werden bewusst ERST NACH dem Commit vom Datenträger geräumt:
  // Ein Rollback kann eine gelöschte Datei nicht zurückholen, umgekehrt ist ein
  // übrig gebliebenes Dateifragment ohne Datenbankzeile folgenlos.
  const geloeschteDateien: string[] = [];
  // Prüfsummen der betroffenen Dateien VOR der Transaktion (keine Datei-IO unter Sperren).
  const [preLoan] = await db.select({ cardId: inventoryLoans.cardId }).from(inventoryLoans).where(eq(inventoryLoans.id, loanId)).limit(1);
  const preAusweise = await db.select({ id: inventoryAttachments.id, path: inventoryAttachments.path }).from(inventoryAttachments)
    .where(and(eq(inventoryAttachments.loanId, loanId), eq(inventoryAttachments.kind, "student_card")));
  const hashes = new Map([
    ...await prehashStoredFiles(preAusweise.map((file) => ({ fileTable: "inventory_attachments" as const, fileId: file.id, path: file.path }))),
    ...await prehashCardFiles(preLoan?.cardId != null ? [preLoan.cardId] : []),
  ]);
  await db.transaction(async (tx) => {
    // Verknüpfte Tracking-Karte mitlöschen, damit keine Karteileiche übrig bleibt.
    const [loan] = await tx
      .select({ cardId: inventoryLoans.cardId, itemId: inventoryLoans.itemId })
      .from(inventoryLoans)
      .where(trashAnd(activeRows.inventoryLoans, eq(inventoryLoans.id, loanId)))
      .limit(1);
    if (!loan) return;
    const actor = userActor(actorUserId);

    // Studierendenausweise dieses Vorgangs VORHER löschen (Zeile + Datei).
    // `inventory_attachments.loan_id` ist ON DELETE SET NULL — der Ausweis bliebe
    // sonst als unzugeordnetes Ausweisdokument am Gegenstand hängen. Die übrigen
    // Arten (Belege/Verträge) bleiben als Historie bewusst erhalten.
    const ausweise = await tx
      .delete(inventoryAttachments)
      .where(
        and(
          eq(inventoryAttachments.loanId, loanId),
          eq(inventoryAttachments.kind, "student_card"),
        ),
      )
      .returning();
    geloeschteDateien.push(...ausweise.map((a) => a.path));
    for (const file of ausweise) await logFileEvent(tx, { ...inventoryFileFields(file), action: "delete", actor,
      sha256: await knownFileSha(tx, "inventory_attachments", file.id, file.path, hashes), details: { source: "web", reason: "Leihvorgang gelöscht", finallyDeleted: true } });

    await tx.delete(inventoryLoans).where(eq(inventoryLoans.id, loanId));
    if (loan.cardId != null) {
      // Die Tracking-Karte ist eine ganz normale Kanban-Karte: Jedes
      // Board-Mitglied kann PDFs an sie hängen. `attachments.card_id` ist
      // ON DELETE CASCADE — die Zeilen verschwinden mit der Karte, die DATEIEN
      // im Upload-Verzeichnis aber nicht. Pfade deshalb vor dem Löschen sichern
      // (gleiches Muster wie `removeCard` und Papierkorb-Bereinigung).
      const kartenDateien = await tx
        .select()
        .from(attachments)
        .where(trashAnd(activeRows.attachments, eq(attachments.cardId, loan.cardId)));
      geloeschteDateien.push(...withOriginals(kartenDateien).map((a) => a.path));
      // Die Karte verschwindet sofort; ihr bisheriges Dateiprotokoll bleibt erhalten
      // (card_id wird NULL), die Löschung ihrer Dateien steht im Protokoll des Gegenstands.
      const reason = "Leihvorgang samt Tracking-Karte gelöscht";
      for (const file of kartenDateien) await logFileEvent(tx, { ...cardFileFields(file), itemId: loan.itemId, loanId, action: "delete", actor,
        sha256: await knownFileSha(tx, "attachments", file.id, file.path, hashes), details: { source: "web", reason, trackingCardId: loan.cardId, finallyDeleted: true } });
      geloeschteDateien.push(...await finalizeCardFileTrash(tx, loan.cardId, actor, { itemId: loan.itemId, loanId, reason }, hashes));
      await tx.delete(cards).where(eq(cards.id, loan.cardId));
    }
  });
  for (const path of geloeschteDateien) {
    await deleteStoredFile(path);
  }
}

/** Hinweise des Verleihers an den Entleiher setzen (über Status-Link sichtbar). */
export async function setLoanBorrowerNote(
  loanId: number,
  note: string | null,
): Promise<void> {
  // Öffentlich sichtbarer Text (Status-Link) → gleiche Eingangsbereinigung wie
  // die übrigen freien Texte; leer bereinigt = kein Hinweis.
  const clean = note == null ? null : sanitizeMultiLine(note) || null;
  await db
    .update(inventoryLoans)
    .set({ borrowerNote: clean })
    .where(eq(inventoryLoans.id, loanId));
}

/**
 * Die gewünschte Menge ist zwischen Verfügbarkeitsprüfung und Anlage weg-
 * geschnappt worden. Eigener Fehlertyp, damit die Server-Action daraus eine
 * verständliche Meldung machen kann (statt eines 500ers).
 */
export class LoanCapacityError extends Error {
  constructor(message = "Die gewünschte Menge ist nicht mehr verfügbar.") {
    super(message);
    this.name = "LoanCapacityError";
  }
}

// Advisory-Lock-Namespace, der Anfragen auf DIESELBEN Stücke serialisiert
// ("LR" = Loan Request) — verhindert Überbuchung durch zwei gleichzeitige
// Anfragen, die beide noch die alte Verfügbarkeit gesehen haben.
const LOAN_REQUEST_LOCK_NS = 0x4c52;

/**
 * Die Stück-IDs, die eine Anfrage sperren muss: ALLE beteiligten Stücke,
 * dedupliziert und AUFSTEIGEND sortiert.
 *
 * Nur das Leit-Stück zu sperren reichte nicht: Eine Obergruppen-Anfrage
 * reserviert mehrere Stücke, nimmt aber nur den Lock auf `units[0]`. Eine
 * zweite, gleichzeitige Anfrage mit einem anderen Leit-Stück — etwa die direkte
 * Einzel-/Mengen-Anfrage auf ein Gruppenmitglied über
 * `/inventar/{id}/anfrage?item=…` — wartete deshalb nicht, sah dieselbe freie
 * Menge und buchte denselben Bestand ein zweites Mal (Überbuchung).
 *
 * Die aufsteigende Sortierung ist Pflicht: Zwei Anfragen mit überlappenden
 * Stückmengen nehmen die Sperren so immer in derselben Reihenfolge und können
 * einander nicht verklemmen.
 */
export function loanRequestLockIds(units: LoanUnit[]): number[] {
  return [...new Set(units.map((u) => u.itemId))].sort((a, b) => a - b);
}

/** Bestand eines Stücks bis zum Ende der Transaktion gegen Anfragen und Zuordnungen sperren. */
export async function lockItemStock(tx: Tx, itemId: number): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(${LOAN_REQUEST_LOCK_NS}, ${itemId})`);
}

/** Stück-Zuordnungen eines Vorgangs bis zum Ende der Transaktion sperren; Stück-Sperren immer vorher nehmen. */
export async function lockLoanItems(tx: Tx, loanId: number): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(${LOAN_ITEMS_LOCK_NS}, ${loanId})`);
}

// Namespace für den Lock, der Stück-Zuordnungen EINES Vorgangs serialisiert
// (pg_advisory_xact_lock(ns, loanId)); "LI" = Loan Items.
//
// SPERRREIHENFOLGE (verbindlich): erst LOAN_REQUEST_LOCK_NS (Stück), dann
// LOAN_ITEMS_LOCK_NS (Vorgang). `addLoanItem` und `loanShortageError` brauchen beide; `removeLoanItem`
// nimmt NUR die Vorgangs-Sperre und wartet nie auf eine Stück-Sperre, kann also
// keinen Zyklus schließen. `createLoanRequest`/`createLoan` nehmen ausschließlich
// Stück-Sperren. Damit ist die Reihenfolge global konsistent — kein Deadlock.
const LOAN_ITEMS_LOCK_NS = 0x4c49;

/**
 * Öffentliche Entleih-Anfrage anlegen (status='requested' + Status-Token) —
 * reserviert 1..n konkrete Einheiten und legt den PFLICHT-Studierendenausweis
 * als internen Anhang am Leit-Stück ab.
 *
 * Alles-oder-nichts: Die Ausweis-Datei wird vor der Transaktion geschrieben
 * (das Dateisystem ist nicht transaktional), die Anhang-Zeile entsteht INNERHALB
 * derselben Transaktion wie Vorgang, Einheiten und Tracking-Karte. Scheitert
 * irgendetwas davon, rollt die Transaktion zurück und die Datei wird wieder
 * gelöscht — es bleibt weder ein Vorgang ohne Ausweis noch eine verwaiste Datei.
 */
export async function createLoanRequest(
  units: LoanUnit[],
  rawData: LoanInput,
  studentCard: { filename: string; relPath: string; mime: string; size: number; sha256?: string },
  options?: { requirePublic?: boolean; requireGroupField?: boolean },
): Promise<{ id: number; token: string }> {
  const data = normalizeLoanInput(rawData);
  const totalQty = units.reduce((s, u) => s + u.quantity, 0);
  const leadItemId = units[0].itemId;

  try {
    data.borrowerEmail = emailAddressSchema.parse(rawData.borrowerEmail);
    for (let attempt = 0; attempt < 5; attempt++) {
      const token = generateToken();
      try {
        return await db.transaction(async (tx) => {
          // Gegen Überbuchung serialisieren; die Locks enden mit der Transaktion.
          // ALLE beteiligten Stücke sperren, nicht nur das Leit-Stück (siehe
          // loanRequestLockIds) — sonst reservieren zwei gleichzeitige Anfragen
          // mit verschiedenen Leit-Stücken dieselbe Menge doppelt.
          for (const lockItemId of loanRequestLockIds(units)) {
            await tx.execute(
              sql`SELECT pg_advisory_xact_lock(${LOAN_REQUEST_LOCK_NS}, ${lockItemId})`,
            );
          }
          if (options?.requirePublic) {
            const [leadRow] = await tx
              .select({ boardId: inventoryItems.boardId })
              .from(inventoryItems)
              .where(trashAnd(activeRows.inventoryItems, eq(inventoryItems.id, leadItemId)))
              .limit(1);
            const [invBoard] = leadRow
              ? await tx
                  .select({ id: inventoryBoards.id, isPublic: inventoryBoards.isPublic })
                  .from(inventoryBoards)
                  .where(trashAnd(activeRows.inventoryBoards, eq(inventoryBoards.id, leadRow.boardId)))
                  .for("share")
              : [];
            if (!invBoard?.isPublic) throw new LoanCapacityError("Dieses Inventar ist nicht mehr öffentlich verfügbar.");
            if (options.requireGroupField) {
              const [groupField] = await tx
                .select({ fieldKey: inventoryBoardFields.fieldKey })
                .from(inventoryBoardFields)
                .where(and(eq(inventoryBoardFields.boardId, invBoard.id), eq(inventoryBoardFields.fieldKey, "group"), eq(inventoryBoardFields.visible, true)))
                .limit(1);
              if (!groupField) throw new LoanCapacityError("Gruppenanfragen sind für dieses Inventar nicht aktiviert.");
            }
          }
          // Verfügbarkeit INNERHALB der Sperren erneut prüfen — die Werte aus der
          // Server-Action können zwischenzeitlich veraltet sein.
          const free = await getFreeQuantities(
            units.map((u) => u.itemId),
            { tx },
          );
          for (const u of units) {
            if (u.quantity > (free.get(u.itemId) ?? 0)) {
              throw new LoanCapacityError();
            }
          }

          const [row] = await tx
            .insert(inventoryLoans)
            .values({
              itemId: leadItemId,
              status: "requested",
              token,
              createdBy: null,
              requestedQuantity: totalQty,
              ...data,
            })
            .returning({ id: inventoryLoans.id, createdAt: inventoryLoans.createdAt });
          await tx.insert(inventoryLoanItems).values(
            units.map((u) => ({
              loanId: row.id,
              itemId: u.itemId,
              quantity: u.quantity,
            })),
          );
          // Ausweis am Leit-Stück, fest an diesen Vorgang gebunden. `uploadedBy`
          // bleibt NULL (öffentlicher Upload, kein interner Nutzer).
          const [ausweis] = await tx.insert(inventoryAttachments).values({
            itemId: leadItemId,
            loanId: row.id,
            kind: "student_card",
            filename: studentCard.filename,
            path: studentCard.relPath,
            mime: studentCard.mime,
            size: studentCard.size,
            uploadedBy: null,
          }).returning();
          await logFileEvent(tx, { ...inventoryFileFields(ausweis), action: "upload", actor: PUBLIC_ACTOR, sha256: studentCard.sha256 ?? null, details: { source: "public", loanRequest: true } });
          await maybeCreateTrackingCard(tx, units, row.id, {
            borrower: data.borrower,
            borrowerEmail:data.borrowerEmail,
          purpose: data.purpose,
          });
          const requestedItems = await tx.select({ name: inventoryItems.name, boardId: inventoryItems.boardId }).from(inventoryItems).where(trashAnd(activeRows.inventoryItems, inArray(inventoryItems.id, units.map(unit => unit.itemId))));
          await queueConfirmation(tx, "inventory", requestedItems[0].boardId, data.borrowerEmail!, { title: `Ausleihanfrage: ${requestedItems.map(item => item.name).join(", ")} (${totalQty} Stück)`, applicant: data.borrower, receivedAt: row.createdAt.toISOString(), statusLink: token });
          return { id: row.id, token };
        });
      } catch (e) {
        if (isTokenConflict(e)) continue;
        throw e;
      }
    }
    throw new Error("Konnte keinen eindeutigen Token erzeugen.");
  } catch (e) {
    // Nichts ist committet → die bereits geschriebene Ausweis-Datei entfernen.
    await deleteStoredFile(studentCard.relPath);
    throw e;
  }
}

// Zustände einer noch nicht angenommenen/abgeschlossenen Anfrage.
export const PENDING_LOAN_STATUSES = [
  "requested",
  "contract_provided",
  "contract_signed",
] as const;

// Namespace für den Transaktions-Advisory-Lock, der Sync-Aufrufe je Karte
// serialisiert (pg_advisory_xact_lock(ns, cardId)); "LS" = Loan Sync.
const LOAN_SYNC_LOCK_NS = 0x4c53;

/**
 * Aufgabentracking (kartengeführt): Bewegt sich die verknüpfte Karte, wird der
 * Vorgangsstatus daraus abgeleitet. Erreicht die Karte die „ausgeliehen"-Spalte
 * des Inventar-Boards → Vorgang active (Gegenstand entliehen); erreicht sie die
 * „zurückgegeben"-Spalte → Vorgang returned (Gegenstand wieder verfügbar).
 * No-op, wenn die Karte zu keinem Vorgang gehört oder keine Trigger gesetzt sind.
 *
 * Nebenläufigkeit: Zwei gleichzeitige gegenläufige Moves DERSELBEN Karte werden
 * per Transaktions-Advisory-Lock (je cardId) serialisiert. Innerhalb der Sperre
 * wird der AKTUELLE Kartenstatus frisch gelesen (statt dem übergebenen `statusId`
 * zu vertrauen), damit die zuletzt committete Kartenposition maßgeblich ist und
 * Karte/Vorgang konsistent bleiben. `statusId` dient nur noch als Hinweis.
 */
export async function syncLoanFromCard(
  cardId: number,
  _statusId: number,
): Promise<void> {
  await db.transaction(async (tx) => {
    // Serialisieren; Lock wird am Transaktionsende automatisch freigegeben.
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(${LOAN_SYNC_LOCK_NS}, ${cardId})`,
    );

    const [loan] = await tx
      .select({ id: inventoryLoans.id, itemId: inventoryLoans.itemId })
      .from(inventoryLoans)
      .where(trashAnd(activeRows.inventoryLoans, eq(inventoryLoans.cardId, cardId)))
      .limit(1);
    if (!loan) return;

    // Aktuellen Kartenstatus frisch lesen (maßgeblich für die Ableitung).
    const [card] = await tx
      .select({ statusId: cards.statusId })
      .from(cards)
      .where(trashAnd(activeRows.cards, eq(cards.id, cardId)))
      .limit(1);
    if (!card) return;
    const curStatus = card.statusId;

    const [cfg] = await tx
      .select({
        activeId: inventoryBoards.loanActiveStatusId,
        returnedId: inventoryBoards.loanReturnedStatusId,
      })
      .from(inventoryItems)
      .innerJoin(inventoryBoards, trashAnd(activeRows.inventoryBoards, eq(inventoryBoards.id, inventoryItems.boardId)))
      .where(trashAnd(activeRows.inventoryItems, eq(inventoryItems.id, loan.itemId)))
      .limit(1);
    if (!cfg) return;

    if (cfg.returnedId != null && curStatus === cfg.returnedId) {
      // Rückgabe: nur wenn noch nicht zurückgegeben und nicht bereits abgelehnt/zurückgezogen.
      await tx
        .update(inventoryLoans)
        .set({ status: "returned", returnedAt: new Date() })
        .where(
          and(
            eq(inventoryLoans.id, loan.id),
            isNull(inventoryLoans.returnedAt),
            notInArray(inventoryLoans.status, ["rejected", "withdrawn"]),
          ),
        );
    } else if (cfg.activeId != null && curStatus === cfg.activeId) {
      // Ausgeliehen: aus einem Pending-Zustand (Anfrage → Ausleihe) ODER zurück
      // aus „zurückgegeben". Karte in der Aktiv-Spalte = Gegenstand entliehen ⇒
      // Vorgang aktiv, `returnedAt` zurücksetzen (Kartenposition ist maßgeblich).
      // Bereits aktive sowie abgelehnte/zurückgezogene Vorgänge bleiben unberührt.
      await tx
        .update(inventoryLoans)
        .set({ status: "active", returnedAt: null })
        .where(
          and(
            eq(inventoryLoans.id, loan.id),
            notInArray(inventoryLoans.status, ["rejected", "withdrawn"]),
            or(
              inArray(inventoryLoans.status, [...PENDING_LOAN_STATUSES]),
              isNotNull(inventoryLoans.returnedAt),
            ),
          ),
        );
    } else if (cfg.activeId != null) {
      // Karte in einer Vor-Ausleihe-Spalte (weder „ausgeliehen" noch
      // „zurückgegeben"). War der Vorgang aber fälschlich schon aktiv/
      // zurückgegeben (z. B. Karte versehentlich auf „in Ausleihe" gezogen und
      // danach korrigiert), setzen wir ihn auf „Vertrag bereitgestellt" zurück —
      // damit der Entleiher den Vertrag weiterhin einreichen kann. Den normalen
      // Vertragsfortschritt (requested/contract_provided/contract_signed) rühren
      // wir NICHT an (WHERE-Guard auf active/returned).
      await tx
        .update(inventoryLoans)
        .set({ status: "contract_provided", returnedAt: null })
        .where(
          and(
            eq(inventoryLoans.id, loan.id),
            inArray(inventoryLoans.status, ["active", "returned"]),
          ),
        );
    }
  });
}

export type LoanCardProgress = {
  boardId: number;
  columns: { id: number; name: string }[];
  currentStatusId: number;
  currentName: string;
  archived: boolean;
};

/**
 * Spalten-Fortschritt der verknüpften Karte (für die öffentliche Statusseite):
 * alle Board-Spalten in Reihenfolge + die aktuelle. NULL, wenn keine Karte.
 */
export async function getLoanCardProgress(
  cardId: number,
): Promise<LoanCardProgress | null> {
  const [card] = await db
    .select({
      statusId: cards.statusId,
      boardId: cards.boardId,
      archivedAt: cards.archivedAt,
    })
    .from(cards)
    .where(trashAnd(activeRows.cards, eq(cards.id, cardId)))
    .limit(1);
  if (!card) return null;
  const columns = await db
    .select({ id: boardStatuses.id, name: boardStatuses.name })
    .from(boardStatuses)
    .where(trashAnd(activeRows.boardStatuses, eq(boardStatuses.boardId, card.boardId)))
    .orderBy(asc(boardStatuses.position));
  const current = columns.find((c) => c.id === card.statusId);
  return {
    boardId: card.boardId,
    columns,
    currentStatusId: card.statusId,
    currentName: current?.name ?? "",
    archived: card.archivedAt != null,
  };
}

/**
 * Fehlertext, wenn der Vorgang mehr Einheiten hält, als neben den laufenden
 * Ausleihen anderer vorhanden sind; sonst null. Anfragen belegen keinen Bestand,
 * deshalb zeigt sich ein Engpass erst beim Beginn der Ausleihe. Nimmt dieselben
 * Sperren in derselben Reihenfolge wie `addLoanItem` (Stücke, dann Vorgang).
 */
async function loanShortageError(tx: Tx, loanId: number): Promise<string | null> {
  const readUnits = () => tx
    .select({ itemId: inventoryLoanItems.itemId, quantity: inventoryLoanItems.quantity })
    .from(inventoryLoanItems)
    .where(eq(inventoryLoanItems.loanId, loanId));
  const lockedIds = new Set(loanRequestLockIds(await readUnits()));
  for (const lockItemId of lockedIds) await lockItemStock(tx, lockItemId);
  await lockLoanItems(tx, loanId);
  const itemIds = (await readUnits()).map((unit) => unit.itemId);
  // Wurde zwischen Stück-Lock und Vorgangs-Lock ein weiteres Stück hinzugefügt,
  // nicht blockierend nachsperren (sonst Deadlock gegen item → loan), sondern per try-lock prüfen.
  for (const id of [...new Set(itemIds)].sort((a, b) => a - b)) {
    if (lockedIds.has(id)) continue;
    const got = await tx.execute<{ ok: boolean }>(sql`SELECT pg_try_advisory_xact_lock(${LOAN_REQUEST_LOCK_NS}, ${id}) AS ok`);
    if (!got.rows[0]?.ok) {
      return "Die zugeordneten Gegenstände wurden gerade geändert. Bitte erneut versuchen.";
    }
    lockedIds.add(id);
  }
  const remaining = await getFreeQuantities(itemIds, { excludeLoanId: loanId, tx, allowNegative: true });
  const shortId = itemIds.find((id) => (remaining.get(id) ?? 0) < 0);
  if (shortId == null) return null;
  const [item] = await tx.select({ boardId: inventoryItems.boardId, name: inventoryItems.name, number: inventoryItems.number }).from(inventoryItems).where(eq(inventoryItems.id, shortId));
  let showNumber = true;
  if (item) {
    const [numberField] = await tx
      .select({ visible: inventoryBoardFields.visible })
      .from(inventoryBoardFields)
      .where(and(eq(inventoryBoardFields.boardId, item.boardId), eq(inventoryBoardFields.fieldKey, "number")))
      .limit(1);
    if (numberField && !numberField.visible) showNumber = false;
  }
  return `Die Ausleihe kann nicht beginnen: Von „${item?.name ?? "Gegenstand"}“${showNumber && item?.number ? ` (${item.number})` : ""} ist nicht genug verfügbar. Bitte zuerst die laufende Ausleihe beenden oder die zugeordnete Menge anpassen.`;
}

/**
 * Prüfung für Kartenzüge auf einem Leihboard: Fehlertext, wenn der Zug eine
 * Ausleihe beginnen würde, für die der Bestand nicht reicht; sonst null. In der
 * Transaktion des Spaltenwechsels aufrufen, denn `syncLoanFromCard` läuft erst
 * danach und könnte den Engpass nur noch feststellen.
 */
export async function loanActivationError(tx: Tx, cardId: number, statusId: number): Promise<string | null> {
  // Serialisiert gegen paralleles withdrawLoan / syncLoanFromCard auf derselben Karte.
  await tx.execute(sql`SELECT pg_advisory_xact_lock(${LOAN_SYNC_LOCK_NS}, ${cardId})`);
  const [loan] = await tx
    .select({ id: inventoryLoans.id, status: inventoryLoans.status })
    .from(inventoryLoans)
    .innerJoin(inventoryItems, eq(inventoryItems.id, inventoryLoans.itemId))
    .innerJoin(inventoryBoards, eq(inventoryBoards.id, inventoryItems.boardId))
    .where(trashAnd(activeRows.inventoryLoans, and(
      eq(inventoryLoans.cardId, cardId),
      eq(inventoryBoards.loanActiveStatusId, statusId),
    )))
    .limit(1);
  if (!loan) return null;
  // Endzustände belegen nie Bestand: Die Karte stünde in „in Ausleihe“, der Gegenstand gälte aber als frei.
  const ended = loan.status === "withdrawn" ? "zurückgezogen" : loan.status === "rejected" ? "abgelehnt" : null;
  if (ended) return `Diese Anfrage wurde ${ended} und kann nicht mehr ausgeliehen werden. Bitte lege im Inventar eine neue Ausleihe an.`;
  return loanShortageError(tx, loan.id);
}

/** Anfrage annehmen → laufender Vorgang (nur aus einem Pending-Zustand und bei ausreichendem Bestand). */
export async function approveLoan(loanId: number): Promise<{ error?: string }> {
  return db.transaction(async (tx) => {
    const error = await loanShortageError(tx, loanId);
    if (error) return { error };
    const [loan] = await tx
      .select({ id: inventoryLoans.id, status: inventoryLoans.status, cardId: inventoryLoans.cardId, loanBoardId: inventoryBoards.loanBoardId, loanActiveStatusId: inventoryBoards.loanActiveStatusId })
      .from(inventoryLoans)
      .innerJoin(inventoryItems, eq(inventoryItems.id, inventoryLoans.itemId))
      .innerJoin(inventoryBoards, eq(inventoryBoards.id, inventoryItems.boardId))
      .where(trashAnd(activeRows.inventoryLoans, eq(inventoryLoans.id, loanId)))
      .for("update", { of: inventoryLoans });
    if (!loan) return { error: "Vorgang nicht gefunden." };
    if (loan.cardId != null && loan.loanBoardId != null && loan.loanActiveStatusId != null) {
      return { error: "Bei aktiviertem Aufgabentracking wird der Vorgang über die Karte auf dem Leihboard angenommen." };
    }
    if (!PENDING_LOAN_STATUSES.includes(loan.status as (typeof PENDING_LOAN_STATUSES)[number])) {
      return { error: "Dieser Vorgang kann nicht mehr angenommen werden." };
    }
    await tx
      .update(inventoryLoans)
      .set({ status: "active" })
      .where(
        and(
          eq(inventoryLoans.id, loanId),
          inArray(inventoryLoans.status, [...PENDING_LOAN_STATUSES]),
        ),
      );
    return {};
  });
}

/** Anfrage ablehnen (jederzeit vor der Annahme möglich). */
export async function rejectLoan(loanId: number): Promise<void> {
  await db.transaction(async (tx) => {
    const [meta] = await tx
      .select({ cardId: inventoryLoans.cardId, loanBoardId: inventoryBoards.loanBoardId, loanActiveStatusId: inventoryBoards.loanActiveStatusId })
      .from(inventoryLoans)
      .innerJoin(inventoryItems, eq(inventoryItems.id, inventoryLoans.itemId))
      .innerJoin(inventoryBoards, eq(inventoryBoards.id, inventoryItems.boardId))
      .where(trashAnd(activeRows.inventoryLoans, eq(inventoryLoans.id, loanId)))
      .limit(1);
    if (!meta) return;
    if (meta.cardId != null && meta.loanBoardId != null && meta.loanActiveStatusId != null) return;
    if (meta.cardId != null) await tx.execute(sql`SELECT pg_advisory_xact_lock(${LOAN_SYNC_LOCK_NS}, ${meta.cardId})`);
    await tx
      .update(inventoryLoans)
      .set({ status: "rejected" })
      .where(
        and(
          eq(inventoryLoans.id, loanId),
          inArray(inventoryLoans.status, [...PENDING_LOAN_STATUSES]),
        ),
      );
  });
}

/** Anfrage vom Einreicher zurückziehen (öffentlich). */
export async function withdrawLoan(loanId: number): Promise<void> {
  await db.transaction(async (tx) => {
    const [meta] = await tx
      .select({ cardId: inventoryLoans.cardId, loanActiveStatusId: inventoryBoards.loanActiveStatusId, loanReturnedStatusId: inventoryBoards.loanReturnedStatusId })
      .from(inventoryLoans)
      .innerJoin(inventoryItems, eq(inventoryItems.id, inventoryLoans.itemId))
      .innerJoin(inventoryBoards, eq(inventoryBoards.id, inventoryItems.boardId))
      .where(trashAnd(activeRows.inventoryLoans, eq(inventoryLoans.id, loanId)))
      .limit(1);
    if (!meta) return;
    if (meta.cardId != null) {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(${LOAN_SYNC_LOCK_NS}, ${meta.cardId})`);
      const [card] = await tx.select({ statusId: cards.statusId }).from(cards).where(trashAnd(activeRows.cards, eq(cards.id, meta.cardId))).limit(1);
      // Wurde die Karte bereits in „in Ausleihe“ / „zurückgegeben“ verschoben, ist kein Rückzug mehr möglich.
      if (card && (card.statusId === meta.loanActiveStatusId || card.statusId === meta.loanReturnedStatusId)) return;
    }
    const [loan] = await tx
      .update(inventoryLoans)
      .set({ status: "withdrawn" })
      .where(
        and(
          eq(inventoryLoans.id, loanId),
          inArray(inventoryLoans.status, [...PENDING_LOAN_STATUSES]),
        ),
      )
      .returning({ cardId: inventoryLoans.cardId });
    // Die Karte bleibt liegen; ohne Eintrag sähe dort niemand den Rückzug.
    if (loan?.cardId != null) await tx.insert(cardActivity).values({ cardId: loan.cardId, userId: null, type: "loan_withdrawn", detail: "Ausleihanfrage zurückgezogen" });
  });
}

/** Auto: Vertrag bereitgestellt (intern hochgeladen). */
export async function advanceLoanToContractProvided(
  loanId: number,
): Promise<void> {
  await db
    .update(inventoryLoans)
    .set({ status: "contract_provided" })
    .where(
      and(
        eq(inventoryLoans.id, loanId),
        eq(inventoryLoans.status, "requested"),
      ),
    );
}

/**
 * Ob der Entleiher jetzt Vertragsunterlagen hochladen und einsenden kann: erst
 * nach der Bereitstellung, also ab dem internen Vertragsupload (Status) oder
 * sobald die Karte in „Vertrag bereitgestellt" liegt. Vorher eingesendet, stünde
 * der Vorgang auf „unterschrieben" und nähme den später bereitgestellten Vertrag
 * nicht mehr entgegen.
 */
export async function isLoanContractOpen(
  loan: Pick<InventoryLoan, "status" | "cardId">,
  exec: Tx | typeof db = db,
): Promise<boolean> {
  if (loan.status === "contract_provided") return true;
  if (loan.status !== "requested" || loan.cardId == null) return false;
  const [column] = await exec
    .select({ name: boardStatuses.name })
    .from(cards)
    .innerJoin(boardStatuses, eq(boardStatuses.id, cards.statusId))
    .where(trashAnd(activeRows.cards, eq(cards.id, loan.cardId)))
    .limit(1);
  return column?.name === LOAN_CONTRACT_PROVIDED_COLUMN;
}

/**
 * Entleiher sendet den Vertrag ein (öffentlich, token-gesichert): Vorgang auf
 * „Vertrag unterschrieben" setzen UND — falls kartengeführt — die verknüpfte
 * Karte in die „Vertrag unterschrieben"-Spalte des Leihboards bewegen, damit der
 * kartenbasierte öffentliche Status-Stepper mitzieht. No-op, wenn der Vorgang
 * nicht (mehr) in der Vertragsphase ist. Gibt zurück, ob etwas passiert ist.
 */
export async function submitLoanContract(loanId: number): Promise<boolean> {
  const [pre] = await db
    .select({ cardId: inventoryLoans.cardId })
    .from(inventoryLoans)
    .where(trashAnd(activeRows.inventoryLoans, eq(inventoryLoans.id, loanId)))
    .limit(1);
  if (!pre) return false;

  // Alles in EINER Transaktion, serialisiert über denselben Advisory-Lock wie
  // `syncLoanFromCard` (Namespace + cardId). Vorher liefen Statuswechsel und
  // Kartenzug als getrennte Anweisungen: Ein gleichzeitiger Kartenzug des
  // Gremiums konnte die Karte zwischen Lesen und Schreiben verschieben, der
  // Vorgang stand danach auf „contract_signed", die Karte aber irgendwo anders
  // — genau die zwei auseinanderlaufenden Statusquellen, die das kartengeführte
  // Modell vermeiden soll. Bricht etwas ab, wird auch der Statuswechsel
  // zurückgerollt.
  //
  // Vorgänge ohne Karte haben keine sinnvolle Lock-Kennung; sie brauchen auch
  // keine, weil dort nur die eine bedingte UPDATE-Anweisung läuft.
  return await db.transaction(async (tx) => {
    if (pre.cardId != null) {
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(${LOAN_SYNC_LOCK_NS}, ${pre.cardId})`,
      );
    }

    const [loan] = await tx
      .select({ status: inventoryLoans.status, cardId: inventoryLoans.cardId })
      .from(inventoryLoans)
      .where(trashAnd(activeRows.inventoryLoans, eq(inventoryLoans.id, loanId)))
      .for("update");
    if (!loan || !(await isLoanContractOpen(loan, tx))) return false;

    // 1) Vorgangsstatus weiterstellen — nur fortfahren, wenn wirklich advanced
    //    (sonst hat ein paralleler Schritt den Vorgang schon weitergebracht).
    //    Innerhalb der Sperre frisch gelesen; `cardId` kann sich nicht ändern.
    const advanced = await tx
      .update(inventoryLoans)
      .set({ status: "contract_signed" })
      .where(
        and(
          eq(inventoryLoans.id, loanId),
          inArray(inventoryLoans.status, ["requested", "contract_provided"]),
        ),
      )
      .returning({ cardId: inventoryLoans.cardId });
    if (!advanced.length) return false;

    // 2) Kartengeführt: Karte NUR aus der Quell-Spalte („Vertrag bereitgestellt")
    //    in die Ziel-Spalte („Vertrag unterschrieben") bewegen — Quell-Gate wie
    //    beim Quittungs-Von→Nach-Zug. Steht die Karte woanders (früher/später),
    //    wird nichts bewegt (nie rückwärts, kein Überspringen).
    const cardId = advanced[0].cardId;
    if (cardId == null) return true;
    const [card] = await tx
      .select({ id: cards.id, boardId: cards.boardId })
      .from(cards)
      .where(trashAnd(activeRows.cards, eq(cards.id, cardId)))
      .limit(1);
    if (!card) return true;
    // Bleibt die Karte stehen, zeigen Kennzeichnung und Verlauf den Eingang; sonst fiele er auf dem Leihboard nicht auf.
    const markArrival = async () => {
      await tx.update(cards).set({ resubmittedAt: new Date(), updatedAt: new Date() }).where(eq(cards.id, card.id));
      await tx.insert(cardActivity).values({ cardId: card.id, userId: null, type: "loan_contract", detail: "Vertrag vom Entleiher eingesendet" });
      return true;
    };
    const cols = await tx
      .select({ id: boardStatuses.id, name: boardStatuses.name })
      .from(boardStatuses)
      .where(
        trashAnd(activeRows.boardStatuses, and(
          eq(boardStatuses.boardId, card.boardId),
          inArray(boardStatuses.name, [
            LOAN_CONTRACT_PROVIDED_COLUMN,
            LOAN_CONTRACT_SIGNED_COLUMN,
          ]),
        )),
      );
    const from = cols.find((c) => c.name === LOAN_CONTRACT_PROVIDED_COLUMN);
    const to = cols.find((c) => c.name === LOAN_CONTRACT_SIGNED_COLUMN);
    if (!from || !to) return markArrival();
    const [maxRow] = await tx
      .select({ m: sql<number>`coalesce(max(${cards.position}), -1)` })
      .from(cards)
      .where(
        trashAnd(activeRows.cards, and(
          eq(cards.boardId, card.boardId),
          eq(cards.statusId, to.id),
          isNull(cards.archivedAt),
        )),
      );
    // Quell-Gate als Compare-and-Swap in der WHERE-Klausel: Die Spalte wird im
    // selben Schritt geprüft und gesetzt. Ein zwischenzeitlicher Kartenzug
    // (der auf dieselbe Sperre wartet) trifft danach auf `statusId != from.id`
    // und bewegt nichts.
    const moved = await tx
      .update(cards)
      .set({
        statusId: to.id,
        position: (maxRow?.m ?? -1) + 1,
        updatedAt: new Date(),
      })
      .where(and(eq(cards.id, card.id), eq(cards.statusId, from.id)))
      .returning({ id: cards.id });
    // Aktivitätseintrag nur, wenn die Karte tatsächlich bewegt wurde — sonst
    // stünde in der Historie ein Statuswechsel, den es nie gab.
    if (!moved.length) return markArrival();
    await tx.insert(cardActivity).values({
      cardId: card.id,
      userId: null,
      type: "status",
      detail: "Vertrag vom Entleiher eingesendet → Vertrag unterschrieben",
    });
    return true;
  });
}

export type BoardLoanCard = {
  loanId: number;
  cardId: number;
  kanbanBoardId: number;
  columnId: number;
  columnName: string;
  columnPosition: number;
  borrower: string;
  itemName: string;
  endDate: string | null;
  /** Unterschriebener Vertrag eingegangen, während die Karte in ihrer Spalte stehen blieb. */
  contractArrived: boolean;
};

/**
 * Laufende, kartengeführte Leihvorgänge eines Inventar-Boards inkl. aktueller
 * Kanban-Spalte — für die kompakte „Laufende Vorgänge"-Übersicht. Ohne
 * zurückgegebene/abgelehnte/zurückgezogene und ohne archivierte Karten.
 */
export async function listInventoryBoardLoanCards(
  inventoryBoardId: number,
): Promise<BoardLoanCard[]> {
  const rows = await db
    .select({
      loanId: inventoryLoans.id,
      cardId: cards.id,
      kanbanBoardId: cards.boardId,
      columnId: boardStatuses.id,
      columnName: boardStatuses.name,
      columnPosition: boardStatuses.position,
      borrower: inventoryLoans.borrower,
      itemName: inventoryItems.name,
      endDate: inventoryLoans.endDate,
      contractArrived: sql<boolean>`${inventoryLoans.status} = 'contract_signed' and ${cards.resubmittedAt} is not null`,
    })
    .from(inventoryLoans)
    .innerJoin(inventoryItems, trashAnd(activeRows.inventoryItems, eq(inventoryItems.id, inventoryLoans.itemId)))
    .innerJoin(cards, trashAnd(activeRows.cards, eq(cards.id, inventoryLoans.cardId)))
    .innerJoin(boardStatuses, trashAnd(activeRows.boardStatuses, eq(boardStatuses.id, cards.statusId)))
    .where(
      trashAnd(activeRows.inventoryLoans, and(
        eq(inventoryItems.boardId, inventoryBoardId),
        isNull(cards.archivedAt),
        inArray(inventoryLoans.status, [
          "requested",
          "contract_provided",
          "contract_signed",
          "active",
        ]),
      )),
    )
    .orderBy(asc(boardStatuses.position), desc(inventoryLoans.createdAt));
  return rows;
}

/**
 * Anzahl laufender Vorgänge eines Inventar-Boards OHNE verknüpfte Karte — z. B.
 * weil (noch) kein Ziel-Board gesetzt ist. Als Hinweis, damit solche Vorgänge
 * nicht unsichtbar werden.
 */
export async function countUntrackedLoans(
  inventoryBoardId: number,
): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(inventoryLoans)
    .innerJoin(inventoryItems, trashAnd(activeRows.inventoryItems, eq(inventoryItems.id, inventoryLoans.itemId)))
    .where(
      trashAnd(activeRows.inventoryLoans, and(
        eq(inventoryItems.boardId, inventoryBoardId),
        isNull(inventoryLoans.cardId),
        inArray(inventoryLoans.status, [
          "requested",
          "contract_provided",
          "contract_signed",
          "active",
        ]),
      )),
    );
  return row?.n ?? 0;
}

export async function getLoanByToken(
  token: string,
): Promise<InventoryLoan | undefined> {
  if (!isTokenShape(token)) return undefined;
  try {
    const [row] = await db
      .select()
      .from(inventoryLoans)
      .where(trashAnd(activeRows.inventoryLoans, eq(inventoryLoans.token, token)))
      .limit(1);
    return row;
  } catch (e) {
    // Token ist Query-Parameter → nie im Fehlertext weiterreichen (Logs).
    throw dbErrorWithoutParams(e, "loan-status-loader");
  }
}

export type ActiveLoan = {
  borrower: string;
  startDate: string | null;
  endDate: string | null;
  // Summe der aktuell verliehenen Menge dieses Gegenstands (über alle laufenden
  // Vorgänge). Für Einzel-/Gruppen-Stücke 1; für Mengen-Gegenstände die Summe.
  lentQuantity: number;
};

/**
 * Aktuell entliehene Stücke — Grundregel: ein Stück ist NUR dann entliehen,
 * wenn seine Vorgangs-Karte gerade in der „ausgeliehen"-Spalte (in Ausleihe)
 * des Inventar-Boards liegt. Verlässt die Karte diese Spalte, ist das Stück
 * sofort wieder verfügbar (nicht am Vorgangsstatus „festgeklebt").
 *
 * Fallback ohne Aufgabentracking (kein Ziel-Board/keine Karte oder keine
 * Trigger-Spalte gesetzt): der klassische Status 'active' (nicht zurückgegeben).
 *
 * Angefragte/in Vertragsverhandlung befindliche Vorgänge (`requested`,
 * `contract_provided`, `contract_signed`) belegen bewusst NICHTS — erst die
 * Ausleihe selbst reserviert Bestand.
 *
 * `opts.excludeLoanId` blendet einen Vorgang aus (→ „von ANDEREN belegt"), damit
 * die freie Restmenge für genau diesen Vorgang berechnet werden kann, ohne dass
 * er sich selbst blockiert. `opts.tx` erlaubt den Aufruf innerhalb einer
 * Transaktion (identische Abfrage, damit die Belegt-Definition nicht divergiert).
 */
export async function getActiveLoanMap(
  itemIds: number[],
  opts: { excludeLoanId?: number; tx?: Tx } = {},
): Promise<Map<number, ActiveLoan>> {
  if (!itemIds.length) return new Map();
  const exec = opts.tx ?? db;
  const rows = await exec
    .select({
      itemId: inventoryLoanItems.itemId,
      quantity: inventoryLoanItems.quantity,
      borrower: inventoryLoans.borrower,
      startDate: inventoryLoans.startDate,
      endDate: inventoryLoans.endDate,
      createdAt: inventoryLoans.createdAt,
    })
    .from(inventoryLoanItems)
    .innerJoin(inventoryLoans, trashAnd(activeRows.inventoryLoans, eq(inventoryLoans.id, inventoryLoanItems.loanId)))
    .innerJoin(inventoryItems, trashAnd(activeRows.inventoryItems, eq(inventoryItems.id, inventoryLoanItems.itemId)))
    .innerJoin(inventoryBoards, trashAnd(activeRows.inventoryBoards, eq(inventoryBoards.id, inventoryItems.boardId)))
    .leftJoin(cards, trashAnd(activeRows.cards, eq(cards.id, inventoryLoans.cardId)))
    .where(
      and(
        inArray(inventoryLoanItems.itemId, itemIds),
        // Eigenen Vorgang ausblenden (freie Restmenge FÜR diesen Vorgang).
        opts.excludeLoanId != null
          ? ne(inventoryLoans.id, opts.excludeLoanId)
          : undefined,
        or(
          // Kartengeführt: Karte liegt in der „ausgeliehen"-Spalte. `returnedAt`
          // zählt hier bewusst nicht: Wird eine zurückgegebene Karte wieder
          // hineingezogen, setzt erst `syncLoanFromCard` den Vorgang auf laufend.
          // Zwei gleichzeitige Züge übersähen sich sonst gegenseitig.
          //
          // Die Endzustände `rejected`/`withdrawn` sind ausgenommen: Sie
          // erreicht `syncLoanFromCard` nicht mehr (sein UPDATE ist auf
          // PENDING_LOAN_STATUSES beschränkt), und weder `withdrawLoan` noch
          // `rejectLoan` räumen die Tracking-Karte weg. Landet so eine
          // liegengebliebene Karte danach in der Aktiv-Spalte, galt die Menge
          // sonst dauerhaft als verliehen, ohne dass ein Statuswechsel das je
          // korrigiert hätte — der Gegenstand wäre für immer „vergriffen".
          and(
            isNotNull(inventoryBoards.loanActiveStatusId),
            isNotNull(inventoryLoans.cardId),
            eq(cards.statusId, inventoryBoards.loanActiveStatusId),
            notInArray(inventoryLoans.status, ["rejected", "withdrawn"]),
          ),
          // Fallback: klassischer aktiver Vorgang ohne Karten-Trigger.
          and(
            or(
              isNull(inventoryBoards.loanActiveStatusId),
              isNull(inventoryLoans.cardId),
            ),
            eq(inventoryLoans.status, "active"),
            isNull(inventoryLoans.returnedAt),
          ),
        ),
      ),
    )
    .orderBy(desc(inventoryLoans.createdAt));
  // Nach createdAt DESC sortiert → das erste Vorkommen je Gegenstand ist der
  // jüngste Vorgang (liefert das Datum). Mengen-Gegenstände können mehrere
  // laufende Vorgänge haben: Mengen summieren, alle Entleihenden nennen.
  const map = new Map<number, ActiveLoan>();
  const holders = new Map<number, string[]>();
  for (const r of rows) {
    const existing = map.get(r.itemId);
    const names = holders.get(r.itemId) ?? [];
    holders.set(r.itemId, [...names, `${r.borrower} (${r.quantity})`]);
    if (existing) {
      existing.lentQuantity += r.quantity;
      existing.borrower = holders.get(r.itemId)!.join(", ");
      // „Entliehen bis“: Dann wird das erste Stück wieder frei.
      if (r.endDate && (!existing.endDate || r.endDate < existing.endDate)) existing.endDate = r.endDate;
    } else {
      map.set(r.itemId, {
        borrower: r.borrower,
        startDate: r.startDate,
        endDate: r.endDate,
        lentQuantity: r.quantity,
      });
    }
  }
  return map;
}

/**
 * Freie (noch verleihbare) Menge je Gegenstand: `quantity` − aktuell verliehen.
 * Nicht entleihbare sowie defekte/verlorene Stücke liefern 0 — sie zählen nie
 * als verfügbar.
 *
 * Mit `excludeLoanId` wird die noch ZUSÄTZLICH buchbare Menge FÜR diesen
 * Vorgang berechnet: sein eigener Anteil zählt nicht als fremd-belegt, dafür
 * wird die ihm bereits zugeordnete Menge abgezogen. Dadurch stimmt das Ergebnis
 * einheitlich, egal ob der Vorgang schon läuft (dann steckt seine Menge in
 * `getActiveLoanMap`) oder noch angefragt ist (dann nicht).
 *
 * Mit `allowNegative` bleibt ein Fehlbestand als negative Zahl erhalten.
 */
export async function getFreeQuantities(
  itemIds: number[],
  opts: { excludeLoanId?: number; tx?: Tx; allowNegative?: boolean } = {},
): Promise<Map<number, number>> {
  if (!itemIds.length) return new Map();
  const exec = opts.tx ?? db;

  const items = await exec
    .select({
      id: inventoryItems.id,
      quantity: inventoryItems.quantity,
      lendable: inventoryItems.lendable,
      condition: inventoryItems.condition,
    })
    .from(inventoryItems)
    .where(trashAnd(activeRows.inventoryItems, inArray(inventoryItems.id, itemIds)));

  const lentByOthers = await getActiveLoanMap(itemIds, opts);

  const attached = new Map<number, number>();
  if (opts.excludeLoanId != null) {
    const rows = await exec
      .select({
        itemId: inventoryLoanItems.itemId,
        quantity: inventoryLoanItems.quantity,
      })
      .from(inventoryLoanItems)
      .where(
        and(
          eq(inventoryLoanItems.loanId, opts.excludeLoanId),
          inArray(inventoryLoanItems.itemId, itemIds),
        ),
      );
    for (const r of rows) attached.set(r.itemId, r.quantity);
  }

  const map = new Map<number, number>();
  for (const it of items) {
    const capacity = it.lendable && it.condition === "active" ? it.quantity : 0;
    const lent = lentByOthers.get(it.id)?.lentQuantity ?? 0;
    const own = attached.get(it.id) ?? 0;
    const free = capacity - lent - own;
    map.set(it.id, opts.allowNegative ? free : Math.max(0, free));
  }
  return map;
}

// ---------------------------------------------------------------------------
// Mängel
// ---------------------------------------------------------------------------

export type DefectView = InventoryDefect & { creatorName: string | null };

export async function listDefects(itemId: number): Promise<DefectView[]> {
  const rows = await db
    .select({ d: inventoryDefects, creatorName: users.username })
    .from(inventoryDefects)
    .leftJoin(users, eq(users.id, inventoryDefects.createdBy))
    .where(eq(inventoryDefects.itemId, itemId))
    .orderBy(desc(inventoryDefects.createdAt));
  return rows.map((r) => ({ ...r.d, creatorName: r.creatorName }));
}

export async function getDefectById(
  defectId: number,
): Promise<InventoryDefect | undefined> {
  if (parseDbId(defectId) == null) return undefined;
  const [row] = await db
    .select()
    .from(inventoryDefects)
    .where(eq(inventoryDefects.id, defectId))
    .limit(1);
  return row;
}

export async function createDefect(
  itemId: number,
  createdBy: number | null,
  description: string,
): Promise<number> {
  const [row] = await db
    .insert(inventoryDefects)
    .values({ itemId, createdBy, description })
    .returning({ id: inventoryDefects.id });
  return row.id;
}

/** Mangel auf behoben/offen setzen. */
export async function setDefectResolved(
  defectId: number,
  resolved: boolean,
): Promise<void> {
  await db
    .update(inventoryDefects)
    .set({ resolvedAt: resolved ? new Date() : null })
    .where(eq(inventoryDefects.id, defectId));
}

export async function deleteDefect(defectId: number): Promise<void> {
  await db.delete(inventoryDefects).where(eq(inventoryDefects.id, defectId));
}

/** Anzahl offener Mängel je Gegenstand — für die Liste. */
export async function getOpenDefectCountMap(
  itemIds: number[],
): Promise<Map<number, number>> {
  if (!itemIds.length) return new Map();
  const rows = await db
    .select({
      itemId: inventoryDefects.itemId,
      count: sql<number>`count(*)::int`,
    })
    .from(inventoryDefects)
    .where(
      and(
        inArray(inventoryDefects.itemId, itemIds),
        isNull(inventoryDefects.resolvedAt),
      ),
    )
    .groupBy(inventoryDefects.itemId);
  return new Map(rows.map((r) => [r.itemId, r.count]));
}
