// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
import { ACTION_FAILED, actionErrorText, callAction, SESSION_EXPIRED_MESSAGE } from "../components/callAction";
import { SESSION_EXPIRED, SessionExpiredError } from "../lib/auth/session-expired";
import assert from "node:assert/strict";
import test from "node:test";
import { showsTimeline, withTimeline } from "../components/roadmaps/view-cookie";
import { isBoardView, readBoardView, withBoardView } from "../components/kanban/board-view-cookie";
import { lockScroll } from "../components/ui/use-dialog";
import { LiveRefreshGuard } from "../lib/live-refresh-guard";
import { mergeSelection } from "../components/useServerValue";

test("Board-Ansicht: Cookie merkt sich die Ansicht je Board und Nutzer", () => {
  let cookie = withBoardView(undefined, 7, 3, "table");
  cookie = withBoardView(cookie, 8, 3, "list");
  assert.equal(readBoardView(cookie, 7, 3), "table");
  assert.equal(readBoardView(cookie, 8, 3), "list");
  assert.equal(readBoardView(cookie, 7, 4), "kanban", "andere Person am selben Browser");
  assert.equal(readBoardView(cookie, 78, 3), "kanban", "keine Teiltreffer");

  cookie = withBoardView(cookie, 7, 3, "calendar");
  assert.equal(readBoardView(cookie, 7, 3), "calendar");
  cookie = withBoardView(cookie, 7, 3, "kanban");
  assert.equal(cookie, "8-3l", "Kanban ist der Standard und braucht keinen Eintrag");
});

test("Board-Ansicht: fremde oder zu viele Einträge stören nicht", () => {
  assert.equal(readBoardView("../x.7-3z.;7-3t", 7, 3), "kanban");
  assert.equal(readBoardView("", 7, 3), "kanban");
  assert.equal(withBoardView("kaputt.8-3l", 7, 3, "list"), "7-3l.8-3l");
  let cookie = "";
  for (let board = 1; board <= 200; board++) cookie = withBoardView(cookie, board, 3, "list");
  assert.equal(readBoardView(cookie, 200, 3), "list");
  assert.equal(readBoardView(cookie, 1, 3), "kanban", "die ältesten Einträge entfallen");
  assert.ok(cookie.length < 1000);
  assert.ok(/^[\w.-]+$/.test(cookie), "nur Zeichen, die im Cookie keine Kodierung brauchen");
  assert.ok(isBoardView("kanban") && isBoardView("table") && !isBoardView("t") && !isBoardView(null));
});

/** Gerade so viel DOM, wie der Entwurfsschutz und die Scrollsperre brauchen. */
class Field {
  type = "text"; files = null; isConnected = true;
  constructor(public name: string, public value: string) {}
  closest() { return null; }
}
class Form {
  dataset: Record<string, string> = {}; isConnected = true;
  constructor(public elements: Field[]) {}
  closest(selector: string) { return selector === "form" ? this : null; }
  matches() { return false; }
}
const page = { body: { style: { overflow: "" } }, activeElement: null, querySelector: () => null, querySelectorAll: () => [] };
Object.assign(globalThis, {
  document: page, Element: Form, HTMLElement: Form, HTMLFormElement: Form,
  HTMLInputElement: Field, HTMLTextAreaElement: class {}, HTMLSelectElement: class {},
});

test("Live-Aktualisierung: ein nach einem Fehler erhaltenes Formular bleibt ein Entwurf", () => {
  const guard = new LiveRefreshGuard();
  const field = new Field("title", "alt");
  const form = new Form([field]);
  guard.capture(form as unknown as EventTarget);
  assert.equal(guard.hasDraft(), false);
  field.value = "neu";
  assert.equal(guard.hasDraft(), true);

  // useFormAction hat das Zurücksetzen verhindert und das Formular markiert.
  form.dataset.resetRetained = "true";
  guard.reset(form as unknown as HTMLFormElement);
  assert.equal(guard.hasDraft(), true, "der Entwurf ist weiterhin ungespeichert");
  assert.equal("resetRetained" in form.dataset, false, "die Markierung gilt nur für dieses eine Zurücksetzen");

  // Nach dem Speichern zählt der angezeigte Stand wieder als gespeichert.
  guard.reset(form as unknown as HTMLFormElement);
  assert.equal(guard.hasDraft(), false);
});

