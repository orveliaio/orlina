// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
// Live-Meldungen nennen nur grobe Bereiche; offene Seiten laden nur bei Änderungen neu, die sie betreffen.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { subscribeAppChanges } from "../lib/app-realtime";
import { db, pool } from "../lib/db";
import * as s from "../lib/db/schema";
import { LIVE_TOPICS, pageShows, parseLiveChange, type LiveChange } from "../lib/live-topics";
import { appChangeSSE } from "../lib/sse";

after(async () => { await pool.end(); setImmediate(() => process.exit()); });

test("unbekannte oder leere Meldungen gelten für alle Seiten", () => {
  for (const data of ["", "change", "cards,neu", undefined, null, 5]) assert.deepEqual(parseLiveChange(data), ["all"]);
  assert.deepEqual(parseLiveChange("cards,mail,cards"), ["cards", "mail"]);
  for (const path of ["/intern", "/intern/boards", "/intern/konto", "/admin", "/finanzen/3", "/vorlagen/boards"]) assert.ok(pageShows(path, ["all"]), path);
});

test("Seiten laden bei den Bereichen neu, die sie zeigen", () => {
  const shows = (path: string) => LIVE_TOPICS.filter((topic) => pageShows(path, [topic])).join(" ");
  assert.equal(shows("/intern"), "cards meetings resolutions roadmaps");
  assert.equal(shows("/intern/board/5"), "cards files cashbooks inventory meetings");
  assert.equal(shows("/intern/card/7"), "cards files cashbooks finance inventory meetings");
  assert.equal(shows("/intern/kassenbuch/2"), "cashbooks finance meetings");
  assert.equal(shows("/intern/kassenbuch/2/neu"), "cards files cashbooks finance meetings");
  assert.equal(shows("/intern/kassenbuch/vorgang/9"), "cards files cashbooks finance meetings");
  assert.equal(shows("/intern/sitzungen"), "meetings");
  assert.equal(shows("/intern/sitzungen/bereich/1"), "meetings");
  assert.equal(shows("/intern/sitzungen/4"), "cards meetings");
  assert.equal(shows("/intern/sitzungen/top/4"), "cards meetings");
  assert.equal(shows("/intern/vorhaben/1/ziel/2"), "roadmaps");
  assert.equal(shows("/intern/konto/verbindungen"), "");
  // Ohne Eintrag: bei jeder Änderung.
  for (const path of ["/admin", "/admin/email", "/intern/kuenftige-seite"]) assert.equal(shows(path), LIVE_TOPICS.join(" "), path);
  assert.equal(pageShows("/intern/boards", []), false);
  assert.equal(pageShows("/admin", []), false);
});

test("die Datenbank meldet nur bekannte Bereiche, alles Übrige als „all“", async () => {
  const { rows } = await pool.query<{ body: string }>("select prosrc body from pg_proc where proname='notify_app_change'");
  const topics = [...rows[0].body.matchAll(/THEN '(\w+)'/g)].map((match) => match[1]);
  assert.deepEqual([...topics].sort(), [...LIVE_TOPICS].sort());
  // Jede zugeordnete Tabelle existiert und meldet Änderungen; ein Tippfehler fiele sonst unbemerkt auf „all“ zurück.
  const named = [...rows[0].body.matchAll(/TG_TABLE_NAME IN \(([^)]*)\) THEN/g)].flatMap((match) => [...match[1].matchAll(/'(\w+)'/g)].map((name) => name[1]));
  const live = new Set((await pool.query<{ t: string }>("select distinct event_object_table t from information_schema.triggers where trigger_name like 'app_change%'")).rows.map((row) => row.t));
  assert.deepEqual(named.filter((name) => !live.has(name)), []);
  assert.equal(new Set(named).size, named.length);
});

test("eine Änderung erreicht den Stream als Bereich ohne Tabellen, IDs oder Inhalte", async () => {
  const seen: LiveChange[][] = [];
  const stop = subscribeAppChanges((changes) => seen.push(changes));
  const abort = new AbortController();
  const response = appChangeSSE(abort.signal, async () => true, "test");
  let text = "";
  const reader = response.body!.getReader(), decoder = new TextDecoder();
  const reading = (async () => { for (;;) { const { value, done } = await reader.read(); if (done) return; text += decoder.decode(value); } })();
  const until = async (ready: () => boolean) => { for (let i = 0; i < 100 && !ready(); i++) await new Promise((resolve) => setTimeout(resolve, 50)); assert.ok(ready(), JSON.stringify({ seen, text })); };
  // Nach dem Verbinden gilt alles als geändert.
  await until(() => seen.length === 1 && text.includes("data: all\n\n"));
  assert.deepEqual(seen[0], ["all"]);
  const name = randomUUID();
  const [user] = await db.insert(s.users).values({ username: name }).returning();
  const [board] = await db.insert(s.boards).values({ name, ownerId: user.id }).returning();
  const [status] = await db.insert(s.boardStatuses).values({ boardId: board.id, name, position: 0 }).returning();
  await until(() => seen.length >= 2);
  await new Promise((resolve) => setTimeout(resolve, 1000));
  seen.length = 0; text = "";
  const [card] = await db.insert(s.cards).values({ boardId: board.id, statusId: status.id, title: name, applicant: name, token: name }).returning();
  const { rows: [mail] } = await pool.query<{ id: number }>("insert into email_outbox(kind,recipient,payload) values ('status','fixture@example.invalid','{}') returning id");
  await until(() => text.includes("data: "));
  assert.deepEqual(seen, [["cards", "mail"]]);
  assert.equal(text.trim(), "data: cards,mail");
  await db.update(s.boards).set({ name: `${name}-neu` }).where(eq(s.boards.id, board.id));
  await until(() => seen.length === 2);
  assert.deepEqual(seen[1], ["all"]);
  // Nichts zurücklassen: Andere Suiten zählen die Versandaufträge der ganzen Datenbank.
  await pool.query("delete from email_outbox where id=$1", [mail.id]);
  await db.delete(s.cards).where(eq(s.cards.id, card.id));
  await db.delete(s.boards).where(eq(s.boards.id, board.id));
  await db.delete(s.users).where(eq(s.users.id, user.id));
  stop(); abort.abort(); await reading;
});
