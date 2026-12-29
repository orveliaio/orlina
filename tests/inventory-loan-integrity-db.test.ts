// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { and, eq, inArray } from "drizzle-orm";
import { db, pool } from "../lib/db";
import * as s from "../lib/db/schema";
import { createLoanBoardForInventory } from "../lib/boards";
import { createInventoryBoard, getInventoryBoardById } from "../lib/inventory";
import { addInventoryAttachment, addSignedLoanContract, LoanContractError } from "../lib/inventory-attachments";
import { addInventoryOption, createInventoryItem, deleteInventoryItem, updateInventoryItem, type ItemInput } from "../lib/inventory-items";
import { approveLoan, createLoan, createLoanRequest, getActiveLoanMap, isLoanContractOpen, loanActivationError, submitLoanContract, syncLoanFromCard } from "../lib/inventory-loans";
import { saveNamedFile } from "../lib/attachments";
import { actAs, loadServerActions } from "./helpers/server-actions";

after(() => pool.end());

const PDF = () => new File([`%PDF-1.4 ${randomUUID()}`], "vertrag.pdf", { type: "application/pdf" });
const base: ItemInput = { name: "Beamer", groupName: null, quantity: 1, number: null, serialNumber: null, condition: "active", conditionNote: null, lendable: true, locationId: null, price: null, purchaseDate: null, vendor: null, notes: null, categoryIds: [] };
const loanData = (borrower: string) => ({ borrower, borrowerEmail: null, purpose: null, startDate: null, endDate: null, notes: null });

async function fixture(tracking = true) {
  assert.match(new URL(process.env.DATABASE_URL!).pathname, /^\/orlina_workflows_test_/);
  const name = `inv-${randomUUID()}`;
  const [owner] = await db.insert(s.users).values({ username: name }).returning();
  const id = await createInventoryBoard(owner.id, name, null);
  if (tracking) await createLoanBoardForInventory((await getInventoryBoardById(id))!, `${name} Leihe`);
  const board = (await getInventoryBoardById(id))!;
  const columns = board.loanBoardId ? await db.select().from(s.boardStatuses).where(eq(s.boardStatuses.boardId, board.loanBoardId)) : [];
  const column = (label: string) => columns.find((row) => row.name === label)!.id;
  const item = (patch: Partial<ItemInput> = {}) => createInventoryItem(id, owner.id, { ...base, ...patch });
  const request = async (itemId: number, quantity = 1) => {
    const saved = await saveNamedFile(`inventory/${itemId}`, PDF());
    return createLoanRequest([{ itemId, quantity }], { ...loanData("Anfrage"), borrowerEmail: "anfrage@example.org" }, { ...saved, mime: "application/pdf" });
  };
  const loan = async (loanId: number) => (await db.select().from(s.inventoryLoans).where(eq(s.inventoryLoans.id, loanId)))[0];
  const card = async (cardId: number) => (await db.select().from(s.cards).where(eq(s.cards.id, cardId)))[0];
  const place = async (cardId: number, label: string) => { await db.update(s.cards).set({ statusId: column(label) }).where(eq(s.cards.id, cardId)); await syncLoanFromCard(cardId, column(label)); };
  return { owner, board, column, item, request, loan, card, place };
}
const lent = async (itemId: number) => (await getActiveLoanMap([itemId])).get(itemId)?.lentQuantity ?? 0;

test("eine intern angelegte Ausleihe beginnt in der Spalte für laufende Ausleihen und belegt sofort Bestand", async () => {
  const f = await fixture();
  const itemId = await f.item();
  const loan = await f.loan(await createLoan([{ itemId, quantity: 1 }], f.owner.id, loanData("Alex")));
  assert.equal(loan.status, "active");
  assert.equal((await f.card(loan.cardId!)).statusId, f.board.loanActiveStatusId);
  assert.equal(await lent(itemId), 1);
  const requested = await f.request(await f.item());
  assert.equal((await f.card((await f.loan(requested.id)).cardId!)).statusId, f.column("Eingegangen"), "öffentliche Anfragen beginnen weiterhin am Anfang");
});

