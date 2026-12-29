// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
// Befunde D1 bis D14 der zweiten Prüfung vom 29.12.2026 (docs/AUDIT_2026-12-29_ZWEITE_PRUEFUNG.md): Sitzungen, Papierkorb, Sortierung.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { db, pool } from "../lib/db";
import * as s from "../lib/db/schema";
import { updateCardViaApi } from "../lib/api-cards";
import { byText } from "../lib/db/sort";
import { sweepDoneColumns } from "../lib/done-archive";
import { cardActivityDisplay } from "../lib/card-activity-display";
import { visibleActivityDetail } from "../lib/card-field-projection";
import * as access from "../lib/meetings/access";
import { cardMeetingInfo, linkCardMeeting } from "../lib/meetings/card-links";
import { financeCandidates, markFinanceTopic, planFinanceCard, saveFinanceConfiguration } from "../lib/meetings/finance";
import { projectFinanceTopics } from "../lib/meetings/finance-projection";
import * as service from "../lib/meetings/service";
import { listResolutions, parseResolutionFilters } from "../lib/resolutions/query";
import { moveToTrash, restoreTrashEntry } from "../lib/trash";
import { actAs, loadServerActions } from "./helpers/server-actions";

const values = { title: "TOP", description: "", motion: "", presenter: "", kind: "discussion", durationMinutes: 10, confidential: false, state: "scheduled", outcome: "", section: "public" };
let admin: s.User, owner: s.User;
const token = () => randomUUID().replaceAll("-", "").slice(0, 30);

before(async () => {
  assert.match(new URL(process.env.DATABASE_URL!).pathname, /^\/orlina_workflows_test_/);
  const name = randomUUID();
  [admin, owner] = await db.insert(s.users).values([{ username: `second-a-${name}`, role: "admin" as const }, { username: `second-o-${name}` }]).returning();
});
after(() => pool.end());

const meetingInput = (areaId: number, startsAt = "2030-05-10T18:00", state = "planning") => ({ areaId, title: "Sitzung", startsAt, submissionDeadline: "", location: "", chair: "", state });
const area = () => service.saveArea(owner, null, `Bereich ${randomUUID()}`, "");
const meeting = (areaId: number, startsAt?: string) => service.saveMeeting(owner, null, meetingInput(areaId, startsAt));
const rev = async (id: number) => (await access.requireMeeting(owner, id)).revision;
const topic = async (id: number) => (await db.select().from(s.meetingTopics).where(eq(s.meetingTopics.id, id)))[0];
const cardOf = async (id: number) => (await db.select().from(s.cards).where(eq(s.cards.id, id)))[0];
const financeTopic = async (meetingId: number, cardId: number) => (await db.select().from(s.meetingTopics).where(and(eq(s.meetingTopics.meetingId, meetingId), eq(s.meetingTopics.financeCardId, cardId), eq(s.meetingTopics.transferred, false))))[0];
const entryOf = async (kind: string, id: number) => (await pool.query("select id from trash_entries where kind=$1 and entity_id=$2 and state='trashed'", [kind, id])).rows[0].id as number;
const restore = async (kind: string, id: number) => restoreTrashEntry(admin, await entryOf(kind, id), "WIEDERHERSTELLEN");
const link = async (cardId: number, meetingId: number | null) => linkCardMeeting(owner, cardId, meetingId, (await cardMeetingInfo(owner, cardId)).revision);

async function applicationBoard() {
  const [board] = await db.insert(s.boards).values({ name: `Anträge ${randomUUID()}`, ownerId: owner.id, isApplicationBoard: true }).returning();
  const [open, planned, other] = await db.insert(s.boardStatuses).values(["Offen", "Geplant", "Andere"].map((name, position) => ({ boardId: board.id, name, position }))).returning();
  await db.insert(s.boardCardFields).values({ boardId: board.id, fieldKey: "meeting", visible: true }).onConflictDoUpdate({ target: [s.boardCardFields.boardId, s.boardCardFields.fieldKey], set: { visible: true } });
  const card = async (statusId = open.id) => (await db.insert(s.cards).values({ boardId: board.id, statusId, title: "Antrag", applicant: "", token: token() }).returning())[0];
  return { board, open, planned, other, card };
}

