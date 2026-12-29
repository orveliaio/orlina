// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
import assert from "node:assert/strict";
import test from "node:test";
import { isBoardView, readBoardView, withBoardView } from "../components/kanban/board-view-cookie";
import { lockScroll } from "../components/ui/use-dialog";
import { LiveRefreshGuard } from "../lib/live-refresh-guard";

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
