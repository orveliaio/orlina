// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
// Befunde zu gleichzeitigen Zugriffen und zum Start vom 29.12.2026 (docs/AUDIT_2026-12-29.md, Durchgang 3).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { connect, createServer, type AddressInfo } from "node:net";
import { promisify } from "node:util";
import { eq, inArray } from "drizzle-orm";
import { Client } from "pg";
import { db, pool } from "../lib/db";
import * as s from "../lib/db/schema";
import { createBoardFromTemplate } from "../lib/boards";
import { moveCard } from "../lib/card-move";
import { createCardViaApi, updateCardViaApi } from "../lib/api-cards";
import { cashbookBalance } from "../lib/cashbook-types";
import { cashbookDocumentState } from "../lib/cashbook/documents";
import { postCashbookIncome } from "../lib/cashbook/income";
import { correctCashbookEntry } from "../lib/cashbook/service";
import * as years from "../lib/fiscal-years";
import { meetingAccessLevel, openMeetings } from "../lib/meetings/access";
import { submitPublicWorkflow } from "../lib/public-workflow";
import { actAs, loadServerActions } from "./helpers/server-actions";

after(() => pool.end());
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const settled = async <T>(promise: Promise<T>) => { try { return { value: await promise }; } catch (error) { return { error: error as Error & { cause?: { code?: string } } }; } };
const payment = { cardId: null, business: true, number: "G-1", receiptIds: [], amount: 1000, budgetTitle: "1200", holder: "Muster", iban: "DE89370400440532013000", bank: "Bank", purpose: "", place: "", date: "" };
let nextYear = 2100 + Math.floor(Math.random() * 3000);

/** Führt `task` aus, während eine fremde Transaktion die Sperren aus `hold` hält, und gibt sie danach frei. */
async function whileHolding<T>(hold: (client: Client) => Promise<unknown>, task: () => Promise<T>, before?: (client: Client) => Promise<unknown>) {
  const client = new Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    await client.query("begin");
    await hold(client);
    const running = settled(task());
    await pause(300);
    await before?.(client);
    await client.query("commit");
    return await running;
  } finally { await client.end(); }
}

async function twoYears() {
  assert.match(new URL(process.env.DATABASE_URL!).pathname, /^\/orlina_workflows_test_/);
  const [admin] = await db.insert(s.users).values({ username: `conc-${randomUUID()}`, role: "admin" }).returning();
  const [account] = await db.insert(s.accounts).values({ name: `Konto ${randomUUID()}` }).returning();
  const first = nextYear, second = nextYear + 1;
  nextYear += 2;
  const yearIds = [await years.createFiscalYear(admin, first), await years.createFiscalYear(admin, second)];
  for (const id of yearIds) await years.addYearAccount(admin, id, account.id);
  const books = await db.select().from(s.cashbooks).where(eq(s.cashbooks.accountId, account.id)).orderBy(s.cashbooks.year);
  const plans = await db.select().from(s.financeBoards).where(eq(s.financeBoards.accountId, account.id));
  await db.insert(s.financePlanItems).values(plans.flatMap((plan) => [
    { financeBoardId: plan.id, kind: "expense" as const, haushaltstitel: "1200", title: "Material", plannedAmount: 1_000_000, position: 0 },
    { financeBoardId: plan.id, kind: "income" as const, haushaltstitel: "0100", title: "Beiträge", plannedAmount: 1000, position: 1 },
  ]));
  return { admin, first, yearIds, books };
}
async function applicationBoard(ownerId: number, yearId: number) {
  const id = await createBoardFromTemplate(ownerId, `Anträge ${randomUUID()}`, null, null, { attachmentFields: ["finance_request", "receipts"], fiscalYearId: yearId });
  const [open, lock, paid, expired, rejected, withdrawn, receipts] = await db.insert(s.boardStatuses).values([
    { boardId: id, name: "Offen", position: 0 }, { boardId: id, name: "Angenommen", position: 1, isLockColumn: true, isReceiptTrigger: true }, { boardId: id, name: "Bezahlt", position: 2 },
    { boardId: id, name: "Verfallen", position: 3 }, { boardId: id, name: "Abgelehnt", position: 4, isLockColumn: true }, { boardId: id, name: "Zurückgezogen", position: 5 }, { boardId: id, name: "Quittungen", position: 6 },
  ]).returning();
  const [board] = await db.update(s.boards).set({ completedStatusId: paid.id, expiredStatusId: expired.id, rejectedStatusId: rejected.id, withdrawnStatusId: withdrawn.id, receiptToStatusId: receipts.id }).where(eq(s.boards.id, id)).returning();
  return { board, open, lock, paid, receipts };
}
const addCard = async (boardId: number, statusId: number, position = 0) =>
  (await db.insert(s.cards).values({ boardId, statusId, position, title: `Karte ${position}`, applicant: "", token: randomUUID().replaceAll("-", "").slice(0, 30) }).returning())[0];
