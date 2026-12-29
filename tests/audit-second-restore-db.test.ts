// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
// Zweite Prüfung vom 29.12.2026, Durchgang 6. Nur gegen eine isolierte, migrierte Testdatenbank.
import "dotenv/config";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { and, eq } from "drizzle-orm";
import { db, pool } from "../lib/db";
import * as s from "../lib/db/schema";
import { createLoanBoardForInventory } from "../lib/boards";
import { getActiveLoanMap } from "../lib/inventory-loans";
import { moveToTrash, restoreTrashEntry } from "../lib/trash";
import { generateToken } from "../lib/token";

after(() => pool.end());

test("ein wiederhergestelltes Leihboard übernimmt den inzwischen geänderten Stand der Vorgänge", async () => {
  assert.match(new URL(process.env.DATABASE_URL!).pathname, /^\/orlina_workflows_test_/);
  const [admin] = await db.insert(s.users).values({ username: `restore-${randomUUID()}`, role: "admin" }).returning();
  const [inventory] = await db.insert(s.inventoryBoards).values({ name: `Leihe ${randomUUID()}`, ownerId: admin.id }).returning();
  await createLoanBoardForInventory(inventory, inventory.name);
  const [{ loanBoardId }] = await db.select().from(s.inventoryBoards).where(eq(s.inventoryBoards.id, inventory.id));
  const columns = await db.select().from(s.boardStatuses).where(eq(s.boardStatuses.boardId, loanBoardId!));
  const column = (name: string) => columns.find((row) => row.name === name)!.id;
  const loan = async (borrower: string, status: string, start: string) => {
    const [item] = await db.insert(s.inventoryItems).values({ boardId: inventory.id, name: borrower }).returning();
    const [card] = await db.insert(s.cards).values({ boardId: loanBoardId!, statusId: column(start), title: borrower, applicant: borrower, token: generateToken() }).returning();
    const [row] = await db.insert(s.inventoryLoans).values({ itemId: item.id, cardId: card.id, status, borrower, token: randomUUID() }).returning();
    await db.insert(s.inventoryLoanItems).values({ loanId: row.id, itemId: item.id, quantity: 1 });
    return { id: row.id, itemId: item.id, cardId: card.id };
  };
  const returned = await loan("Zurück", "active", "in Ausleihe"), started = await loan("Begonnen", "contract_signed", "Vertrag unterschrieben");
  const signed = await loan("Unterschrieben", "requested", "In Prüfung"), confirmed = await loan("Bestätigt", "contract_signed", "Ausleihe bestätigt"), untouched = await loan("Unverändert", "requested", "Eingegangen");
  const occupied = async () => { const map = await getActiveLoanMap([returned.itemId, started.itemId]); return [map.has(returned.itemId), map.has(started.itemId)]; };
  assert.deepEqual(await occupied(), [true, false]);

  await moveToTrash(admin, "board", loanBoardId!, "LÖSCHEN", { trackingInventoryId: inventory.id });
  await db.update(s.inventoryLoans).set({ status: "returned", returnedAt: new Date() }).where(eq(s.inventoryLoans.id, returned.id));
  await db.update(s.inventoryLoans).set({ status: "active" }).where(eq(s.inventoryLoans.id, started.id));
  await db.update(s.inventoryLoans).set({ status: "contract_signed" }).where(eq(s.inventoryLoans.id, signed.id));
  assert.deepEqual(await occupied(), [false, true]);

  const [entry] = await db.select().from(s.trashEntries).where(and(eq(s.trashEntries.kind, "board"), eq(s.trashEntries.entityId, loanBoardId!)));
  await restoreTrashEntry(admin, entry.id, "WIEDERHERSTELLEN");
  assert.deepEqual(await occupied(), [false, true], "der Bestand folgt weiter den Vorgängen, nicht den alten Spalten");
  const statusOf = async (id: number) => columns.find((row) => row.id === rows.find((card) => card.id === id)!.statusId)!.name;
  const rows = await db.select().from(s.cards).where(eq(s.cards.boardId, loanBoardId!));
  assert.deepEqual(await Promise.all([returned, started, signed, confirmed, untouched].map((row) => statusOf(row.cardId))), ["Zurückgegeben", "in Ausleihe", "Vertrag unterschrieben", "Ausleihe bestätigt", "Eingegangen"]);
  const history = await db.select().from(s.cardActivity).where(eq(s.cardActivity.cardId, started.cardId));
  assert.deepEqual(history.filter((row) => row.type === "status").map((row) => row.detail), ["Vertrag unterschrieben → in Ausleihe"]);
  assert.equal((await db.select().from(s.cardActivity).where(eq(s.cardActivity.cardId, untouched.cardId))).some((row) => row.type === "status"), false);
});

test("Migration 0149 berichtigt nur doppelt kodierte Zertifikatsnamen", async () => {
  const broken = (value: string) => Buffer.from(value, "utf8").toString("latin1"), names = ["Jörg Müller", "Zoë Łuczak", "Anna Schmidt", "Ä"];
  const people = await db.insert(s.users).values([...names.map((value) => ({ certSubject: broken(value) })), ...names.map((value) => ({ certSubject: value })), { certSubject: null }].map((row) => ({ ...row, username: `cert-name-${randomUUID()}` }))).returning();
  const [seal] = await db.insert(s.sealCertificates).values({ source: "uploaded", certPem: "-", p12Enc: "-", passEnc: "-", subject: broken("Prüfstelle Köthen"), fingerprintSha256: randomUUID(), notBefore: new Date(), notAfter: new Date(), retiredAt: new Date() }).returning();
  const statements = (await readFile("drizzle/0149_certificate_names.sql", "utf8")).split("--> statement-breakpoint");
  for (let run = 0; run < 2; run++) {
    const client = await pool.connect();
    try { await client.query("BEGIN"); for (const statement of statements) await client.query(statement); await client.query("COMMIT"); } finally { client.release(); }
    const saved = new Map((await db.select().from(s.users)).map((row) => [row.id, row.certSubject]));
    assert.deepEqual(people.map((row) => saved.get(row.id)), [...names, ...names, null]);
  }
  assert.equal((await db.select().from(s.sealCertificates).where(eq(s.sealCertificates.id, seal.id)))[0].subject, "Prüfstelle Köthen");
  await assert.rejects(db.update(s.sealCertificates).set({ subject: "anders" }).where(eq(s.sealCertificates.id, seal.id)), "der Schutz ist wieder aktiv");
});