test("eine Ausleihe beginnt nur bei ausreichendem Bestand", async () => {
  const f = await fixture();
  const itemId = await f.item({ quantity: 3 });
  const [first, second] = [await f.request(itemId, 2), await f.request(itemId, 2)];
  const [firstCard, secondCard] = [(await f.loan(first.id)).cardId!, (await f.loan(second.id)).cardId!];
  const active = f.board.loanActiveStatusId!;
  assert.equal(await db.transaction((tx) => loanActivationError(tx, firstCard, active)), null);
  await f.place(firstCard, "in Ausleihe");
  assert.match((await db.transaction((tx) => loanActivationError(tx, secondCard, active)))!, /Beamer.*nicht genug verfügbar/);
  assert.equal(await db.transaction((tx) => loanActivationError(tx, secondCard, f.column("In Prüfung"))), null, "andere Spalten belegen keinen Bestand");
  assert.equal(await db.transaction((tx) => loanActivationError(tx, firstCard, active)), null, "der laufende Vorgang zählt nicht gegen sich selbst");

  const { api, close } = await loadServerActions({ loans: "app/intern/inventar/item/[itemId]/actions.ts" });
  try {
    actAs(f.owner);
    assert.match((await api.loans.setLoanColumnAction(second.id, active)).error, /nicht genug verfügbar/);
    assert.equal((await f.card(secondCard)).statusId, f.column("Eingegangen"));
    await f.place(firstCard, "Zurückgegeben");
    assert.deepEqual(await api.loans.setLoanColumnAction(second.id, active), {});
    assert.equal((await f.loan(second.id)).status, "active");
    assert.equal(await lent(itemId), 2);
  } finally { actAs(undefined); await close(); }
});

test("auch am Leihboard, in der Kartenansicht und über REST beginnt keine zweite Ausleihe derselben Einheit, selbst gleichzeitig nicht", async () => {
  const f = await fixture();
  const active = f.board.loanActiveStatusId!;
  const { api, close } = await loadServerActions({ board: "app/intern/board/actions.ts", card: "app/intern/card/[id]/actions.ts", rest: "lib/api-cards.ts" });
  try {
    actAs(f.owner);
    const [loanBoard] = await db.select().from(s.boards).where(eq(s.boards.id, f.board.loanBoardId!));
    const ways: ((cardId: number) => Promise<{ error?: string }>)[] = [
      (cardId) => api.board.moveCardAction(cardId, active, [cardId]),
      (cardId) => api.card.setCardStatusAction(cardId, active),
      async (cardId) => { const result = await api.rest.updateCardViaApi(f.owner, loanBoard, await f.card(cardId), { statusId: active }); return result.ok ? {} : { error: result.error }; },
    ];
    for (const move of ways) {
      const itemId = await f.item();
      const cards = await Promise.all((await Promise.all([f.request(itemId), f.request(itemId), f.request(itemId)])).map(async (row) => (await f.loan(row.id)).cardId!));
      const results = await Promise.all(cards.map((cardId) => move(cardId)));
      assert.equal(results.filter((result) => !result.error).length, 1);
      for (const result of results.filter((entry) => entry.error)) assert.match(result.error!, /nicht genug verfügbar/);
      assert.equal(await lent(itemId), 1);
      // Umsortieren innerhalb der Spalte bleibt für die laufende Ausleihe möglich.
      const running = cards[results.findIndex((result) => !result.error)];
      assert.deepEqual(await api.board.moveCardAction(running, active, [running]), {});
    }
  } finally { actAs(undefined); await close(); }
});

test("ohne Leihboard genehmigt die Verwaltung dieselbe Einheit nicht zweimal, auch nicht gleichzeitig", async () => {
  const f = await fixture(false);
  const itemId = await f.item();
  const loans = [await f.request(itemId), await f.request(itemId)];
  const results = await Promise.all(loans.map((loan) => approveLoan(loan.id)));
  assert.equal(results.filter((result) => result.error).length, 1);
  assert.equal(await lent(itemId), 1);
});

