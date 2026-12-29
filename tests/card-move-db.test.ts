// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { asc, eq } from "drizzle-orm";
import { db, pool } from "../lib/db";
import * as s from "../lib/db/schema";
import { actAs, loadServerActions } from "./helpers/server-actions";

after(() => pool.end());

async function fixture() {
  assert.match(new URL(process.env.DATABASE_URL!).pathname, /^\/orlina_workflows_test_/);
  const name = `move-${randomUUID()}`;
  const [owner, writer] = await db.insert(s.users).values([{ username: `${name}-o` }, { username: `${name}-w` }]).returning();
  const [board] = await db.insert(s.boards).values({ name, ownerId: owner.id }).returning();
  await db.insert(s.boardAccess).values({ boardId: board.id, userId: writer.id, accessLevel: "write" });
  const [open, middle, end] = await db.insert(s.boardStatuses).values(["Eingang", "Mitte", "Ende"].map((label, position) => ({ boardId: board.id, name: label, position }))).returning();
  const cards = (count: number, statusId: number) => db.insert(s.cards).values(Array.from({ length: count }, (_, position) => ({ boardId: board.id, statusId, title: `K${position}`, applicant: "", token: randomUUID(), position }))).returning();
  return { writer, board, open, middle, end, cards };
}
const statusLog = (cardId: number) => db.select({ detail: s.cardActivity.detail }).from(s.cardActivity).where(eq(s.cardActivity.cardId, cardId)).orderBy(asc(s.cardActivity.id));

test("viele parallele Umzüge und Sortierungen enden ohne Stillstand und ohne Deadlock", { timeout: 60_000 }, async () => {
  const f = await fixture();
  const { api, close } = await loadServerActions({ board: "app/intern/board/actions.ts", card: "app/intern/card/[id]/actions.ts" });
  try {
    actAs(f.writer);
    const cards = await f.cards(24, f.open.id);
    // Mehr gleichzeitige Transaktionen als Verbindungen im Pool: Jede braucht für die
    // Rechteprüfung eine zweite Verbindung und wartete früher endlos darauf.
    await Promise.all(cards.map((card) => api.board.moveCardAction(card.id, f.middle.id, [card.id])));
    assert.equal((await db.select().from(s.cards).where(eq(s.cards.statusId, f.middle.id))).length, 24);
    // Gegenläufige Sortierungen derselben Spalte.
    const ids = cards.map((card) => card.id);
    await Promise.all(Array.from({ length: 12 }, (_, i) => api.board.moveCardAction(ids[i], f.middle.id, i % 2 ? ids : [...ids].reverse())));
    const rows = await db.select().from(s.cards).where(eq(s.cards.statusId, f.middle.id)).orderBy(asc(s.cards.position));
    assert.deepEqual(rows.map((row) => row.position), ids.map((_, i) => i), "Positionen bleiben lückenlos und eindeutig");
  } finally { actAs(undefined); await close(); }
});

test("parallele Statuswechsel an der Karte schreiben eine widerspruchsfreie Historie", async () => {
  const f = await fixture();
  const { api, close } = await loadServerActions({ card: "app/intern/card/[id]/actions.ts" });
  try {
    actAs(f.writer);
    const [card] = await f.cards(1, f.open.id);
    await Promise.all([f.middle.id, f.end.id, f.middle.id].map((id) => api.card.setCardStatusAction(card.id, id)));
    let previous = "Eingang";
    for (const { detail } of await statusLog(card.id)) {
      const [from, to] = detail!.split(" → ");
      assert.equal(from, previous); assert.notEqual(to, from);
      previous = to;
    }
    const [now] = await db.select().from(s.cards).where(eq(s.cards.id, card.id));
    assert.equal(now.statusId, { Mitte: f.middle.id, Ende: f.end.id }[previous]);
  } finally { actAs(undefined); await close(); }
});

test("eine verschobene Karte kommt ans Spaltenende und eine inzwischen weggeräumte wird wieder sichtbar", async () => {
  const f = await fixture();
  const { api, close } = await loadServerActions({ board: "app/intern/board/actions.ts", card: "app/intern/card/[id]/actions.ts", rest: "lib/api-cards.ts" });
  try {
    actAs(f.writer);
    const target = await f.cards(3, f.middle.id);
    const [a, b, c] = await f.cards(3, f.open.id);
    await db.update(s.cards).set({ archivedAt: new Date() }).where(eq(s.cards.boardId, f.board.id));
    await db.update(s.cards).set({ archivedAt: null }).where(eq(s.cards.statusId, f.middle.id));
    await api.board.moveCardAction(a.id, f.middle.id, []);
    await api.card.setCardStatusAction(b.id, f.middle.id);
    const [fresh] = await db.select().from(s.cards).where(eq(s.cards.id, c.id));
    assert.equal((await api.rest.updateCardViaApi(f.writer, f.board, fresh, { statusId: f.middle.id })).ok, true);
    const rows = await db.select().from(s.cards).where(eq(s.cards.statusId, f.middle.id)).orderBy(asc(s.cards.position));
    assert.deepEqual(rows.map((row) => row.id), [...target, a, b, c].map((row) => row.id));
    assert.ok(rows.every((row) => row.archivedAt === null));
    assert.deepEqual((await statusLog(c.id)).map((row) => row.detail), ["Eingang → Mitte"]);
  } finally { actAs(undefined); await close(); }
});

test("Bescheid und frühere Fassungen lassen sich weder hochladen noch einzeln löschen", async () => {
  const f = await fixture();
  const { api, close } = await loadServerActions({ card: "app/intern/card/[id]/actions.ts" });
  try {
    actAs(f.writer);
    const [card] = await f.cards(1, f.open.id);
    for (const kind of ["decision", "previous_version", "receipt"]) {
      const form = new FormData(); form.set("file", new File([Buffer.from("%PDF-1.4")], "A-1_Antragsannahme.pdf", { type: "application/pdf" }));
      const result = await api.card.uploadAttachmentAction(card.id, kind, {}, form);
      assert.match(result.error, /kann keine Datei hochgeladen werden/);
    }
    assert.equal((await db.select().from(s.attachments).where(eq(s.attachments.cardId, card.id))).length, 0);
    const [decision] = await db.insert(s.attachments).values({ cardId: card.id, kind: "decision", filename: "Bescheid.pdf", path: "synthetic/none.pdf", mime: "application/pdf", size: 1 }).returning();
    await api.card.deleteAttachmentAction(card.id, decision.id);
    assert.equal((await db.select().from(s.attachments).where(eq(s.attachments.id, decision.id))).length, 1);
  } finally { actAs(undefined); await close(); }
});

test("ausgelastete Nextcloud-Übertragungen halten Karten ohne Archivauftrag nicht auf", { timeout: 9_000 }, async () => {
  const { archiveAfterCommit } = await import("../lib/archive");
  const { withDeliverySlot } = await import("../lib/nextcloud-delivery");
  const f = await fixture();
  const [card] = await f.cards(1, f.open.id);
  let release = () => {};
  const hanging = new Promise<void>((resolve) => { release = resolve; });
  const slots = Array.from({ length: 3 }, () => withDeliverySlot(() => hanging));
  // Mit belegtem Platz wartete jeder Umzug volle zehn Sekunden; der Test bricht vorher ab.
  try { await archiveAfterCommit(card.id); } finally { release(); await Promise.all(slots); }
});