const cardOf = async (id: number) => (await db.select().from(s.cards).where(eq(s.cards.id, id)))[0];

test("während des Sperrens wandert keine Karte zurück in eine offene Spalte (Board und API)", async () => {
  const { admin, yearIds } = await twoYears();
  for (const move of [
    (card: s.Card, target: number) => moveCard(admin, card.id, target),
    async (card: s.Card, target: number) => {
      const [board] = await db.select().from(s.boards).where(eq(s.boards.id, card.boardId));
      return updateCardViaApi(admin, board, card, { statusId: target });
    },
  ]) {
    const { board, open, paid } = await applicationBoard(admin.id, yearIds[0]);
    const card = await addCard(board.id, paid.id);
    const outcome = await whileHolding(
      (client) => client.query("select 1 from boards where id=$1 for update", [board.id]),
      () => move(card, open.id) as Promise<unknown>,
      (client) => client.query("update boards set closed_at=now(), closed_by=$2 where id=$1", [board.id, admin.id]),
    );
    const refusal = outcome.error?.message ?? (outcome.value as { ok: boolean; status: number; error: string });
    if (typeof refusal === "string") assert.match(refusal, /inzwischen gesperrt/);
    else { assert.equal(refusal.ok, false); assert.match(JSON.stringify(refusal), /409/); }
    assert.equal((await cardOf(card.id)).statusId, paid.id);
  }
});

test("während des Sperrens entsteht keine Karte und keine erledigte kommt aus dem Archiv zurück", async () => {
  const { admin, yearIds } = await twoYears();
  const { api, close } = await loadServerActions({ archive: "app/intern/board/[id]/archiv/actions.ts" });
  actAs(admin);
  try {
    for (const kind of ["restore", "create"] as const) {
      const { board, paid } = await applicationBoard(admin.id, yearIds[0]);
      const card = await addCard(board.id, paid.id);
      await db.update(s.cards).set({ archivedAt: new Date() }).where(eq(s.cards.id, card.id));
      const outcome = await whileHolding(
        (client) => client.query("select 1 from boards where id=$1 for update", [board.id]),
        () => (kind === "restore" ? api.archive.restoreCardAction(board.id, card.id) : createCardViaApi(admin, board, { title: "Neu", position: 0 })) as Promise<unknown>,
        (client) => client.query("update boards set closed_at=now(), closed_by=$2 where id=$1", [board.id, admin.id]),
      );
      assert.equal(outcome.error, undefined);
      if (kind === "create") assert.match(JSON.stringify(outcome.value), /409.*inzwischen gesperrt/);
      const rows = await db.select().from(s.cards).where(eq(s.cards.boardId, board.id));
      assert.deepEqual(rows.map((row) => [row.id, row.statusId, row.archivedAt != null]), [[card.id, paid.id, true]]);
    }
    // Eine veraltete Archivseite versetzt eine längst wiederhergestellte Karte nicht erneut.
    const { board, open, receipts } = await applicationBoard(admin.id, yearIds[0]);
    const card = await addCard(board.id, receipts.id);
    await api.archive.restoreCardAction(board.id, card.id);
    assert.equal((await cardOf(card.id)).statusId, receipts.id);
    await db.update(s.cards).set({ archivedAt: new Date() }).where(eq(s.cards.id, card.id));
    await api.archive.restoreCardAction(board.id, card.id);
    const restored = await cardOf(card.id);
    assert.deepEqual([restored.statusId, restored.archivedAt], [open.id, null]);
  } finally { actAs(undefined); await close(); }
});

