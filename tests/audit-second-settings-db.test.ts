// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
// Zweite Prüfung vom 29.12.2026, Durchgang 2: gleichzeitig geöffnete Einstellungen, Rückkehr nach der Anmeldung, Eingaben an den Schnittstellen.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { cardQuerySchema } from "../lib/api-query";
import { boardSettingsRevisions, SETTINGS_CONFLICT, type BoardSettingsSection } from "../lib/board-settings-revision";
import { db, pool } from "../lib/db";
import * as s from "../lib/db/schema";
import { loginPath, safeNextPath } from "../lib/auth/next-path";
import { provisionUser } from "../lib/auth/provision";
import type { Claims } from "../lib/oidc";
import { davonLabel } from "../lib/finance-plan";
import { authorizationSchema, registrationSchema, validRedirect } from "../lib/mcp-oauth";
import { actAs, loadServerActions } from "./helpers/server-actions";

const SETTINGS = "app/intern/board/[id]/einstellungen";
let owner: s.User, actions: Awaited<ReturnType<typeof loadServerActions>>;
before(async () => {
  assert.match(new URL(process.env.DATABASE_URL!).pathname, /^\/orlina_workflows_test_/);
  [owner] = await db.insert(s.users).values({ username: `settings-${randomUUID()}` }).returning();
  actions = await loadServerActions({ board: `${SETTINGS}/actions.ts`, accounts: `${SETTINGS}/account-actions.ts`, locks: `${SETTINGS}/lock-actions.ts`, feedback: "app/admin/umfragen/actions.ts", locations: "app/admin/standorte/actions.ts" });
});
after(async () => { await actions?.close(); await pool.end(); });

const form = (entries: Record<string, string | string[]>) => {
  const data = new FormData();
  for (const [key, value] of Object.entries(entries)) for (const one of [value].flat()) data.append(key, one);
  return data;
};

async function board(isApplicationBoard = false) {
  const [row] = await db.insert(s.boards).values({ name: `Board ${randomUUID()}`, ownerId: owner.id, isApplicationBoard }).returning();
  const statuses = await db.insert(s.boardStatuses).values(["Offen", "Abgelehnt", "Zurückgezogen", "Verfallen", "Abgeschlossen", "Quittung"].map((name, position) => ({ boardId: row.id, name, position }))).returning();
  return { id: row.id, ids: statuses.map((status) => String(status.id)), current: async () => (await db.select().from(s.boards).where(eq(s.boards.id, row.id)))[0] };
}

test("G3: ein veraltetes Formular überschreibt keine Board-Einstellungen, die inzwischen jemand anderes gespeichert hat", async () => {
  const normal = await board(), application = await board(true);
  const [account, other] = await db.insert(s.accounts).values(["A", "B"].map((name) => ({ name: `${name} ${randomUUID()}` }))).returning();
  const roles = (completed: string, expired: string) => ({ statusId: application.ids[1], completedStatusId: completed, expiredStatusId: expired, rejectedStatusId: application.ids[1], withdrawnStatusId: application.ids[2], receiptStatusId: application.ids[5], receiptToStatusId: application.ids[0] });
  const { api } = actions;
  const cases: { section: BoardSettingsSection; boardId: number; save: (data: FormData) => Promise<{ error?: string; success?: string }>; first: Record<string, string | string[]>; second: Record<string, string | string[]> }[] = [
    { section: "fields", boardId: normal.id, save: (data) => api.board.setCardFieldsAction(normal.id, {}, data), first: { field_notes: "on" }, second: { field_notes: "on", field_deadline: "on" } },
    { section: "archiveTrigger", boardId: normal.id, save: (data) => api.board.setArchiveTriggerAction(normal.id, {}, data), first: { statusIds: normal.ids[0] }, second: { statusIds: normal.ids[1] } },
    { section: "trigger:done", boardId: normal.id, save: (data) => api.board.setTriggerAssignmentAction(normal.id, "done", {}, data), first: { clearAssignees: "on" }, second: { userIds: String(owner.id) } },
    { section: "done", boardId: normal.id, save: (data) => api.board.setDoneColumnAction(normal.id, {}, data), first: { enabled: "on", statusId: normal.ids[4], time: "03:00" }, second: { enabled: "on", statusId: normal.ids[3], time: "04:00" } },
    { section: "accounts", boardId: application.id, save: (data) => api.accounts.saveBoardAccountsAction(application.id, {}, data), first: { accountId: String(account.id) }, second: { accountId: String(other.id) } },
    { section: "roles", boardId: application.id, save: (data) => api.locks.saveLockColumnsAction(application.id, {}, data), first: roles(application.ids[4], application.ids[3]), second: roles(application.ids[3], application.ids[4]) },
  ];
  actAs(owner);
  try {
    for (const { section, boardId, save, first, second } of cases) {
      const revision = async () => (await boardSettingsRevisions(boardId))(section);
      const opened = await revision();
      const saved = await save(form({ ...first, revision: opened }));
      assert.ok(!saved.error, `${section}: ${saved.error}`);
      const stored = await revision();
      assert.notEqual(stored, opened, section);
      assert.equal((await save(form({ ...second, revision: opened }))).error, SETTINGS_CONFLICT, section);
      assert.equal(await revision(), stored, `${section}: der Konflikt hat nichts verändert`);
      const again = await save(form({ ...second, revision: stored }));
      assert.ok(!again.error, `${section}: ${again.error}`);
      assert.notEqual(await revision(), stored, section);
    }
  } finally { actAs(undefined); }
});