test("nicht verfügbare Gegenstände und unvollständige Angaben melden einen Fehler statt nichts zu tun", async () => {
  const f = await fixture();
  const itemId = await f.item();
  const { api, close } = await loadServerActions({ loans: "app/intern/inventar/item/[itemId]/actions.ts" });
  const form = (values: Record<string, string>) => { const data = new FormData(); for (const [key, value] of Object.entries({ itemId: String(itemId), ...values })) data.set(key, value); return data; };
  try {
    actAs(f.owner);
    assert.match((await api.loans.createLoanAction({}, form({ borrower: "\u200b" }))).error, /wer den Gegenstand ausleiht/);
    assert.match((await api.loans.createLoanAction({}, form({ borrower: "Alex", startDate: "2027-02-31" }))).error, /gültigen Zeitraum/);
    assert.match((await api.loans.createLoanAction({}, form({ borrower: "Alex", startDate: "2027-02-02", endDate: "2027-02-01" }))).error, /nach dem Beginn/);
    assert.deepEqual(await api.loans.createLoanAction({}, form({ borrower: "Alex", startDate: "2027-02-01", endDate: "2027-02-02" })), { ok: true });
    assert.match((await api.loans.createLoanAction({}, form({ borrower: "Kim" }))).error, /nicht verfügbar/);
    assert.equal((await db.select().from(s.inventoryLoans).where(eq(s.inventoryLoans.itemId, itemId))).length, 1);
  } finally { actAs(undefined); await close(); }
});

test("Löschen eines Gegenstands erhält Vorgänge mit weiteren Stücken samt Unterlagen", async () => {
  const f = await fixture();
  const [lead, other] = [await f.item({ name: "Zelt 1", groupName: "Zelte" }), await f.item({ name: "Zelt 2", groupName: "Zelte" })];
  const single = await f.request(lead);
  const singleCard = (await f.loan(single.id)).cardId!;
  const shared = await createLoan([{ itemId: lead, quantity: 1 }, { itemId: other, quantity: 1 }], f.owner.id, loanData("Alex"));
  const contract = await addInventoryAttachment(lead, "loan_contract", PDF(), f.owner.id, shared);

  await deleteInventoryItem(lead, f.owner.id);

  const kept = await f.loan(shared);
  assert.equal(kept.itemId, other); assert.equal(kept.status, "active");
  assert.equal(await lent(other), 1);
  assert.deepEqual((await db.select().from(s.inventoryLoanItems).where(eq(s.inventoryLoanItems.loanId, shared))).map((row) => row.itemId), [other]);
  assert.equal((await f.card(kept.cardId!)).title, "Zelt 2");
  const [file] = await db.select().from(s.inventoryAttachments).where(eq(s.inventoryAttachments.id, contract));
  assert.deepEqual([file.itemId, file.loanId], [other, shared]);
  const [event] = await db.select().from(s.fileAuditLog).where(and(eq(s.fileAuditLog.fileTable, "inventory_attachments"), eq(s.fileAuditLog.fileId, contract), eq(s.fileAuditLog.action, "move")));
  assert.equal(event.itemId, other);
  assert.equal(await f.loan(single.id), undefined, "Vorgänge nur mit diesem Stück entfallen wie bisher");
  assert.equal(await f.card(singleCard), undefined);
});

test("die Stückzahl fällt nicht unter die verliehene Menge", async () => {
  const f = await fixture();
  const itemId = await f.item({ quantity: 5 });
  await createLoan([{ itemId, quantity: 3 }], f.owner.id, loanData("Alex"));
  assert.match((await updateInventoryItem(itemId, { quantity: 2, name: "Neu" })).error!, /3 Stück verliehen/);
  const read = async () => (await db.select().from(s.inventoryItems).where(eq(s.inventoryItems.id, itemId)))[0];
  assert.deepEqual([(await read()).quantity, (await read()).name], [5, "Beamer"]);
  assert.deepEqual(await updateInventoryItem(itemId, { quantity: 3 }), {});
  assert.equal((await read()).quantity, 3);
});

test("Standort und Kategorien stammen immer aus dem eigenen Inventar und der passenden Liste", async () => {
  const [f, foreign] = [await fixture(false), await fixture(false)];
  const option = async (boardId: number, kind: "category" | "location") => (await addInventoryOption(boardId, kind, `${kind} ${randomUUID()}`))!.id;
  const [location, category] = [await option(f.board.id, "location"), await option(f.board.id, "category")];
  const [foreignLocation, foreignCategory] = [await option(foreign.board.id, "location"), await option(foreign.board.id, "category")];
  const read = async (id: number) => ({
    location: (await db.select().from(s.inventoryItems).where(eq(s.inventoryItems.id, id)))[0].locationId,
    categories: (await db.select().from(s.inventoryItemCategories).where(eq(s.inventoryItemCategories.itemId, id))).map((row) => row.optionId),
  });
  const itemId = await f.item({ locationId: foreignLocation, categoryIds: [foreignCategory, category, location] });
  assert.deepEqual(await read(itemId), { location: null, categories: [category] });
  await updateInventoryItem(itemId, { locationId: location });
  assert.deepEqual(await read(itemId), { location, categories: [category] });
  await updateInventoryItem(itemId, { locationId: category, categoryIds: [foreignCategory] });
  assert.deepEqual(await read(itemId), { location: null, categories: [] });
});

