// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
// Öffentliche Einreichung (bisheriges Formular, Feedback, API): Boards eines abgeschlossenen
// Haushaltsjahres, zwischenzeitlich umgestelltes Routing und unmögliche IDs oder Tokens.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { db, pool } from "../lib/db";
import * as s from "../lib/db/schema";
import { listPublicLocations, submitPublicApplication } from "../lib/public-application-submission";
import { getFeedbackByToken, isFeedbackToken, listPublicFeedbackAreas, submitPublicFeedback } from "../lib/public-feedback-submission";
import { getApplicationStatusByToken, isPublicCardStreamToken, resolveApplicationCardId } from "../lib/public-status";
import { withFormModule } from "./helpers/form-module";

after(() => pool.end());

const NUL_TOKEN = `abc${String.fromCharCode(0)}defghijklmnopqrstuvwxyz`;
const pdf = () => new File([Buffer.from("%PDF-1.4 synthetic")], "antrag.pdf", { type: "application/pdf" });

test("public forms never reach closed boards and answer impossible ids and tokens cleanly", { timeout: 120_000 }, () => withFormModule("locations", async () => {
  const suffix = randomUUID();
  const [owner] = await db.insert(s.users).values({ username: `routing-${suffix}`, role: "admin" }).returning();
  const [board, other] = await db.insert(s.boards).values([{ name: `Routing ${suffix}`, ownerId: owner.id }, { name: `Anderes ${suffix}`, ownerId: owner.id }]).returning();
  const [status, otherStatus] = await db.insert(s.boardStatuses).values([{ boardId: board.id, name: "Eingegangen" }, { boardId: other.id, name: "Eingegangen" }]).returning();
  const [location] = await db.insert(s.locations).values({ name: `Routing ${suffix}`, enabled: true, targetBoardId: board.id, targetStatusId: status.id }).returning();
  const [area] = await db.insert(s.feedbackAreas).values({ name: `Routing ${suffix}`, enabled: true, targetBoardId: board.id, targetStatusId: status.id }).returning();
  const application = (locationId: unknown) => submitPublicApplication({ email: "max@example.org", locationId, title: "Grillabend", applicant: "Max", files: { finance_request: pdf(), student_card: pdf() } }, { activityDetail: "Test" });
  const feedback = (areaId: unknown) => submitPublicFeedback({ areaId, submitterName: "", feedback: "Hallo" }, { activityDetail: "Test" });
  const offered = async () => [(await listPublicLocations()).some((row) => row.id === location.id), (await listPublicFeedbackAreas()).some((row) => row.id === area.id)];
  const count = async () => (await db.select().from(s.cards).where(eq(s.cards.boardId, board.id))).length;
  const reason = (result: { ok: boolean; reason?: string }) => (result.ok ? "ok" : result.reason);
  try {
    assert.deepEqual(await offered(), [true, true]);
    assert.deepEqual([reason(await application(location.id)), reason(await feedback(area.id))], ["ok", "ok"]);

    // IDs außerhalb des Schlüsselbereichs sind eine ungültige Auswahl, kein Serverfehler.
    for (const id of [2_147_483_648, "99999999999999", -1, 0, 1.5, "abc"]) assert.deepEqual([reason(await application(id)), reason(await feedback(id))], ["validation", "validation"], String(id));
    for (const token of [NUL_TOKEN, "", "a b", "ä".repeat(30), "x".repeat(5_000)]) {
      assert.deepEqual([await resolveApplicationCardId(token), await getApplicationStatusByToken(token), await isPublicCardStreamToken(token), await getFeedbackByToken(token), await isFeedbackToken(token)], [null, undefined, false, undefined, false], JSON.stringify(token.slice(0, 40)));
    }

    // Zwischen Prüfung und Speichern umgestellt: keine Karte auf dem bisherigen Ziel.
    const before = await count();
    const lock = await pool.connect();
    try {
      await lock.query("begin");
      await lock.query("update feedback_areas set target_board_id = $1, target_status_id = $2 where id = $3", [other.id, otherStatus.id, area.id]);
      const late = feedback(area.id);
      for (let tries = 0; tries < 200; tries++) {
        // Nicht über `lock`: Innerhalb einer Transaktion bleibt pg_stat_activity auf dem ersten Stand stehen.
        const { rows } = await pool.query("select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and pid <> pg_backend_pid()");
        if (rows.length) break;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      await lock.query("commit");
      assert.equal(reason(await late), "area");
    } finally { lock.release(); }
    assert.equal(await count(), before);
    await db.update(s.feedbackAreas).set({ targetBoardId: board.id, targetStatusId: status.id }).where(eq(s.feedbackAreas.id, area.id));

    await db.update(s.boards).set({ closedAt: new Date() }).where(eq(s.boards.id, board.id));
    assert.deepEqual(await offered(), [false, false], "closed boards are not offered");
    assert.deepEqual([reason(await application(location.id)), reason(await feedback(area.id))], ["location", "area"]);
    assert.equal(await count(), before);
  } finally {
    await db.update(s.locations).set({ enabled: false }).where(eq(s.locations.id, location.id));
    await db.update(s.feedbackAreas).set({ enabled: false }).where(eq(s.feedbackAreas.id, area.id));
  }
}));