test("Anlegen an einer Wunschposition verklemmt sich nicht mit gleichzeitigem Verschieben", { timeout: 60_000 }, async () => {
  const name = `create-${randomUUID()}`;
  const [owner] = await db.insert(s.users).values({ username: name }).returning();
  const [board] = await db.insert(s.boards).values({ name, ownerId: owner.id }).returning();
  const [open] = await db.insert(s.boardStatuses).values({ boardId: board.id, name: "Offen", position: 0 }).returning();
  const ids: number[] = [];
  for (let position = 0; position < 30; position++) ids.push((await addCard(board.id, open.id, position)).id);
  for (let round = 0; round < 4; round++) {
    await Promise.all(Array.from({ length: 8 }, async (_, index) => {
      if (index % 2) return moveCard(owner, ids[(index * 7 + round) % 30], open.id, index % 4 === 1 ? ids : [...ids].reverse());
      const created = await createCardViaApi(owner, board, { title: `Neu ${round}-${index}`, position: 0 });
      assert.ok(created.ok);
    }));
  }
  const rows = await db.select({ position: s.cards.position }).from(s.cards).where(eq(s.cards.statusId, open.id));
  assert.equal(rows.length, 46);
  assert.deepEqual(rows.map((row) => row.position).sort((a, b) => a - b), rows.map((_, index) => index));
});

test("Übertrag ins Folgejahr: keine Verklemmung mit Verschiebungen, Quittungen landen nicht im alten Board", async () => {
  const { admin, yearIds } = await twoYears();
  const from = await applicationBoard(admin.id, yearIds[0]), to = await applicationBoard(admin.id, yearIds[1]);
  const ids: number[] = [];
  for (let i = 0; i < 30; i++) ids.push((await addCard(from.board.id, from.open.id, i)).id);
  let running = true;
  const outcomes: Awaited<ReturnType<typeof settled>>[] = [];
  const mover = async (seed: number) => {
    for (let i = seed; running; i += 7) { outcomes.push(await settled(moveCard(admin, ids[i % ids.length], i % 2 ? from.open.id : from.receipts.id, [ids[i % ids.length]]))); await pause(5); }
  };
  const movers = [mover(0), mover(3), mover(5)];
  await pause(50);
  const transfer = await settled(years.transferCards(admin, [...ids].reverse(), to.board.id, to.open.id));
  running = false;
  await Promise.all(movers);
  assert.equal(transfer.error, undefined);
  assert.deepEqual(outcomes.filter((outcome) => outcome.error?.cause?.code === "40P01"), []);
  const moved = await db.select().from(s.cards).where(inArray(s.cards.id, ids)).orderBy(s.cards.position);
  assert.ok(moved.every((card) => card.boardId === to.board.id && card.statusId === to.open.id));
  assert.deepEqual(moved.map((card) => card.id), [...ids].reverse());

  // Eine Quittungseinreichung, die auf den Übertrag wartet, darf keine Spalte des alten Boards setzen.
  const locked = await addCard(from.board.id, from.lock.id);
  await db.update(s.cards).set({ lockedAt: new Date(), lockedBy: admin.id }).where(eq(s.cards.id, locked.id));
  const blocker = await addCard(from.board.id, from.lock.id, 1);
  let submission: ReturnType<typeof settled> | undefined;
  const second = await whileHolding(
    (client) => client.query("select 1 from cards where id=$1 for update", [blocker.id]),
    () => years.transferCards(admin, [locked.id, blocker.id], to.board.id, to.lock.id),
    async () => { submission = settled(submitPublicWorkflow(locked.id, "receipt")); await pause(200); },
  );
  assert.equal(second.error, undefined);
  await submission;
  const after = await cardOf(locked.id);
  assert.equal(after.boardId, to.board.id);
  const [column] = await db.select().from(s.boardStatuses).where(eq(s.boardStatuses.id, after.statusId));
  assert.equal(column.boardId, to.board.id);
});