test("D1: der Kartenverlauf benennt Sitzung, Fassung, Bescheid, Beträge, Rückzug und Papierkorb", () => {
  for (const [type, title] of [["amendment", "Neue Antragsfassung eingereicht"], ["withdrawn", "Antrag zurückgezogen"], ["decision", "Antragsbescheid geändert"], ["approved_amounts", "Genehmigte Beträge geändert"], ["card_trashed", "Karte in den Papierkorb verschoben"], ["card_restored", "Karte aus dem Papierkorb wiederhergestellt"]]) {
    const detail = visibleActivityDetail({ type, detail: "Private Begründung" }, new Set(), true);
    assert.doesNotMatch(detail!, /Private/);
    assert.deepEqual(cardActivityDisplay(type, detail), { title, detail: "", planning: null });
  }
  const event = { type: "meeting", detail: "Sitzung verknüpft: Mai" };
  assert.deepEqual(cardActivityDisplay("meeting", visibleActivityDetail(event, new Set(["meeting"]))), { title: "Sitzung geändert", detail: "Sitzung verknüpft", planning: null }, "den Titel sieht nur, wer die Sitzung lesen darf");
  assert.equal(visibleActivityDetail(event, new Set()), null, "ausgeblendetes Feld bleibt verborgen");
});

test("D2: das Sitzungsdatum der Karte folgt einer Terminverschiebung", async () => {
  const f = await applicationBoard(), areaId = await area(), id = await meeting(areaId);
  const [linked, manual, locked] = [await f.card(), await f.card(), await f.card()];
  for (const card of [linked, manual, locked]) await link(card.id, id);
  assert.equal((await cardOf(linked.id)).meeting, "2030-05-10");
  await db.update(s.cards).set({ meeting: "2030-01-01" }).where(eq(s.cards.id, manual.id));
  await db.update(s.cards).set({ lockedAt: new Date() }).where(eq(s.cards.id, locked.id));
  await service.saveMeeting(owner, id, meetingInput(areaId, "2030-06-20T00:30"), await rev(id));
  assert.equal((await cardOf(linked.id)).meeting, "2030-06-20");
  assert.equal((await cardOf(manual.id)).meeting, "2030-01-01", "abweichendes Datum bleibt");
  assert.equal((await cardOf(locked.id)).meeting, "2030-05-10", "gesperrte Karte bleibt");
});

test("D3/D4: Sitzungsauswahl plant vertagte Anträge ein, erneutes Einplanen geht auch ohne Finanzboard des Bereichs", async () => {
  const f = await applicationBoard(), first = await meeting(await area()), second = await meeting(await area());
  const card = await f.card();
  await link(card.id, first);
  const item = await financeTopic(first, card.id);
  await service.setTopicStatus(owner, item.id, "deferred", await rev(first));
  await service.setTopicStatus(owner, item.id, "scheduled", await rev(first));
  assert.equal((await topic(item.id)).state, "scheduled", "Bereich ohne Antragsboard");
  assert.equal((await cardOf(card.id)).statusId, f.open.id, "ohne Zielspalte kein Spaltenwechsel");
  await service.setTopicStatus(owner, item.id, "deferred", await rev(first));
  await link(card.id, second);
  assert.equal((await financeTopic(second, card.id)).state, "scheduled");
  await service.setTopicStatus(owner, (await financeTopic(second, card.id)).id, "deferred", await rev(second));
  await link(card.id, second);
  assert.equal((await financeTopic(second, card.id)).state, "scheduled", "vertagter TOP derselben Sitzung wird wieder eingeplant");
});

