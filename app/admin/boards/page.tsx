// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

import { counted } from "@/lib/plural";
import { archivedFiscalYearIds } from "@/lib/archive-access";
import { activeRows } from "@/lib/trash-visibility";
import Link from "next/link";
import { requireAdmin } from "@/lib/auth";
import { eq, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { byText } from "@/lib/db/sort";
import { cards, boards, users } from "@/lib/db/schema";
import { DeleteConfirm } from "@/components/DeleteConfirm";
import { resourceOwnersOf } from "@/lib/board-ownership";
import { OwnerSettings } from "@/components/ownership/OwnerSettings";
import { FilterableList } from "@/components/FilterableList";
import { deleteBoardAdminConfirmedAction } from "./actions";

export default async function AdminBoardsPage() {
  // Nicht nur im Layout: Guard in JEDEM Handler (CLAUDE.md) — Layout-Guards
  // greifen bei segmentgenauen RSC-Navigationsrequests nicht zwingend.
  await requireAdmin();

  const archived = await archivedFiscalYearIds();
  const allRows = await db
    .select({
      id: boards.id,
      name: boards.name,
      ownerId: boards.ownerId,
      inventoryBoardId: boards.inventoryBoardId,
      fiscalYearId: boards.fiscalYearId,
      closedAt: boards.closedAt,
      ownerName: users.username,
      cards: sql<number>`(select count(*) from ${cards} where ${cards.boardId} = ${boards.id} and ${cards.deletedAt} is null)`,
    })
    .from(boards)
    .leftJoin(users, eq(users.id, boards.ownerId)).where(activeRows.boards)
    .orderBy(byText(boards.name));
  // Archivierte Haushaltsjahre stehen ausschließlich im Archiv.
  const rows = allRows.filter((b) => b.fiscalYearId == null || !archived.has(b.fiscalYearId));
  const [boardOwners, inventoryOwners] = await Promise.all([
    resourceOwnersOf("board", rows.filter((b) => b.inventoryBoardId == null).map((b) => b.id)),
    resourceOwnersOf("inventory", rows.flatMap((b) => b.inventoryBoardId ?? [])),
  ]);
  // Leih-System-Boards haben die Eigentümer ihres Inventars.
  const ownersOf = (b: (typeof rows)[number]) => b.inventoryBoardId != null
    ? { kind: "inventory" as const, id: b.inventoryBoardId, owners: inventoryOwners.get(b.inventoryBoardId) }
    : { kind: "board" as const, id: b.id, owners: boardOwners.get(b.id) };

  return (
    <div className="space-y-3">
      <h2 className="text-lg font-semibold">Alle Boards ({rows.length})</h2>
      {rows.length === 0 ? (
        <p className="text-sm text-slate-500">Noch keine Boards.</p>
      ) : (
        <FilterableList
          placeholder="Board suchen…"
          emptyText="Keine passenden Boards."
          items={rows.map((b) => ({
            key: b.id,
            search: `${b.name} ${b.ownerName ?? ""}`,
            element: (
              <div className="card p-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="min-w-0 [overflow-wrap:anywhere]">
                    <Link
                      href={`/intern/board/${b.id}`}
                      className="font-medium text-brand-600 hover:underline"
                    >
                      {b.name}
                    </Link>
                    {b.inventoryBoardId != null && (
                      <span className="ml-2 inline-flex h-6 items-center rounded-md bg-warning-50 px-2 text-xs font-medium text-warning-800 ring-1 ring-inset ring-warning-200">
                        System-Board · Leihvorgänge
                      </span>
                    )}
                    <span className="ml-2 text-sm text-slate-500">
                      {counted(Number(b.cards), "Karte", "Karten")}
                    </span>
                  </div>
                  {b.closedAt ? <p className="w-full border-t border-slate-100 pt-4 text-sm text-muted">Für das Haushaltsjahr gesperrt, keine Änderungen oder Löschung möglich.</p> : b.fiscalYearId != null ? <p className="w-full border-t border-slate-100 pt-4 text-sm text-muted">Gehört zu einem Haushaltsjahr und damit dem System; löschbar nur mit dem ganzen, noch leeren Jahr.</p> : <div className="w-full space-y-4 border-t border-slate-100 pt-4">
                    <OwnerSettings {...ownersOf(b)}/>
                    <DeleteConfirm
                      action={deleteBoardAdminConfirmedAction.bind(null, b.id)}
                      confirmName={b.name}
                      buttonLabel="Löschen"
                      compact
                      title={`Board „${b.name}" löschen`}
                      message="Das Board verschwindet mit allen Karten, Anhängen und Kommentaren. Auch die Status-Links seiner Anträge und Rückmeldungen sind dann nicht mehr erreichbar."
                    />
                  </div>}
                </div>
              </div>
            ),
          }))}
        />
      )}
    </div>
  );
}