test("wird eine Nachbarkarte gleichzeitig gelöscht, gelingt das Verschieben trotzdem", async () => {
  const { admin, yearIds } = await twoYears();
  const { board, open, paid } = await applicationBoard(admin.id, yearIds[0]);
  const neighbour = await addCard(board.id, open.id, 0), card = await addCard(board.id, paid.id);
  const outcome = await whileHolding(
    async (client) => {
      // Dieselben Schritte wie moveToTrash, hier aber mit noch offener Transaktion.
      const { rows } = await client.query("insert into trash_entries(kind,entity_id,label,deleted_at,expires_at,context) values ('card',$1,'Nachbar',now(),now()+interval '720 hours',$2) returning id", [neighbour.id, JSON.stringify({ boardId: board.id })]);
      await client.query("select set_config('orlina.trash_move',$1,true)", [String(rows[0].id)]);
      await client.query("update cards set deleted_at=now() where id=$1", [neighbour.id]);
    },
    () => moveCard(admin, card.id, open.id, [card.id, neighbour.id]),
  );
  assert.equal(outcome.error, undefined);
  assert.equal((await cardOf(card.id)).statusId, open.id);
  assert.equal((await cardOf(neighbour.id)).position, 0);
});

test("eine Korrektur während des Kassenbuchübertrags reißt die Korrekturkette nicht auseinander", async () => {
  const { admin, books, first } = await twoYears();
  const post = (bookingDate: string | null) => db.insert(s.cashbookEntries).values({ cashbookId: books[0].id, creatorId: admin.id, state: "posted" as const, role: "speaker" as const, authorizedAt: new Date(), bookingDate, data: payment }).returning();
  const [anchor] = await post(`${first}-01-02`), [entry] = await post(null);
  let correction: ReturnType<typeof settled> | undefined;
  // Beide Bücher vergeben eigene Nummern; die Nummer des verschobenen Vorgangs ist im Folgejahr noch frei.
  const move = await whileHolding(
    (client) => client.query("select 1 from cashbook_entries where id=$1 for update", [anchor.id]),
    () => years.moveCashbookEntries(admin, [entry.id], books[1].id),
    async () => { correction = settled(correctCashbookEntry(admin, entry.id, entry.revision, { ...payment, amount: 700 }, "Tippfehler", "BESTÄTIGEN")); await pause(200); },
  );
  assert.equal(move.error, undefined);
  assert.match((await correction!).error!.message, /neu laden/);
  const rows = await db.select().from(s.cashbookEntries).where(inArray(s.cashbookEntries.cashbookId, books.map((book) => book.id)));
  assert.deepEqual(rows.map((row) => [row.id, row.cashbookId]).sort(), [[anchor.id, books[0].id], [entry.id, books[1].id]].sort());
  assert.equal(cashbookBalance(null, rows.filter((row) => row.cashbookId === books[1].id)).balance, -1000);
});

test("eine korrigierte Einnahme hat ihren Buchungsbeleg sofort", async () => {
  const { admin, books, first } = await twoYears();
  const raw = { ...payment, budgetTitle: "0100", amount: 5000, holder: "Mitglied", purpose: "Beitrag" };
  const id = await postCashbookIncome(admin, books[0].id, raw, `${first}-02-03`, "BESTÄTIGEN");
  const [original] = await db.select().from(s.cashbookEntries).where(eq(s.cashbookEntries.id, id));
  const corrected = await correctCashbookEntry(admin, id, original.revision, { ...raw, amount: 6000 }, "Tippfehler", "BESTÄTIGEN");
  assert.equal((await cashbookDocumentState(corrected)).files.length, 1);
});