test("unlesbare Preise, Stückzahlen und Daten überschreiben keine gespeicherten Werte", async () => {
  const f = await fixture(false);
  const itemId = await f.item({ price: 4999, quantity: 4, purchaseDate: "2026-01-31" });
  const { api, close } = await loadServerActions({ items: "app/intern/inventar/[id]/item-actions.ts" });
  const save = (values: Record<string, string>) => { const data = new FormData(); for (const [key, value] of Object.entries({ itemId: String(itemId), name: "Beamer", quantity: "4", price: "49,99", purchaseDate: "2026-01-31", lendable: "1", ...values })) data.set(key, value); return api.items.updateInventoryItemAction({}, data); };
  const read = async () => { const [row] = await db.select().from(s.inventoryItems).where(eq(s.inventoryItems.id, itemId)); return [row.price, row.quantity, row.purchaseDate]; };
  try {
    actAs(f.owner);
    assert.match((await save({ price: "49,995" })).error, /gültigen Einzelpreis/);
    assert.match((await save({ quantity: "0" })).error, /Stückzahl/);
    assert.match((await save({ purchaseDate: "2026-02-31" })).error, /Kaufdatum/);
    assert.deepEqual(await read(), [4999, 4, "2026-01-31"]);
    assert.deepEqual(await save({ price: "", purchaseDate: "" }), { ok: true });
    assert.deepEqual(await read(), [null, 4, null], "ausdrücklich geleerte Angaben werden übernommen");

    const create = new FormData();
    for (const [key, value] of Object.entries({ boardId: String(f.board.id), name: "Neu", quantity: "1" })) create.set(key, value);
    create.append("receiptFiles", PDF());
    create.append("receiptFiles", new File(["x"], "rechnung.exe", { type: "application/octet-stream" }));
    const created = await api.items.createInventoryItemAction({}, create);
    assert.equal(created.ok, true); assert.equal(created.skipped.length, 1); assert.match(created.skipped[0], /^rechnung\.exe: /);
  } finally { actAs(undefined); await close(); }
});

test("der CSV-Export enthält ausschließlich eingeschaltete Felder", async () => {
  const f = await fixture(false);
  await f.item({ name: "A", number: "INV-1", price: 4999, vendor: "Geheimhändler", notes: "Interne Notiz" });
  await f.item({ name: "B", number: "INV-2", price: 99999 });
  await db.update(s.inventoryBoardFields).set({ visible: false }).where(and(eq(s.inventoryBoardFields.boardId, f.board.id), inArray(s.inventoryBoardFields.fieldKey, ["price", "vendor", "notes"])));
  const { api, close } = await loadServerActions({ route: "app/api/inventory/board/[id]/export/route.ts" });
  const load = (sort: string) => api.route.GET(new Request(`http://localhost/x?sort=${sort}`), { params: Promise.resolve({ id: String(f.board.id) }) });
  try {
    actAs(f.owner);
    const hidden = await load("price"), csv = await hidden.text();
    assert.match(csv, /INV-1/); assert.doesNotMatch(csv, /Einzelpreis|49,99|999,99|Händler|Geheimhändler|Notizen|Interne Notiz/);
    assert.ok(csv.indexOf("INV-1") < csv.indexOf("INV-2"), "ein ausgeblendetes Feld bestimmt auch nicht die Reihenfolge");
    assert.match(hidden.headers.get("content-disposition"), /-name\.csv/);
    await db.update(s.inventoryBoardFields).set({ visible: true }).where(eq(s.inventoryBoardFields.boardId, f.board.id));
    const full = await (await load("price")).text();
    assert.match(full, /Einzelpreis/); assert.ok(full.indexOf("INV-2") < full.indexOf("INV-1"));
  } finally { actAs(undefined); await close(); }
});