test("D6: ein Finanzantrag steht nur auf einer offenen Tagesordnung", async () => {
  const f = await applicationBoard(), areaId = await area();
  await saveFinanceConfiguration(owner, areaId, f.board.id, [], f.planned.id);
  const [a, b] = [await meeting(areaId), await meeting(areaId, "2030-07-01T18:00")];
  const roots = [];
  for (const id of [a, b]) { const root = await service.createTopic(owner, id, { ...values, title: "Finanzanträge" }); await markFinanceTopic(owner, root, true, await rev(id)); roots.push(root); }
  const card = await f.card();
  const inA = await planFinanceCard(owner, roots[0], card.id, await rev(a));
  const before = await rev(a);
  const inB = await planFinanceCard(owner, roots[1], card.id, await rev(b));
  assert.equal((await topic(inA)).state, "withdrawn");
  assert.ok(await rev(a) > before, "die andere Sitzung erhält eine neue Revision");
  assert.equal((await cardMeetingInfo(owner, card.id)).id, b);
  // Zurück in die erste Sitzung über die Statusauswahl.
  await service.setTopicStatus(owner, inA, "scheduled", await rev(a));
  assert.deepEqual([(await topic(inA)).state, (await topic(inB)).state], ["scheduled", "withdrawn"]);
  assert.equal((await cardOf(card.id)).meeting, "2030-05-10");
});

test("D5: wird die weitergegebene Kopie gelöscht, ist die Quelle wieder sichtbar und erneut weitergebbar", async () => {
  const areaId = await area(), [a, b, c] = [await meeting(areaId), await meeting(areaId), await meeting(areaId)];
  const root = await service.createTopic(owner, a, values);
  const copy = await service.transferTopic(owner, root, b, true);
  assert.deepEqual([(await topic(root)).transferred, (await topic(root)).hiddenAfterTransfer], [true, true]);
  await service.deleteTopic(owner, copy);
  assert.deepEqual([(await topic(root)).transferred, (await topic(root)).hiddenAfterTransfer], [false, false]);
  await restore("topic", copy);
  assert.deepEqual([(await topic(root)).transferred, (await topic(root)).hiddenAfterTransfer], [true, true], "nach der Wiederherstellung gilt wieder die Kopie");
  // Ebenso beim Löschen der ganzen Zielsitzung.
  await service.deleteMeeting(owner, b);
  assert.equal((await topic(root)).transferred, false);
  const again = await service.transferTopic(owner, root, c, true);
  await restore("meeting", b);
  assert.equal((await topic(root)).transferred, true);
  // Eine bereits weitergewanderte Kopie macht die ursprüngliche Quelle nicht wieder aktiv.
  await db.update(s.meetingTopics).set({ state: "scheduled" }).where(eq(s.meetingTopics.id, again));
  await service.transferTopic(owner, again, a, true);
  await service.deleteTopic(owner, copy);
  assert.equal((await topic(root)).transferred, true);
});

test("D14: eine wiederhergestellte Sitzung bringt keine doppelt aktiven Themen und Anträge zurück", async () => {
  const f = await applicationBoard(), areaId = await area(), [a, b] = [await meeting(areaId), await meeting(areaId)];
  const personal = await service.createTopic(owner, null, { ...values, title: "Eigenes Thema" });
  const first = await service.transferTopic(owner, personal, a, true);
  const card = await f.card();
  await link(card.id, a);
  const item = await financeTopic(a, card.id);
  await service.deleteMeeting(owner, a);
  const second = await service.transferTopic(owner, personal, b, true);
  await link(card.id, b);
  await restore("meeting", a);
  assert.deepEqual([(await topic(first)).state, (await topic(second)).state], ["deferred", "proposed"]);
  assert.deepEqual([(await topic(item.id)).state, (await financeTopic(b, card.id)).state], ["withdrawn", "scheduled"]);
  // Ohne Kollision bleibt der Stand unverändert.
  await service.deleteMeeting(owner, b); await restore("meeting", b);
  assert.deepEqual([(await topic(second)).state, (await financeTopic(b, card.id)).state], ["proposed", "scheduled"]);
});

