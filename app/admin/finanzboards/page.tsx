// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

import { archivedAccountYears, yearBoundResources } from "@/lib/archive-access";
import { activeRows } from "@/lib/trash-visibility";
import Link from "next/link";
import { eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { byText } from "@/lib/db/sort";
import { financeBoards, users } from "@/lib/db/schema";
import { requireAdmin } from "@/lib/auth";
import { DeleteConfirm } from "@/components/DeleteConfirm";
import { resourceOwnersOf } from "@/lib/board-ownership";
import { OwnerSettings } from "@/components/ownership/OwnerSettings";
import { FilterableList } from "@/components/FilterableList";
import {
  deleteFinanceBoardAdminAction,
} from "@/app/finanzen/actions";

export default async function AdminFinanceBoardsPage() {
  await requireAdmin();
  const allRows = await db
    .select({
      id: financeBoards.id,
      name: financeBoards.name,
      ownerId: financeBoards.ownerId,
      ownerName: users.username,
      closedAt: financeBoards.closedAt,
      accountId: financeBoards.accountId,
      year: financeBoards.year,
    })
    .from(financeBoards)
    .leftJoin(users, eq(users.id, financeBoards.ownerId)).where(activeRows.financeBoards)
    .orderBy(byText(financeBoards.name));
  // Archivierte Haushaltsjahre stehen ausschließlich im Archiv.
  const [isArchived, yearBound] = await Promise.all([archivedAccountYears(), yearBoundResources()]);
  const rows = allRows.filter((row) => !isArchived(row)).map((row) => ({ ...row, yearBound: yearBound(row) }));
  const owners = await resourceOwnersOf("finance", rows.map((row) => row.id));

  return (
    <div className="max-w-6xl space-y-6">
      <section className="space-y-3">
        <h2 className="text-lg font-semibold">Neue Finanzübersichten</h2>
        <p className="max-w-2xl text-sm text-slate-600">
          Neue Finanzübersichten entstehen in der{" "}
          <Link href="/admin/jahre" className="text-link hover:underline">Jahre-Übersicht</Link>:
          Dort erhält jedes Konto eines Haushaltsjahres genau eine Finanzübersicht und ein Kassenbuch.
        </p>
      </section>
      <h2 className="text-lg font-semibold">Alle Finanzboards ({rows.length})</h2>
      {rows.length === 0 ? (
        <p className="text-sm text-slate-500">Noch keine Finanzboards.</p>
      ) : (
        <FilterableList
          placeholder="Finanzboard suchen…"
          emptyText="Keine passenden Finanzboards."
          items={rows.map((b) => ({
            key: b.id,
            search: `${b.name} ${b.ownerName ?? ""}`,
            element: (
              <div className="card p-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="min-w-0 [overflow-wrap:anywhere]">
                    <Link
                      href={`/finanzen/${b.id}`}
                      className="font-medium text-brand-600 hover:underline"
                    >
                      {b.name}
                    </Link>
                    <span className="ml-2 text-sm text-slate-500">
                      Eigentümer siehe unten
                    </span>
                  </div>
                  {b.closedAt ? <p className="w-full border-t border-slate-100 pt-4 text-sm text-muted">Für das Haushaltsjahr gesperrt, keine Änderungen oder Löschung möglich.</p> : <div className="w-full space-y-4 border-t border-slate-100 pt-4">
                    <OwnerSettings kind="finance" id={b.id} owners={owners.get(b.id)}/>
                    {b.yearBound ? <p className="text-sm text-muted">Gehört zu einem Haushaltsjahr; löschen nur in der Jahre-Übersicht über „Konto aus dem Jahr entfernen“, solange sie leer ist.</p> : 
                    <DeleteConfirm
                      action={deleteFinanceBoardAdminAction.bind(null, b.id)}
                      confirmName={b.name}
                      buttonLabel="Löschen"
                      compact
                      title={`Finanzboard „${b.name}" löschen`}
                      message="Die Finanzübersicht inkl. Haushaltsplan wird gelöscht."
                    />}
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