test("gleichzeitiges Einrichten legt genau ein Leihboard an", async () => {
  const f = await fixture(false);
  const results = await Promise.allSettled([1, 2, 3].map((n) => createLoanBoardForInventory(f.board, `Leihe ${n} ${randomUUID()}`)));
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
  const boards = await db.select().from(s.boards).where(eq(s.boards.inventoryBoardId, f.board.id));
  const current = (await getInventoryBoardById(f.board.id))!;
  assert.deepEqual(boards.map((board) => board.id), [current.loanBoardId]);
  assert.ok(current.loanActiveStatusId && current.loanReturnedStatusId);
});

test("Vertragsunterlagen erst nach der Bereitstellung und höchstens fünf, auch bei gleichzeitigen Uploads", async () => {
  const f = await fixture();
  const itemId = await f.item();
  const { id } = await f.request(itemId);
  const cardId = (await f.loan(id)).cardId!;
  assert.equal(await isLoanContractOpen(await f.loan(id)), false);
  await assert.rejects(addSignedLoanContract(id, itemId, PDF()), LoanContractError);
  assert.equal(await submitLoanContract(id), false);
  assert.equal((await f.loan(id)).status, "requested");

  await f.place(cardId, "Vertrag bereitgestellt");
  assert.equal(await isLoanContractOpen(await f.loan(id)), true);
  const uploads = await Promise.allSettled(Array.from({ length: 8 }, () => addSignedLoanContract(id, itemId, PDF())));
  assert.equal(uploads.filter((result) => result.status === "fulfilled").length, 5);
  for (const result of uploads) if (result.status === "rejected") assert.match(String(result.reason.message), /Maximale Anzahl/);
  assert.equal(await submitLoanContract(id), true);
  assert.equal((await f.loan(id)).status, "contract_signed");
  assert.equal((await f.card(cardId)).statusId, f.column("Vertrag unterschrieben"));
  await assert.rejects(addSignedLoanContract(id, itemId, PDF()), LoanContractError);
});

test("die öffentliche Anfrage weist überlange Angaben und unmögliche Zeiträume ab", async () => {
  const f = await fixture();
  await db.update(s.inventoryBoards).set({ isPublic: true }).where(eq(s.inventoryBoards.id, f.board.id));
  const itemId = await f.item();
  // Außerhalb einer Next.js-Anfrage gibt es keine Header.
  const nextHeaders = createRequire(import.meta.url)("next/headers");
  const original = nextHeaders.headers;
  nextHeaders.headers = async () => new Headers();
  const { api, close } = await loadServerActions({ request: "app/inventar/request-actions.ts", guard: "lib/antispam.ts" });
  const now = Date.now;
  try {
    Date.now = () => now() - 60_000;
    const guard: { ts: string; sig: string } = await api.guard.makeFormGuard();
    Date.now = now;
    const send = (values: Record<string, string>) => {
      const data = new FormData();
      for (const [key, value] of Object.entries({ ...guard, itemId: String(itemId), borrower: "Alex", email: "alex@example.org", purpose: "Sommerfest", startDate: "2027-06-01T10:00", endDate: "2027-06-02T10:00", quantity: "1", ...values })) data.set(key, value);
      data.set("studentCard", PDF());
      return api.request.createInventoryLoanRequestAction({}, data);
    };
    const long = await send({ purpose: "x".repeat(100_000) });
    assert.match(long.error, /höchstens 500 Zeichen/); assert.equal(long.values.purpose.length, 500);
    assert.match((await send({ borrower: "x".repeat(201) })).error, /höchstens 200/);
    assert.match((await send({ startDate: "2027-02-31T10:00" })).error, /Von \(Datum/);
    assert.match((await send({ endDate: "irgendwann" })).error, /Bis \(Datum/);
    assert.match((await send({ endDate: "2027-06-01T09:00" })).error, /nach dem Beginn/);
    assert.equal((await db.select().from(s.inventoryLoans).where(eq(s.inventoryLoans.itemId, itemId))).length, 0);
    await assert.rejects(send({}), /redirect/);
    const [loan] = await db.select().from(s.inventoryLoans).where(eq(s.inventoryLoans.itemId, itemId));
    assert.deepEqual([loan.borrower, loan.purpose, loan.startDate, loan.status], ["Alex", "Sommerfest", "2027-06-01T10:00", "requested"]);
  } finally { Date.now = now; nextHeaders.headers = original; await close(); }
});
