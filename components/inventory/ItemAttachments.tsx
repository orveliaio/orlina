// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

"use client";

import { useFormAction } from "@/components/useFormAction";
import { DeleteConfirm } from "@/components/DeleteConfirm";
import { SubmitButton } from "@/components/SubmitButton";
import { FileInput } from "@/components/FileInput";
import { UPLOAD_ROW } from "@/components/ui/action-row";
import { AttachmentLink } from "@/components/pdf/AttachmentLink";
import type { ListedAttachment } from "@/lib/inventory-attachment-kinds";
import {
  INVENTORY_ATTACHMENT_LABELS,
  type InventoryAttachmentKind,
} from "@/lib/inventory-attachment-kinds";
import {
  deleteInventoryAttachmentConfirmedAction,
  uploadInventoryAttachmentAction,
  type AttachmentState,
} from "@/app/intern/inventar/item/[itemId]/attachment-actions";
import { saveInventoryPdfEditsAction } from "@/app/intern/inventar/item/[itemId]/pdf-actions";

// Am Gegenstand nur die Kaufbelege — Leihanträge/-verträge leben am Vorgang.
const SHOWN_KINDS: InventoryAttachmentKind[] = ["receipt"];

function fmt(d: Date | string): string {
  const date = typeof d === "string" ? new Date(d) : d;
  return date.toLocaleDateString("de-DE", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    timeZone: "Europe/Berlin",
  });
}

export function ItemAttachments({
  itemId,
  attachments,
  detachedFiles = [],
  hasCert = false,
  canEdit = true,
}: {
  itemId: number;
  attachments: Record<InventoryAttachmentKind, ListedAttachment[]>;
  /** Unterlagen gelöschter Leihvorgänge: bleiben als Historie am Gegenstand und sind nur hier zu sehen. */
  detachedFiles?: ListedAttachment[];
  hasCert?: boolean;
  canEdit?: boolean;
}) {
  return (
    <section className="card space-y-5 p-5">
      <h2 className="text-base font-semibold text-primary">Kaufbelege</h2>
      {SHOWN_KINDS.map((kind) => (
        <AttachmentKindSection
          canEdit={canEdit}
          key={kind}
          itemId={itemId}
          kind={kind}
          label={INVENTORY_ATTACHMENT_LABELS[kind]}
          files={attachments[kind] ?? []}
          hasCert={hasCert}
        />
      ))}
      {detachedFiles.length > 0 && (
        <div>
          <p className="label">Unterlagen gelöschter Leihvorgänge</p>
          <p className="mb-2 text-xs text-muted">Diese Dateien gehörten zu Leihvorgängen, die inzwischen gelöscht wurden.</p>
          <ul className="space-y-1">
            {detachedFiles.map((f) => (
              <li key={f.id} className="flex items-center justify-between gap-2 rounded-lg border border-subtle px-3.5 py-2 text-sm">
                <span className="min-w-0">
                  <AttachmentLink id={f.id} filename={f.filename} mime={f.mime} src={`/api/inventory/attachment/${f.id}`} editable={false} className="block truncate text-brand-600 hover:underline" />
                  <span className="text-xs text-muted">{INVENTORY_ATTACHMENT_LABELS[f.kind as InventoryAttachmentKind] ?? "Datei"}</span>
                </span>
                <span className="flex shrink-0 items-center gap-3 text-xs text-muted">
                  {fmt(f.uploadedAt)}
                  {canEdit && <DeleteConfirm action={deleteInventoryAttachmentConfirmedAction.bind(null, f.id)} wordInModal recycleBin={false} compact buttonLabel="löschen" buttonClassName="text-slate-400 hover:text-red-600" title="Inventardatei endgültig löschen" message="Diese Datei wird endgültig entfernt. Diese Aktion kann nicht rückgängig gemacht werden." />}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}

function AttachmentKindSection({
  itemId,
  kind,
  label,
  files,
  hasCert,
  canEdit,
}: {
  itemId: number;
  kind: InventoryAttachmentKind;
  label: string;
  files: ListedAttachment[];
  hasCert: boolean;
  canEdit: boolean;
}) {
  const [state, action, , formRef] = useFormAction(
    uploadInventoryAttachmentAction,
    {} as AttachmentState,
  );

  const accept = kind === "receipt" ? ".pdf,.png,.jpg,.jpeg" : ".pdf";

  return (
    <div>
      <p className="label">{label}</p>
      {files.length > 0 ? (
        <ul className="mb-2 space-y-1">
          {files.map((f) => (
            <li
              key={f.id}
              className="flex items-center justify-between gap-2 rounded-lg border border-subtle px-3.5 py-2 text-sm"
            >
              <AttachmentLink
                id={f.id}
                filename={f.filename}
                mime={f.mime}
                src={`/api/inventory/attachment/${f.id}`}
                editable={canEdit}
                hasCert={hasCert}
                fieldsUrl={`/api/inventory/attachment/${f.id}/fields`}
                saveAction={saveInventoryPdfEditsAction}
                className="truncate text-brand-600 hover:underline"
              />
              <span className="flex shrink-0 items-center gap-3 text-xs text-muted">
                {fmt(f.uploadedAt)}
                {canEdit && <DeleteConfirm action={deleteInventoryAttachmentConfirmedAction.bind(null,f.id)} wordInModal recycleBin={false} compact buttonLabel="löschen" buttonClassName="text-slate-400 hover:text-red-600" title="Inventardatei endgültig löschen" message="Diese Datei wird endgültig entfernt. Diese Aktion kann nicht rückgängig gemacht werden."/>}
              </span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="mb-2 text-sm text-muted">Noch keine Dateien.</p>
      )}

      {canEdit && <form
        ref={formRef}
        noValidate
        action={action}
        className={UPLOAD_ROW}
      >
        <input type="hidden" name="itemId" value={itemId} />
        <input type="hidden" name="kind" value={kind} />
        <FileInput name="file" accept={accept} required />
        <SubmitButton className="btn-secondary shrink-0">
          Hochladen
        </SubmitButton>
        {state.error && (
          <p role="alert" className="w-full text-xs text-danger-700">{state.error}</p>
        )}
      </form>}
    </div>
  );
}
