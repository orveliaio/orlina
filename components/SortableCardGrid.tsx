// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  DndContext,
  closestCenter,
  type Announcements,
  type DragEndEvent,
  type UniqueIdentifier,
} from "@dnd-kit/core";
import {
  SortableContext,
  arrayMove,
  rectSortingStrategy,
  useSortable,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { clsx } from "clsx";
import { GripVertical } from "lucide-react";
import { callAction } from "./callAction";
import { Icon } from "./ui/Icon";
import { SORT_INSTRUCTIONS, useSortSensors } from "./ui/sortable";

/**
 * Eine vorgerenderte Kachel. `node` ist die unveränderte Karte der jeweiligen
 * Übersicht (in der Regel ein Link mit `.card`); der Griff liegt darüber.
 * Hover-Effekte der Karte sollten `group-hover:` nutzen, damit die Karte auch
 * beim Zeigen auf den Griff angehoben bleibt.
 */
export type SortableCardItem = { id: number; label: string; node: ReactNode };

function SortableTile({ item, position, total }: { item: SortableCardItem; position: number; total: number }) {
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } = useSortable({ id: item.id });
  return (
    <div
      ref={setNodeRef}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      role="listitem"
      data-sortable-card={item.id}
      className={clsx(
        "group relative h-full min-w-0",
        // Kein DragOverlay: Die Karte selbst folgt Zeiger bzw. Pfeiltasten. So bleiben
        // die Kollisionsmaße exakt (Tastaturbedienung im Raster springt nicht).
        isDragging && "z-20 cursor-grabbing rounded-xl shadow-md ring-2 ring-brand-400",
      )}
    >
      {item.node}
      <button
        type="button"
        ref={setActivatorNodeRef}
        {...attributes}
        {...listeners}
        aria-label={`Reihenfolge ändern: ${item.label} (Position ${position} von ${total})`}
        title="Ziehen zum Sortieren"
        className="absolute right-2.5 top-2.5 z-10 inline-flex h-8 w-8 cursor-grab touch-none items-center justify-center rounded-lg text-disabled opacity-100 transition-[opacity,background-color,color] duration-fast hover:bg-neutral-100 hover:text-secondary focus-visible:shadow-focus focus-visible:outline-none active:cursor-grabbing sm:opacity-0 sm:focus-visible:opacity-100 sm:group-hover:opacity-100"
      >
        <Icon icon={GripVertical} />
      </button>
    </div>
  );
}

/**
 * Persönlich sortierbares Kachelraster (wie die Board-Übersicht), mit Zeiger-
 * und Tastaturbedienung. Speichert die neue Reihenfolge über `action`.
 */
export function SortableCardGrid({
  items: initial,
  action,
  dndId,
  className = "grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3",
  label,
}: {
  items: SortableCardItem[];
  action: (orderedIds: number[]) => Promise<void>;
  dndId: string;
  className?: string;
  /** Zugänglicher Name der Liste, z. B. „Deine Kassenbücher“. */
  label: string;
}) {
  const [items, setItems] = useState<SortableCardItem[]>(initial);
  const [draggingState, setDraggingState] = useState(false);
  const [savingCount, setSavingCount] = useState(0);
  const [dragTick, setDragTick] = useState(0);
  const dragging = useRef(false);
  const requestSeq = useRef(0);
  const lastServer = useRef(initial);
  const [error, setError] = useState("");
  const sensors = useSortSensors();

  // Server-Daten übernehmen (neue/entfernte Einträge) — nicht während eines Drags oder laufenden Speicherns.
  useEffect(() => {
    if (dragging.current || savingCount > 0 || initial === lastServer.current) return;
    lastServer.current = initial;
    setItems(initial);
  }, [initial, savingCount, dragTick]);

  const nameOf = (id: UniqueIdentifier) => items.find((i) => i.id === Number(id))?.label ?? "Eintrag";
  const positionOf = (id: UniqueIdentifier) => items.findIndex((i) => i.id === Number(id)) + 1;
  const announcements: Announcements = {
    onDragStart: ({ active }) => `${nameOf(active.id)} aufgenommen, Position ${positionOf(active.id)} von ${items.length}.`,
    onDragOver: ({ active, over }) => (over ? `${nameOf(active.id)} über Position ${positionOf(over.id)} von ${items.length}.` : `${nameOf(active.id)} außerhalb der Liste.`),
    onDragEnd: ({ active, over }) => (over ? `${nameOf(active.id)} auf Position ${positionOf(over.id)} von ${items.length} abgelegt.` : `${nameOf(active.id)} abgelegt.`),
    onDragCancel: ({ active }) => `Verschieben abgebrochen. ${nameOf(active.id)} bleibt auf Position ${positionOf(active.id)}.`,
  };

  function finish() {
    dragging.current = false;
    setDraggingState(false);
    setDragTick((n) => n + 1);
  }

  function onDragStart() {
    dragging.current = true;
    setDraggingState(true);
  }

  function onDragEnd(e: DragEndEvent) {
    finish();
    const { active, over } = e;
    if (!over || active.id === over.id) return;
    const oldIndex = items.findIndex((i) => i.id === Number(active.id));
    const newIndex = items.findIndex((i) => i.id === Number(over.id));
    if (oldIndex < 0 || newIndex < 0) return;
    const previous = items;
    const next = arrayMove(items, oldIndex, newIndex);
    setItems(next);
    setError("");
    const seq = ++requestSeq.current;
    setSavingCount((n) => n + 1);
    void callAction(() => action(next.map((i) => i.id))).then((result) => {
      if (!result?.error || seq !== requestSeq.current) return;
      setItems(previous);
      setError(result.error);
    }).finally(() => {
      setSavingCount((n) => Math.max(0, n - 1));
    });
  }

  return (
    <DndContext
      id={dndId}
      sensors={sensors}
      collisionDetection={closestCenter}
      onDragStart={onDragStart}
      onDragEnd={onDragEnd}
      onDragCancel={finish}
      accessibility={{ announcements, screenReaderInstructions: SORT_INSTRUCTIONS }}
    >
      {error && <p role="alert" className="mb-3 text-sm text-red-700">{error}</p>}
      <SortableContext items={items.map((i) => i.id)} strategy={rectSortingStrategy}>
        <div data-live-refresh-block={draggingState || savingCount > 0} className={className} role="list" aria-label={label}>
          {items.map((item, index) => (
            <SortableTile key={item.id} item={item} position={index + 1} total={items.length} />
          ))}
        </div>
      </SortableContext>
    </DndContext>
  );
}
