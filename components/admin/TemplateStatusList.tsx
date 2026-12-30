// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

"use client";

import { useEffect, useRef, useState } from "react";
import {
  DndContext,
  closestCenter,
  type DragEndEvent,
} from "@dnd-kit/core";
import {
  SortableContext,
  arrayMove,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { actionErrorText } from "@/components/callAction";
import { SORT_ACCESSIBILITY, useSortSensors } from "@/components/ui/sortable";
import { TemplateStatusRow } from "./TemplateStatusRow";
import { reorderTemplateStatusesAction } from "@/app/vorlagen/boards/actions";

type StatusItem = { id: number; name: string };

export function TemplateStatusList({
  templateId,
  statuses,
}: {
  templateId: number;
  statuses: StatusItem[];
}) {
  const [items, setItems] = useState<StatusItem[]>(statuses);
  const [error, setError] = useState("");
  const dragging = useRef(false);
  const [draggingState, setDraggingState] = useState(false);
  const [syncTick, setSyncTick] = useState(0);
  const [savingCount, setSavingCount] = useState(0);
  const requestSeq = useRef(0);
  const lastServer = useRef(statuses);
  const sensors = useSortSensors();

  useEffect(() => {
    if (dragging.current || savingCount > 0 || statuses === lastServer.current) return;
    lastServer.current = statuses;
    setItems(statuses);
  }, [statuses, savingCount, syncTick]);

  async function onDragEnd(e: DragEndEvent) {
    dragging.current = false;
    setDraggingState(false);
    setSyncTick((n) => n + 1);
    const { active, over } = e;
    if (!over || active.id === over.id) return;
    const oldIndex = items.findIndex((s) => s.id === Number(active.id));
    const newIndex = items.findIndex((s) => s.id === Number(over.id));
    if (oldIndex < 0 || newIndex < 0) return;
    const previous = items;
    const next = arrayMove(items, oldIndex, newIndex);
    setItems(next);
    setError("");
    const seq = ++requestSeq.current;
    setSavingCount((n) => n + 1);
    try {
      await reorderTemplateStatusesAction(
        templateId,
        next.map((s) => s.id),
      );
    } catch (error) {
      if (seq === requestSeq.current) {
        setItems(previous);
        setError(actionErrorText(error));
      }
    } finally {
      setSavingCount((n) => Math.max(0, n - 1));
    }
  }

  return (
    <DndContext
      id="dnd-template-statuses"
      sensors={sensors}
      accessibility={SORT_ACCESSIBILITY}
      collisionDetection={closestCenter}
      onDragStart={() => {
        dragging.current = true;
        setDraggingState(true);
      }}
      onDragEnd={onDragEnd}
      onDragCancel={() => {
        dragging.current = false;
        setDraggingState(false);
        setSyncTick((n) => n + 1);
      }}
    >
      <SortableContext
        items={items.map((s) => s.id)}
        strategy={verticalListSortingStrategy}
      >
        <div data-live-refresh-block={draggingState || savingCount > 0} className="space-y-2">
          {items.map((s) => (
            <TemplateStatusRow key={s.id} templateId={templateId} status={s} />
          ))}
          {error && <p role="alert" className="text-sm text-red-600">{error}</p>}
        </div>
      </SortableContext>
    </DndContext>
  );
}