test("die Zugriffsstufe offener Sitzungen entspricht der Einzelprüfung", async () => {
  const [owner, reader, writer] = await db.insert(s.users).values(["o", "r", "w"].map((name) => ({ username: `meet-${name}-${randomUUID()}`, role: "user" as const }))).returning();
  const areas = await db.insert(s.meetingAreas).values(["A", "B"].map((name) => ({ name, ownerId: owner.id }))).returning();
  await db.insert(s.meetingAreaAccess).values([{ areaId: areas[0].id, userId: reader.id, accessLevel: "read" as const }, { areaId: areas[0].id, userId: writer.id, accessLevel: "write" as const }, { areaId: areas[1].id, userId: writer.id, accessLevel: "read" as const }]);
  await db.insert(s.meetings).values(areas.flatMap((area) => (["planning", "closed"] as const).map((state) => ({ areaId: area.id, title: state, committee: area.name, ownerId: owner.id, state }))));
  for (const [person, expected] of [[owner, 2], [reader, 1], [writer, 2]] as const) {
    const open = await openMeetings(person);
    assert.equal(open.length, expected);
    for (const meeting of open) { assert.equal(meeting.state, "planning"); assert.equal(meeting.accessLevel, await meetingAccessLevel(person, meeting)); }
  }
});

test("der Start wartet auf eine noch nicht erreichbare Datenbank und gibt nach der Frist auf", { timeout: 60_000 }, async () => {
  const target = new URL(process.env.DATABASE_URL!);
  const probe = createServer().listen(0, "127.0.0.1");
  await new Promise((resolve) => probe.once("listening", resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise((resolve) => probe.close(resolve));
  const url = new URL(target);
  url.hostname = "127.0.0.1"; url.port = String(port);
  const script = (limit: number) => promisify(execFile)(process.execPath, ["--import", "tsx", "tests/helpers/wait-for-database.ts", String(limit)], { env: { ...process.env, DATABASE_URL: url.href } });
  await assert.rejects(script(600), /ECONNREFUSED/);
  const waiting = script(30_000);
  // Erst erreichbar machen, wenn der Prozess den Fehlversuch gemeldet hat; eine feste Pause reicht unter Last nicht.
  await new Promise((resolve) => waiting.child.stderr!.once("data", resolve));
  const proxy = createServer((socket) => {
    const upstream = connect(Number(target.port || 5432), target.hostname);
    socket.pipe(upstream).pipe(socket);
    for (const side of [socket, upstream]) side.on("error", () => { socket.destroy(); upstream.destroy(); });
  }).listen(port, "127.0.0.1");
  try {
    const { stdout, stderr } = await waiting;
    assert.match(stdout, /bereit/);
    assert.match(stderr, /noch nicht erreichbar/);
  } finally { proxy.close(); }
});

test("wird eine Karte während des Verschiebens gebucht, antwortet die API mit 409 statt mit einem Serverfehler", async () => {
  const { admin, first, yearIds, books } = await twoYears();
  const { board, open } = await applicationBoard(admin.id, yearIds[0]);
  const card = await addCard(board.id, open.id);
  const outcome = await whileHolding(
    (client) => client.query("select 1 from boards where id=$1 for update", [board.id]),
    () => updateCardViaApi(admin, board, card, { statusId: board.expiredStatusId! }),
    (client) => client.query("insert into cashbook_entries(cashbook_id,creator_id,state,role,authorized_at,booking_date,data) values ($1,$2,'posted','speaker',now(),$3,$4)", [books[0].id, admin.id, `${first}-02-01`, JSON.stringify({ ...payment, cardId: card.id, business: false })]),
  );
  assert.ok("value" in outcome, String((outcome as { error?: Error }).error));
  assert.equal(outcome.value!.ok, false);
  assert.equal((outcome.value as { status: number }).status, 409);
  assert.equal((await cardOf(card.id)).statusId, open.id);
});