test("D7/D9: gelöschte Spalten verschwinden aus Sitzungsbereichen, auch aus denen im Papierkorb", async () => {
  const f = await applicationBoard(), [live, trashed] = [await area(), await area()];
  await saveFinanceConfiguration(owner, live, f.board.id, [f.other.id], f.planned.id);
  await saveFinanceConfiguration(owner, trashed, f.board.id, [f.other.id, f.open.id], f.other.id);
  const [overview] = await db.insert(s.financeBoards).values({ name: `Übersicht ${randomUUID()}`, ownerId: owner.id }).returning();
  await db.insert(s.financeBoardSources).values({ financeBoardId: overview.id, boardId: f.board.id, expiredStatusId: f.other.id });
  const id = await meeting(live), root = await service.createTopic(owner, id, values);
  await markFinanceTopic(owner, root, true, await rev(id));
  await f.card();
  const areaName = (await db.select().from(s.meetingAreas).where(eq(s.meetingAreas.id, trashed)))[0].name;
  await moveToTrash(owner, "meeting_area", trashed, "LÖSCHEN", { areaName });
  await moveToTrash(admin, "finance", overview.id, "LÖSCHEN", { financeName: overview.name });
  assert.equal((await financeCandidates(owner, root)).length, 0);
  const { api, close } = await loadServerActions({ board: "app/intern/board/[id]/einstellungen/actions.ts" });
  try {
    actAs(owner);
    assert.deepEqual(await api.board.deleteStatusAction(f.board.id, f.other.id), { success: "Spalte gelöscht." });
    assert.deepEqual(await api.board.renameBoardAction(f.board.id, {}, Object.assign(new FormData(), {})), { error: "Name erforderlich." });
    const blank = new FormData(); blank.set("name", " \u200b\t ");
    assert.deepEqual(await api.board.renameBoardAction(f.board.id, {}, blank), { error: "Name erforderlich." }, "D12");
  } finally { actAs(undefined); await close(); }
  assert.equal((await financeCandidates(owner, root)).length, 1, "ohne Quellspalten werden alle Karten angeboten");
  const rows = await db.select().from(s.meetingAreas).where(inArray(s.meetingAreas.id, [live, trashed])).orderBy(s.meetingAreas.id);
  assert.deepEqual(rows.map((row) => [row.financeSourceStatusIds, row.financeTargetStatusId]), [[[], null], [[f.open.id], null]], "ohne letzte Quellspalte entfällt auch der Statuswechsel, sonst träfe er plötzlich alle Spalten");
  await assert.rejects(db.update(s.meetingAreas).set({ financeTargetStatusId: f.open.id }).where(eq(s.meetingAreas.id, trashed)), "andere Änderungen im Papierkorb bleiben gesperrt");
  await assert.rejects(db.update(s.meetingAreas).set({ financeSourceStatusIds: [] }).where(eq(s.meetingAreas.id, trashed)), "vorhandene Spalten lassen sich dort nicht entfernen");
  await restore("meeting_area", trashed);
});

test("D8: ein wiederhergestellter Umfragebereich bleibt aus, wenn seinem Board ein Pflichtfeld fehlt", async () => {
  const f = await applicationBoard();
  const areaRow = async (name: string) => (await db.insert(s.feedbackAreas).values({ name: `${name} ${randomUUID()}`, enabled: true, targetBoardId: f.board.id, targetStatusId: f.open.id }).returning())[0];
  const notes = (visible: boolean) => db.insert(s.boardCardFields).values({ boardId: f.board.id, fieldKey: "notes", visible }).onConflictDoUpdate({ target: [s.boardCardFields.boardId, s.boardCardFields.fieldKey], set: { visible } });
  for (const key of ["applicant", "submitter_email", "event_date", "requested_amount"]) await db.insert(s.boardCardFields).values({ boardId: f.board.id, fieldKey: key, visible: true }).onConflictDoUpdate({ target: [s.boardCardFields.boardId, s.boardCardFields.fieldKey], set: { visible: true } });
  await notes(true);
  const [complete, incomplete] = [await areaRow("Vollständig"), await areaRow("Unvollständig")];
  for (const row of [complete, incomplete]) await moveToTrash(admin, "feedback", row.id, "LÖSCHEN");
  await restore("feedback", complete.id);
  await notes(false);
  await restore("feedback", incomplete.id);
  const enabled = async (id: number) => (await db.select().from(s.feedbackAreas).where(eq(s.feedbackAreas.id, id)))[0].enabled;
  assert.deepEqual([await enabled(complete.id), await enabled(incomplete.id)], [true, false]);
  await db.update(s.feedbackAreas).set({ enabled: false }).where(eq(s.feedbackAreas.targetBoardId, f.board.id));
});

