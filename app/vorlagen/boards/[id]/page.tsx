// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

import { ActionForm } from "@/components/ActionForm";
import { BackLink } from "@/components/ui/BackLink";
import { activeRows } from "@/lib/trash-visibility";
import { and as trashAnd } from "drizzle-orm";
import { notFound } from "next/navigation";
import { asc, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { boardTemplates, boardTemplateStatuses } from "@/lib/db/schema";
import { requireTemplateManager } from "@/lib/auth";
import { parseDbId } from "@/lib/ids";
import { SubmitButton } from "@/components/SubmitButton";
import { RenameTemplateForm } from "@/components/admin/RenameTemplateForm";
import { TemplateStatusList } from "@/components/admin/TemplateStatusList";
import { TemplateRolesForm } from "@/components/admin/TemplateRolesForm";
import { addTemplateStatusAction } from "../actions";

export default async function TemplateDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  await requireTemplateManager();
  const { id } = await params;
  const templateId = parseDbId(id);
  if (templateId === null) notFound();
  const [tpl] = await db
    .select()
    .from(boardTemplates)
    .where(trashAnd(activeRows.boardTemplates, eq(boardTemplates.id, templateId)))
    .limit(1);
  if (!tpl) notFound();

  const statuses = await db
    .select()
    .from(boardTemplateStatuses)
    .where(trashAnd(activeRows.boardTemplateStatuses, eq(boardTemplateStatuses.templateId, templateId)))
    .orderBy(asc(boardTemplateStatuses.position));

  return (
    <div className="max-w-3xl space-y-6">
      <BackLink href="/vorlagen/boards">Zurück zu Templates</BackLink>

      <section>
        <h2 className="mb-3 text-lg font-semibold text-primary">Template bearbeiten</h2>
        <RenameTemplateForm
          templateId={tpl.id}
          name={tpl.name}
          description={tpl.description}
        />
      </section>

      <section className="card p-5">
        <h2 className="mb-1 text-lg font-semibold text-primary">Spalten</h2>
        <p className="mb-3 text-xs text-slate-500">
          Zum Sortieren am Griff ziehen.
        </p>
        {statuses.length === 0 ? (
          <p className="text-sm text-slate-500">
            Noch keine Spalten — Boards aus diesem Template hätten keine Spalten.
            Füge unten welche hinzu.
          </p>
        ) : (
          <TemplateStatusList
            templateId={templateId}
            statuses={statuses.map((s) => ({ id: s.id, name: s.name }))}
          />
        )}

        <ActionForm
          action={addTemplateStatusAction.bind(null, templateId)}
          className="mt-3 flex items-end gap-2"
        >
          <div className="flex-1">
            <label className="block"><span className="label">Neue Spalte</span>
            <input name="name" className="input" placeholder="Spaltenname" /></label>
          </div>
          <SubmitButton className="btn-primary">Hinzufügen</SubmitButton>
        </ActionForm>
      </section>

      {statuses.length > 0 && (
        <section className="card p-5">
          <h2 className="mb-1 text-lg font-semibold text-primary">Spaltenrollen für Antragsboards</h2>
          <TemplateRolesForm
            templateId={templateId}
            columns={statuses.map((s) => ({ id: s.id, name: s.name, role: s.role, isLockColumn: s.isLockColumn, isReceiptTrigger: s.isReceiptTrigger, allowsAmendment: s.allowsAmendment }))}
          />
        </section>
      )}
    </div>
  );
}
