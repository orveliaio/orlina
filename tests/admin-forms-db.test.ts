// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { db, pool } from "../lib/db";
import * as s from "../lib/db/schema";
import { actAs, loadServerActions } from "./helpers/server-actions";

after(() => pool.end());

const form = (values: Record<string, string>) => { const data = new FormData(); for (const [key, value] of Object.entries(values)) data.set(key, value); return data; };

test("Admin-Formulare: Systemkonto geschützt, Gruppenmitglieder nur aktive Personen, ungültiger Mindestpreis ändert nichts", async () => {
  assert.match(new URL(process.env.DATABASE_URL!).pathname, /^\/orlina_workflows_test_/);
  const name = `admin-${randomUUID()}`;
  const [admin, inactive, member] = await db.insert(s.users).values([{ username: name, role: "admin" as const }, { username: `${name}-i`, isActive: false }, { username: `${name}-m` }]).returning();
  const [system] = await db.select().from(s.users).where(eq(s.users.isSystem, true));
  assert.ok(system, "das Systemkonto stammt aus den Migrationen");
  const { api, close } = await loadServerActions({ users: "app/admin/users/actions.ts", groups: "app/admin/groups/actions.ts", overview: "app/admin/inventar/gesamt/actions.ts", accounts: "app/admin/accounts/actions.ts" });
  try {
    actAs(admin);
    assert.match((await api.users.setUserActiveAction(system.id, true, "REAKTIVIEREN")).error, /nicht gefunden/);
    assert.match((await api.users.setRoleAction(system.id, "admin", "ADMIN")).error, /nicht gefunden/);
    assert.deepEqual((await db.select().from(s.users).where(eq(s.users.id, system.id)))[0], system);

    const label = `Gruppe ${randomUUID()}`;
    assert.ok((await api.groups.createGroupAction({}, form({ name: `  ${label}\u0000 `, description: "" }))).success);
    const [group] = await db.select().from(s.groups).where(eq(s.groups.name, label));
    assert.ok(group); assert.equal(group.description, null);
    assert.match((await api.groups.createGroupAction({}, form({ name: `${label} ` }))).error, /bereits vergeben/);
    assert.match((await api.groups.createGroupAction({}, form({ name: "\u200b" }))).error, /Name erforderlich/);
    for (const userId of [system.id, inactive.id, 2 ** 40, member.id]) await api.groups.addMemberAction(group.id, form({ userId: String(userId) }));
    assert.deepEqual((await db.select().from(s.userGroups).where(eq(s.userGroups.groupId, group.id))).map((row) => row.userId), [member.id]);
    assert.equal(await api.groups.deleteGroupAction(group.id, "LÖSCHEN", label), undefined);
    await api.groups.addMemberAction(group.id, form({ userId: String(admin.id) }));
    assert.equal((await db.select().from(s.userGroups).where(eq(s.userGroups.groupId, group.id))).length, 1);
    assert.match((await api.groups.renameGroupAction(group.id, {}, form({ name: `${label} neu` }))).error, /nicht gefunden/);

    const price = async () => (await db.select().from(s.inventoryOverviewConfig))[0]?.minPrice;
    assert.ok((await api.overview.setOverviewMinPriceAction({}, form({ minPrice: "250,00" }))).success);
    assert.ok((await api.overview.setOverviewMinPriceAction({}, form({ minPrice: "250,005" }))).error);
    assert.equal(await price(), 25000);
    assert.ok((await api.overview.setOverviewMinPriceAction({}, form({ minPrice: "" }))).success);
    assert.equal(await price(), 0);

    const accountName = `Konto ${randomUUID()}`;
    const createAccount = () => api.accounts.createAccountAction({}, form({ name: accountName, iban: "DE89 3704 0044 0532 0130 00", financeBoardId: "" }));
    const results = await Promise.all([createAccount(), createAccount()]);
    assert.equal(results.filter((result: { success?: string }) => result.success).length, 1);
    assert.match(results.find((result: { error?: string }) => result.error).error, /bereits/);
  } finally { actAs(undefined); await close(); }
});