test("D10/D11: Beschlüsse sortieren nach Nummer und mit Umlauten nach deutschen Regeln", async () => {
  const [register] = await db.insert(s.resolutionRegisters).values({ name: `Register ${randomUUID()}` }).returning();
  await db.insert(s.resolutions).values([["B-100", "Zebra"], ["B-9", "Änderung der Geschäftsordnung"], ["B-10", "apfel"], ["B-0011", "Öffentlichkeitsarbeit"]].map(([number, title]) => ({ registerId: register.id, number, title, body: "Text" })));
  const list = async (sort: string) => (await listResolutions({ kind: "register", registerIds: [register.id] } as never, parseResolutionFilters({ sort, status: "all" }, [register.id]))).rows;
  assert.deepEqual((await list("number_asc")).map((row) => row.number), ["B-9", "B-10", "B-0011", "B-100"]);
  assert.deepEqual((await list("number_desc")).map((row) => row.number), ["B-100", "B-0011", "B-10", "B-9"]);
  assert.deepEqual((await list("title_asc")).map((row) => row.title), ["Änderung der Geschäftsordnung", "apfel", "Öffentlichkeitsarbeit", "Zebra"]);
  assert.equal((await db.select().from(s.users).orderBy(byText(s.users.username)).limit(1)).length, 1);
});

test("D13: eine per API in der Done-Spalte wiederhergestellte Karte wird später wieder archiviert", async () => {
  const [board] = await db.insert(s.boards).values({ name: `Done ${randomUUID()}`, ownerId: owner.id, doneSweepTime: "18:00" }).returning();
  const [open, done] = await db.insert(s.boardStatuses).values([{ boardId: board.id, name: "Offen", position: 0 }, { boardId: board.id, name: "Fertig", position: 1 }]).returning();
  const [live] = await db.update(s.boards).set({ doneStatusId: done.id }).where(eq(s.boards.id, board.id)).returning();
  const old = new Date(Date.now() - 5 * 86_400_000);
  const [card] = await db.insert(s.cards).values({ boardId: board.id, statusId: done.id, title: "K", applicant: "", token: token(), doneSince: old, archivedAt: old }).returning();
  const result = await updateCardViaApi(owner, live, card, { archived: false });
  assert.equal(result.ok, true);
  await sweepDoneColumns();
  assert.equal((await cardOf(card.id)).archivedAt, null, "nicht sofort wieder weggeräumt");
  await sweepDoneColumns(new Date(Date.now() + 2 * 86_400_000));
  assert.ok((await cardOf(card.id)).archivedAt, "nach dem nächsten Lauf wieder archiviert");
  const [elsewhere] = await db.insert(s.cards).values({ boardId: board.id, statusId: open.id, title: "K2", applicant: "", token: token(), archivedAt: old }).returning();
  await updateCardViaApi(owner, live, elsewhere, { archived: false });
  assert.equal((await cardOf(elsewhere.id)).doneSince, null);
});