test("Dialoge: die Seite scrollt wieder, sobald der letzte Dialog zu ist, in jeder Reihenfolge", () => {
  const style = page.body.style;
  style.overflow = "clip";
  const outer = lockScroll(), inner = lockScroll();
  assert.equal(style.overflow, "hidden");
  outer();
  outer();
  assert.equal(style.overflow, "hidden", "der innere Dialog ist noch offen");
  inner();
  assert.equal(style.overflow, "clip", "der vorherige Wert ist wiederhergestellt");
});

test("the timeline choice of a roadmap is remembered per person, limited and resistant to foreign values", () => {
  let cookie = withTimeline("kaputt.<script>.7-", 3, 9, true);
  assert.equal(cookie, "3-9");
  assert.deepEqual([showsTimeline(cookie, 3, 9), showsTimeline(cookie, 3, 8), showsTimeline(cookie, 33, 9), showsTimeline(undefined, 3, 9)], [true, false, false, false]);
  for (let id = 100; id < 150; id++) cookie = withTimeline(cookie, id, 9, true);
  assert.equal(cookie.split(".").length, 40);
  assert.equal(showsTimeline(cookie, 149, 9), true);
  assert.equal(showsTimeline(withTimeline(cookie, 149, 9, false), 149, 9), false);
});

test("Live-Aktualisierung: einzelne Häkchen außerhalb eines Formulars sind kein Entwurf", () => {
  const guard = new LiveRefreshGuard();
  const loose = (type: string) => Object.assign(new Form([]), { value: "alt", defaultValue: "alt", closest: () => null, matches: (selector: string) => selector.includes(`[type=${type}]`) });
  const checkbox = loose("checkbox");
  guard.change(checkbox as unknown as EventTarget);
  checkbox.value = "neu";
  assert.equal(guard.hasDraft(), false, "Anzeigewahl wie „Gruppen auswählen“ hielte die Aktualisierung sonst dauerhaft an");
});

test("Einstellungen: eigene und fremde Änderungen an derselben Auswahl bleiben beide erhalten", () => {
  const merge = (base: number[], local: number[], server: number[]) => mergeSelection(base, local, server, (id) => id).sort();
  assert.deepEqual(merge([1], [1, 91], [1, 90]), [1, 90, 91], "beide haben etwas ergänzt");
  assert.deepEqual(merge([1, 2], [2], [1, 2, 3]), [2, 3], "hier entfernt, dort ergänzt");
  assert.deepEqual(merge([1, 2], [1, 2, 4], [1]), [1, 4], "dort entfernt, hier ergänzt");
  assert.deepEqual(merge([1], [1, 2], [1, 2]), [1, 2], "gerade selbst gespeichert");
  assert.deepEqual(merge([1, 2], [1, 2], [3]), [3], "hier unverändert folgt der Auswahl des Servers");
});

test("abgelaufene Anmeldung beim Speichern: eigene Meldung statt Weiterleitung, damit Eingaben stehen bleiben", async () => {
  assert.deepEqual(await callAction(() => Promise.reject(Object.assign(new Error("An error occurred"), { digest: SESSION_EXPIRED }))), { error: SESSION_EXPIRED_MESSAGE });
  assert.equal(new SessionExpiredError().digest, SESSION_EXPIRED);
  assert.deepEqual(await callAction(() => Promise.reject(new Error("Netz weg"))), { error: ACTION_FAILED });
  assert.equal(actionErrorText(new Error("Netz weg"), "Buchung fehlgeschlagen."), "Buchung fehlgeschlagen.");
});
