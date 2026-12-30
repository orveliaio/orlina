// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

"use client";

import { Icon } from "@/components/ui/Icon";
import { GripVertical } from "lucide-react";
import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { SubmitButton } from "@/components/SubmitButton";
import { useFormAction } from "@/components/useFormAction";
import { DeleteConfirm } from "@/components/DeleteConfirm";
import {
  deleteStatusAction,
  renameStatusAction,
  type State,
} from "@/app/intern/board/[id]/einstellungen/actions";

export function StatusRow({
  boardId,
  status,
}: {
  boardId: number;
  status: { id: number; name: string; isArchiveTrigger: boolean };
}) {
  const [state, action, , formRef] = useFormAction(
    renameStatusAction.bind(null, boardId, status.id),
    {} as State,
  );
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } =
    useSortable({ id: status.id });

  return (
    <div
      ref={setNodeRef}
      style={{ transform: CSS.Transform.toString(transform), transition }}
      data-live-refresh-block={isDragging}
      className={`card flex flex-wrap items-center gap-2 p-3 ${
        isDragging ? "opacity-60 ring-2 ring-brand-400" : ""
      }`}
    >
      <button
        type="button"
        {...attributes}
        {...listeners}
        className="inline-flex h-9 w-7 shrink-0 cursor-grab touch-none items-center justify-center rounded-lg text-muted hover:bg-neutral-100 hover:text-slate-600 focus-visible:shadow-focus focus-visible:outline-none active:cursor-grabbing"
        aria-label={`Spalte „${status.name}“ sortieren`}
        title="Ziehen zum Sortieren"
      >
        <Icon icon={GripVertical} />
      </button>

      {/* Mobil: Name in der ersten Zeile, Umbenennen und Löschen darunter gleich breit. */}
      <form ref={formRef} action={action} className="flex min-w-0 flex-1 items-center gap-2 max-sm:contents">
        <input name="name" aria-label="Spaltenname" defaultValue={status.name} className="input min-w-0 flex-1 max-sm:basis-[calc(100%-2.25rem)]" />
        <SubmitButton className="btn-secondary max-sm:flex-1">
          Umbenennen
        </SubmitButton>
        {state.error && <span role="alert" className="text-sm text-red-600 max-sm:order-last max-sm:w-full">{state.error}</span>}
        {state.success && (
          <span role="status" className="text-sm text-green-600 max-sm:order-last max-sm:w-full">{state.success}</span>
        )}
      </form>

      <div className="max-sm:flex-1 max-sm:[&>div>button]:w-full">
        <DeleteConfirm
          action={deleteStatusAction.bind(null, boardId, status.id)}
          requireWord={false}
          compact
          buttonLabel="Löschen"
          buttonClassName="btn-danger"
          title={`Spalte „${status.name}" löschen`}
          message="Die Spalte wird aus dem Board entfernt. Sie darf keine Karten enthalten und kein Standort-Ziel sein."
        />
      </div>
    </div>
  );
}