test("F3: Finanz-TOPs nennen Konto und Haushaltstitel aus der Einplanung", async () => {
  const f = await applicationBoard(), [planned, open] = [await f.card(), await f.card()];
  await db.update(s.boards).set({ legacyFinanceFields: false }).where(eq(s.boards.id, f.board.id));
  const [a, b] = await db.insert(s.accounts).values(["A", "B"].map((name) => ({ name: `Konto ${name} ${randomUUID()}` }))).returning();
  await db.insert(s.cardBudgetPlans).values({ cardId: planned.id, allocations: [{ amount: 100, budgetTitle: "1200", accountId: a.id }, { amount: 200, budgetTitle: "1300", accountId: b.id }, { amount: 300, budgetTitle: "1200", accountId: a.id }] });
  const topics = [planned, open].map((card) => ({ title: "", isFinanceItem: true, financeCardId: card.id }));
  const [first, second] = await projectFinanceTopics(owner, topics);
  assert.deepEqual([first.financeDetails?.account, first.financeDetails?.budgetTitle], [`${a.name}, ${b.name}`, "1200, 1300"]);
  assert.deepEqual([second.financeDetails?.account, second.financeDetails?.budgetTitle], ["—", "—"], "noch nichts eingeplant ist nicht „Nicht freigegeben“");
  const [stranger] = await db.insert(s.users).values({ username: randomUUID() }).returning();
  assert.equal((await projectFinanceTopics(stranger, topics))[0].financeDetails, undefined, "ohne Boardzugriff bleibt alles verborgen");
});

/** Zwei Sitzungen eines Bereichs mit je einem Finanzanträge-TOP; der vertagte Antrag aus der ersten ist in der zweiten vorgeschlagen. */
async function transferredApplication() {
  const f = await applicationBoard(), areaId = await area();
  await saveFinanceConfiguration(owner, areaId, f.board.id, [], f.planned.id);
  const first = await meeting(areaId), second = await meeting(areaId, "2030-07-01T18:00");
  const roots: number[] = [];
  for (const id of [first, second]) {
    const root = await service.createTopic(owner, id, { ...values, title: "Finanzanträge" });
    await markFinanceTopic(owner, root, true, await rev(id));
    roots.push(root);
  }
  const card = await f.card(), source = await planFinanceCard(owner, roots[0], card.id, await rev(first));
  await service.setTopicStatus(owner, source, "deferred", await rev(first));
  return { f, first, second, card, source, copy: await service.transferTopic(owner, source, second, true) };
}

test("G5: ein nur vorgeschlagener Finanzantrag kommt aus dem Papierkorb als Vorschlag zurück", async () => {
  for (const kind of ["topic", "meeting"] as const) {
    const { second, copy, source } = await transferredApplication();
    assert.equal((await topic(copy)).state, "proposed");
    if (kind === "topic") await service.deleteTopic(owner, copy); else await service.deleteMeeting(owner, second);
    await restore(kind, kind === "topic" ? copy : second);
    assert.equal((await topic(copy)).state, "proposed", kind);
    assert.equal((await topic(source)).transferred, true, kind);
  }
});

test("G5: ein TOP ohne persönlichen Ursprung kommt vertagt zurück, wenn er inzwischen erneut übernommen wurde", async () => {
  const areaId = await area(), [a, b, c] = [await meeting(areaId), await meeting(areaId), await meeting(areaId)];
  const root = await service.createTopic(owner, a, values), copy = await service.transferTopic(owner, root, b, true);
  await service.deleteTopic(owner, copy);
  const again = await service.transferTopic(owner, root, c, true);
  await restore("topic", copy);
  assert.deepEqual([(await topic(copy)).state, (await topic(again)).state], ["deferred", "proposed"]);
});

test("G6: die Sitzungsauswahl an der Karte zieht den Antrag auch ohne Spaltenwechsel aus anderen Sitzungen zurück", async () => {
  const { card, copy } = await transferredApplication();
  const elsewhere = await meeting(await area(), "2030-08-01T18:00");
  await link(card.id, elsewhere);
  assert.equal((await topic(copy)).state, "withdrawn");
  assert.equal((await financeTopic(elsewhere, card.id)).state, "scheduled");
  assert.equal((await cardMeetingInfo(owner, card.id)).id, elsewhere);
});