test("H4: nach der Anmeldung geht es zur aufgerufenen Seite, nie zu fremden Adressen oder im Kreis", () => {
  for (const good of ["/intern/board/7?ansicht=liste", "/finanzen/3", "/oauth/authorize?client_id=a%5Cb"]) assert.equal(safeNextPath(good), good);
  for (const bad of ["//example.org", "/\\example.org", "https://example.org", "/\t/example.org", "/intern\\..", "javascript:alert(1)", "", "/login", "/login?next=/intern", "/api/auth/login", `/${"a".repeat(2000)}`, ["/intern"], null, undefined]) assert.equal(safeNextPath(bad), null, String(bad));
  assert.equal(safeNextPath("/loginseite"), "/loginseite");
  assert.equal(safeNextPath("/intern/büro?q=ä"), "/intern/b%C3%BCro?q=%C3%A4", "eine Weiterleitung mit Umlauten endete mit Fehler 500");
  for (const bad of ["/.//example.org", "/x/..//example.org", "/x/../login", `/${"ä".repeat(900)}`]) assert.equal(safeNextPath(bad), null, bad);
  assert.equal(loginPath("/intern/card/5?x=1&y=2"), "/login?next=%2Fintern%2Fcard%2F5%3Fx%3D1%26y%3D2");
  assert.equal(loginPath("/intern"), "/login");
  assert.equal(loginPath("//example.org"), "/login");
});

test("H6/H7/H8: Steuerzeichen und unbekannte Parameter führen nicht mehr zu Serverfehlern oder Abweisungen", () => {
  const registration = { client_name: "Mein\u0000 Client", redirect_uris: ["https://client.example/cb"] };
  assert.equal(registrationSchema.parse(registration).client_name, "Mein Client");
  assert.equal(registrationSchema.safeParse({ ...registration, client_name: "\u0000" }).success, false);
  assert.equal(validRedirect("https://client.example/\u0000"), false);
  assert.equal(validRedirect("https://client.example/ cb"), false);
  assert.equal(validRedirect("https://client.example/cb"), true);
  const request = { response_type: "code", client_id: "abc", redirect_uri: "https://client.example/cb", code_challenge: "a".repeat(43), code_challenge_method: "S256", resource: "https://orlina.example/api/mcp" };
  const parsed = authorizationSchema.parse({ ...request, prompt: "consent" });
  assert.equal("prompt" in parsed, false);
  assert.equal(authorizationSchema.safeParse({ ...request, client_id: "a\u0000" }).success, false);
  assert.equal(cardQuerySchema.parse({ q: "Grill\u0000abend" }).q, "Grillabend");
  assert.equal(cardQuerySchema.safeParse({ q: "a".repeat(201) }).success, false);
});

test("H11: „davon“ wird in der Bezeichnung nicht verdoppelt", () => {
  assert.deepEqual(["davon Miete", "Davon  Strom", "Miete", "davon", " ", "Davonlaufen"].map(davonLabel), ["davon Miete", "davon Strom", "davon Miete", "davon (ohne Bezeichnung)", "davon (ohne Bezeichnung)", "davon Davonlaufen"]);
});

test("M4: Boards gesperrter Haushaltsjahre sind kein Ziel für Standorte und Umfragen", async () => {
  const [admin] = await db.insert(s.users).values({ username: `routing-${randomUUID()}`, role: "admin" }).returning();
  const target = await board(true);
  await db.insert(s.boardCardFields).values(["applicant", "submitter_email", "finance_request", "student_card", "notes"].map((fieldKey) => ({ boardId: target.id, fieldKey, visible: true }))).onConflictDoUpdate({ target: [s.boardCardFields.boardId, s.boardCardFields.fieldKey], set: { visible: true } });
  const route = { targetBoardId: target.id, targetStatusId: Number(target.ids[0]), enabled: false };
  const [area] = await db.insert(s.feedbackAreas).values({ name: `Bereich ${randomUUID()}`, position: 1, ...route }).returning();
  const [location] = await db.insert(s.locations).values({ name: `Standort ${randomUUID()}`, position: 1, ...route }).returning();
  await db.update(s.boards).set({ closedAt: new Date() }).where(eq(s.boards.id, target.id));
  actAs(admin);
  const choice = form({ boardId: String(target.id), statusId: target.ids[0] });
  for (const result of [
    await actions.api.feedback.setFeedbackAreaTargetAction(area.id, {}, choice), await actions.api.feedback.toggleFeedbackAreaEnabledAction(area.id),
    await actions.api.locations.setLocationTargetAction(location.id, {}, choice), await actions.api.locations.toggleLocationEnabledAction(location.id),
  ]) assert.match(result.error ?? "", /gesperrten Haushaltsjahr/);
  assert.equal((await db.select().from(s.feedbackAreas).where(eq(s.feedbackAreas.id, area.id)))[0].enabled, false);
});

test("M10: ein im SSO entferntes Profilbild verschwindet beim Profilabgleich, nicht schon bei der Anmeldung", async () => {
  const sub = randomUUID(), claims = { sub, preferred_username: `bild-${sub}`, name: "Bild" };
  const first = await provisionUser(claims as Claims);
  assert.ok(first.ok);
  await db.update(s.users).set({ avatarPath: "avatars/fehlt.webp" }).where(eq(s.users.sub, sub));
  const stored = async () => (await db.select().from(s.users).where(eq(s.users.sub, sub)))[0].avatarPath;
  await provisionUser(claims as Claims);
  assert.equal(await stored(), "avatars/fehlt.webp");
  await provisionUser(claims as Claims, { fullProfile: true });
  assert.equal(await stored(), null);
});
