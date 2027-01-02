// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

"use client";

import { CalendarDays, ChevronDown, Clock, Columns3, GripVertical, ListChecks, Milestone, SlidersHorizontal } from "lucide-react";
import { Icon } from "@/components/ui/Icon";
import { PartialList } from "@/components/ui/PartialList";
import { EmptyState } from "@/components/ui/EmptyState";
import Link from "next/link";
import { useMemo, useState } from "react";
import {
  DndContext,
  closestCenter,
  type DragEndEvent,
} from "@dnd-kit/core";
import {
  SortableContext,
  arrayMove,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { SORT_ACCESSIBILITY, useSortSensors } from "@/components/ui/sortable";
import { useDebouncedSave } from "@/components/useDebouncedSave";
import { useServerValue } from "@/components/useServerValue";
import { formatCents } from "@/lib/money";
import { todayInBerlin } from "@/lib/dates";
import { priorityBadgeClass } from "@/lib/constants";
import { saveTaskPrefsAction, type TaskPrefs } from "@/app/intern/aufgaben/actions";
import type { TaskCardRow } from "@/lib/task-overview-data";
import type { MyGoal } from "@/lib/roadmaps/query";
import { formatDay, GOAL_STATUS_LABELS, goalPercent } from "@/lib/roadmaps/model";

export type { TaskCardRow };

type Board = { id: number; name: string };
type Status = { id: number; name: string };
type Priority = { id: number; label: string; color: string };

const OVERVIEW_FIELDS: { key: string; label: string }[] = [
  { key: "number", label: "Antragsnr." },
  { key: "applicant", label: "Antragsteller" },
  { key: "priority", label: "Priorität" },
  { key: "deadline", label: "Deadline" },
  { key: "meeting", label: "Sitzung" },
  { key: "budget_title", label: "Haushaltstitel" },
  { key: "account", label: "Konto" },
  { key: "approved_amount", label: "Genehmigt" },
  { key: "actual_amount", label: "Getätigt" },
  { key: "notes", label: "Notizen" },
];
const DEFAULT_FIELDS = ["priority", "deadline"];
const ALL_FIELD_KEYS = OVERVIEW_FIELDS.map((f) => f.key);

type EffPref = { enabled: boolean; excludedStatusIds: number[]; fields: string[] };

function effPref(prefs: TaskPrefs, boardId: number): EffPref {
  const p = prefs.boards?.[String(boardId)];
  return {
    enabled: p?.enabled !== false,
    excludedStatusIds: p?.excludedStatusIds ?? [],
    fields: p?.fields ?? DEFAULT_FIELDS,
  };
}

export function TaskOverview({
  cards,
  boards,
  statusesByBoard,
  priorities,
  prefs: initialPrefs,
  goals = [],
  headingLevel: Heading = "h2",
}: {
  cards: TaskCardRow[];
  /** Offene Ziele aus Vorhaben, für die die Person verantwortlich ist (nach Vorhaben sortiert). */
  goals?: MyGoal[];
  boards: Board[];
  statusesByBoard: Record<number, Status[]>;
  priorities: Priority[];
  prefs: TaskPrefs;
  /** „h1“, wenn die Übersicht die ganze Seite ist (nicht auf der Startseite). */
  headingLevel?: "h1" | "h2";
}) {
  // Lokaler Zustand nur für die eigenen Schlüssel (boards/boardOrder) — home
  // gehört dem HomeDashboard und wird per JSONB-Merge unangetastet gelassen.
  // Folgt dem gespeicherten Stand, solange hier nichts geändert wurde (zweiter Tab, anderes Gerät).
  const stored = useMemo<TaskPrefs>(() => ({
    boards: initialPrefs?.boards,
    boardOrder: initialPrefs?.boardOrder,
  }), [initialPrefs]);
  const [prefs, setPrefs] = useServerValue<TaskPrefs>(stored);
  const [showSettings, setShowSettings] = useState(false);
  const prioById = new Map(priorities.map((p) => [p.id, p]));
  const today = todayInBerlin();

  const sensors = useSortSensors();

  // Board-Reihenfolge: erst die per Drag bestimmte, dann neue/unsortierte hinten.
  const boardById = new Map(boards.map((b) => [b.id, b]));
  const order = prefs.boardOrder ?? [];
  const orderedBoards: Board[] = [
    ...order.map((id) => boardById.get(id)).filter((b): b is Board => !!b),
    ...boards.filter((b) => !order.includes(b.id)),
  ];

  // Hintergrund-Speichern (debounced), ohne Reload.
  useDebouncedSave(prefs, saveTaskPrefsAction, 600, stored);

  const setBoard = (boardId: number, next: EffPref) =>
    setPrefs((prev) => ({
      ...prev,
      boards: { ...(prev.boards ?? {}), [String(boardId)]: next },
    }));

  const onBoardDragEnd = (e: DragEndEvent) => {
    const { active, over } = e;
    if (!over || active.id === over.id) return;
    const ids = orderedBoards.map((b) => b.id);
    const oldIndex = ids.indexOf(Number(active.id));
    const newIndex = ids.indexOf(Number(over.id));
    if (oldIndex < 0 || newIndex < 0) return;
    setPrefs((prev) => ({ ...prev, boardOrder: arrayMove(ids, oldIndex, newIndex) }));
  };

  // Innerhalb eines Boards nach Deadline (früheste zuerst), dann Spalte.
  const byDeadline = (a: TaskCardRow, b: TaskCardRow) => {
    if (a.deadline && b.deadline && a.deadline !== b.deadline)
      return a.deadline < b.deadline ? -1 : 1;
    if (a.deadline && !b.deadline) return -1;
    if (!a.deadline && b.deadline) return 1;
    return 0;
  };

  const filtered = cards.filter((c) => {
    const bp = effPref(prefs, c.boardId);
    return bp.enabled && !bp.excludedStatusIds.includes(c.statusId);
  });
  // Immer nach Board gruppiert (Reihenfolge über „Anzeige anpassen" per Drag).
  const boardGroups = orderedBoards
    .map((b) => ({
      board: b,
      items: filtered
        .filter((c) => c.boardId === b.id)
        .sort((x, y) => byDeadline(x, y) || x.statusPosition - y.statusPosition),
    }))
    .filter((g) => g.items.length > 0);

  function renderCard(c: TaskCardRow) {
    const fields = effPref(prefs, c.boardId).fields;
    const has = (k: string) => fields.includes(k);
    const overdue = !c.closed && c.deadline != null && c.deadline < today;
    const prio = c.priorityId != null ? prioById.get(c.priorityId) : null;
    return (
      <Link
        key={c.id}
        href={`/intern/card/${c.id}`}
        className="group flex flex-col gap-1.5 px-4 py-3 transition-colors duration-fast hover:bg-surface-hover focus-visible:bg-selected focus-visible:outline-none sm:flex-row sm:items-center sm:gap-4"
      >
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-medium text-primary group-hover:text-brand-700">
            {has("number") && c.number ? (
              <span className="tabular-nums text-small font-normal text-muted">{c.number} · </span>
            ) : null}
            {c.title}
          </p>
          <p className="mt-0.5 truncate text-xs text-muted">
            {c.statusName}
            {has("applicant") && c.applicant ? ` · ${c.applicant}` : ""}
            {has("budget_title") && c.budgetTitle ? ` · HHT ${c.budgetTitle}` : ""}
            {has("account") && c.accountName ? ` · ${c.accountName}` : ""}
          </p>
          {has("notes") && c.notes && (
            <p className="mt-1 line-clamp-2 text-xs text-muted">{c.notes}</p>
          )}
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-1.5 text-xs">
          {has("priority") && prio && (
            <span
              className={`inline-flex h-6 items-center rounded-md px-2 font-medium ${priorityBadgeClass(prio.color)}`}
            >
              {prio.label}
            </span>
          )}
          {has("deadline") && c.deadline && (
            <span
              className={`inline-flex h-6 items-center gap-1 rounded-md px-2 tabular-nums ${
                overdue
                  ? "bg-danger-50 font-medium text-danger-800 ring-1 ring-inset ring-danger-200"
                  : "bg-neutral-100 text-secondary"
              }`}
              title={overdue ? "Überfällig" : "Deadline"}
            >
              <Icon icon={Clock} size={14} /> {formatDay(c.deadline)}
            </span>
          )}
          {has("meeting") && c.meeting && (
            <span className="inline-flex h-6 items-center gap-1 rounded-md bg-neutral-100 px-2 tabular-nums text-secondary" title="Sitzung">
              <Icon icon={CalendarDays} size={14} /> {formatDay(c.meeting)}
            </span>
          )}
          {has("approved_amount") && c.approvedAmount != null && (
            <span className="tabular-nums text-muted">gen. {formatCents(c.approvedAmount)}</span>
          )}
          {has("actual_amount") && c.actualAmount != null && (
            <span className="tabular-nums text-muted">getät. {formatCents(c.actualAmount)}</span>
          )}
        </div>
      </Link>
    );
  }

  const goalGroups = [...new Map(goals.map((goal) => [goal.roadmapId, goal.roadmapName]))].map(([id, name]) => ({ id, name, items: goals.filter((goal) => goal.roadmapId === id) }));

  function renderGoal(goal: MyGoal) {
    const overdue = goal.due != null && goal.due < today;
    return (
      <Link key={goal.id} href={`/intern/vorhaben/${goal.roadmapId}/ziel/${goal.id}`} className="group flex flex-col gap-1.5 px-4 py-3 transition-colors duration-fast hover:bg-surface-hover focus-visible:bg-selected focus-visible:outline-none sm:flex-row sm:items-center sm:gap-4">
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-medium text-primary group-hover:text-brand-700">{goal.title}</p>
          <p className="mt-0.5 truncate text-xs text-muted">
            {[GOAL_STATUS_LABELS[goal.status], `${goalPercent(goal)} %`, goal.sectionName, goal.stepsTotal > 0 && `${goal.stepsDone} von ${goal.stepsTotal} Unterpunkten`].filter(Boolean).join(" · ")}
          </p>
        </div>
        {goal.due && (
          <span className={`inline-flex h-6 shrink-0 items-center gap-1 self-start rounded-md px-2 text-xs tabular-nums sm:self-auto ${overdue ? "bg-danger-50 font-medium text-danger-800 ring-1 ring-inset ring-danger-200" : "bg-neutral-100 text-secondary"}`} title={overdue ? "Überfällig" : goal.exact ? "Termin" : "Ende des Abschnitts"}>
            <Icon icon={Clock} size={14} /> {goal.exact ? "" : "bis "}{formatDay(goal.due)}
          </span>
        )}
      </Link>
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <Heading className="text-xl font-bold text-primary">Meine Aufgaben</Heading>
          <p className="mt-0.5 text-small text-muted">
            {filtered.length} von {cards.length} mir zugewiesenen Karten{goals.length > 0 && ` · ${goals.length} ${goals.length === 1 ? "Ziel" : "Ziele"} aus Vorhaben`}
          </p>
        </div>
        <button
          type="button"
          onClick={() => setShowSettings((v) => !v)}
          aria-expanded={showSettings}
          className="btn-secondary btn-sm"
        >
          <Icon icon={SlidersHorizontal} />
          Anzeige anpassen
        </button>
      </div>

      {showSettings && (
        <div className="card animate-pop-in space-y-3 p-4">
          <p className="text-small text-secondary">
            Wähle, welche Boards einbezogen werden, und ziehe sie am Griff in deine{" "}
            <strong className="font-semibold text-primary">Wunschreihenfolge</strong> (gilt für „Sortieren: Board").{" "}
            <strong className="font-semibold text-primary">Klicke ein Board</strong>, um Spalten &amp; Felder zu wählen.
          </p>
          <DndContext
            id="dnd-task-overview"
            accessibility={SORT_ACCESSIBILITY}
            sensors={sensors}
            collisionDetection={closestCenter}
            onDragEnd={onBoardDragEnd}
          >
            <SortableContext
              items={orderedBoards.map((b) => b.id)}
              strategy={verticalListSortingStrategy}
            >
              <div className="space-y-2">
                {orderedBoards.map((b) => (
                  <SortableBoardRow
                    key={b.id}
                    board={b}
                    bp={effPref(prefs, b.id)}
                    statuses={statusesByBoard[b.id] ?? []}
                    onChange={(next) => setBoard(b.id, next)}
                  />
                ))}
              </div>
            </SortableContext>
          </DndContext>
        </div>
      )}

      {filtered.length === 0 && goals.length === 0 ? (
        <div className="card">
          <EmptyState
            icon={ListChecks}
            title={cards.length === 0 ? "Keine Aufgaben" : "Keine Treffer"}
            description={cards.length === 0
              ? "Dir sind aktuell keine Karten zugewiesen und du bist für kein offenes Ziel verantwortlich."
              : "Keine Karten passen zu deiner Auswahl (Einstellungen anpassen)."}
          />
        </div>
      ) : (
        <div className="space-y-4">
          <PartialList id="task-groups" items={boardGroups} step={8}>{(groups, moreGroups) => <>{groups.map((g) => (
            <section key={g.board.id} className="card overflow-hidden" aria-label={g.board.name}>
              <div className="flex items-center gap-2.5 border-b border-subtle bg-sunken/55 px-4 py-2.5">
                <Icon icon={Columns3} size={16} className="text-brand-600" />
                <span className="truncate text-sm font-semibold text-primary">{g.board.name}</span>
                <span className="inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-surface px-1.5 text-2xs font-semibold tabular-nums text-secondary ring-1 ring-inset ring-subtle">{g.items.length}</span>
              </div>
              <PartialList id={`tasks-${g.board.id}`} items={g.items} step={25}>{(shown, more) => <><div className="divide-y divide-subtle">{shown.map(renderCard)}</div>{more}</>}</PartialList>
            </section>
          ))}{moreGroups}</>}</PartialList>
          {goalGroups.map((group) => (
            <section key={`goals-${group.id}`} className="card overflow-hidden" aria-label={`Vorhaben ${group.name}`}>
              <div className="flex items-center gap-2.5 border-b border-subtle bg-sunken/55 px-4 py-2.5">
                <Icon icon={Milestone} size={16} className="text-brand-600" />
                <span className="truncate text-sm font-semibold text-primary">{group.name}</span>
                <span className="inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-surface px-1.5 text-2xs font-semibold tabular-nums text-secondary ring-1 ring-inset ring-subtle">{group.items.length}</span>
              </div>
              <div className="divide-y divide-subtle">{group.items.map(renderGoal)}</div>
            </section>
          ))}
        </div>
      )}
    </div>
  );
}

function SortableBoardRow({
  board,
  bp,
  statuses,
  onChange,
}: {
  board: Board;
  bp: EffPref;
  statuses: Status[];
  onChange: (next: EffPref) => void;
}) {
  const [open, setOpen] = useState(false);
  const {
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
    attributes,
    listeners,
  } = useSortable({ id: board.id });

  return (
    <div
      ref={setNodeRef}
      style={{ transform: CSS.Transform.toString(transform), transition }}
      data-live-refresh-block={isDragging}
      className={`rounded-lg border border-subtle bg-surface ${isDragging ? "shadow-md ring-2 ring-brand-400" : ""}`}
    >
      <div className="flex items-center gap-2 rounded-lg px-3 py-2 text-sm font-medium text-primary hover:bg-surface-hover">
        <button
          type="button"
          ref={setActivatorNodeRef}
          {...attributes}
          {...listeners}
          className="inline-flex cursor-grab touch-none select-none rounded text-disabled hover:text-secondary focus-visible:shadow-focus focus-visible:outline-none active:cursor-grabbing"
          title="Ziehen zum Sortieren"
          aria-label={`Board sortieren: ${board.name}`}
        >
          <Icon icon={GripVertical} />
        </button>
        <input
          type="checkbox"
          aria-label={`${board.name} anzeigen`}
          checked={bp.enabled}
          onChange={(e) => onChange({ ...bp, enabled: e.target.checked })}
          className="h-4 w-4 shrink-0"
        />
        <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{board.name}</span>
        {bp.enabled && (
          <button
            type="button"
            aria-expanded={open}
            onClick={() => setOpen((value) => !value)}
            className="inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-xs font-normal text-link hover:bg-surface focus-visible:shadow-focus focus-visible:outline-none"
          >
            <span>Spalten &amp; Felder</span>
            <Icon icon={ChevronDown} className={`text-muted transition-transform duration-base ${open ? "rotate-180" : ""}`} />
          </button>
        )}
      </div>
      {bp.enabled && open && (
        <div className="space-y-3 border-t border-subtle px-3 py-3">
            <CheckGroup
              title="Spalten"
              onAll={() => onChange({ ...bp, excludedStatusIds: [] })}
              onNone={() =>
                onChange({ ...bp, excludedStatusIds: statuses.map((s) => s.id) })
              }
              items={statuses.map((s) => ({
                key: String(s.id),
                label: s.name,
                checked: !bp.excludedStatusIds.includes(s.id),
                onToggle: (on) => {
                  const ex = new Set(bp.excludedStatusIds);
                  if (on) ex.delete(s.id);
                  else ex.add(s.id);
                  onChange({ ...bp, excludedStatusIds: [...ex] });
                },
              }))}
            />
            <CheckGroup
              title="Felder auf der Übersicht"
              onAll={() => onChange({ ...bp, fields: [...ALL_FIELD_KEYS] })}
              onNone={() => onChange({ ...bp, fields: [] })}
              items={OVERVIEW_FIELDS.map((f) => ({
                key: f.key,
                label: f.label,
                checked: bp.fields.includes(f.key),
                onToggle: (on) => {
                  const set = new Set(bp.fields);
                  if (on) set.add(f.key);
                  else set.delete(f.key);
                  onChange({ ...bp, fields: [...set] });
                },
              }))}
            />
          </div>
        )}
    </div>
  );
}

function CheckGroup({
  title,
  items,
  onAll,
  onNone,
}: {
  title: string;
  items: { key: string; label: string; checked: boolean; onToggle: (on: boolean) => void }[];
  onAll: () => void;
  onNone: () => void;
}) {
  return (
    <div>
      <div className="mb-1 flex items-center gap-2">
        <p className="text-xs font-medium text-muted">{title}</p>
        <button
          type="button"
          className="text-xs font-medium text-link hover:underline"
          onClick={onAll}
        >
          alle
        </button>
        <span className="text-xs text-disabled">·</span>
        <button
          type="button"
          className="text-xs text-secondary hover:underline"
          onClick={onNone}
        >
          keine
        </button>
      </div>
      <div className="flex flex-wrap gap-x-4 gap-y-1">
        {items.map((it) => (
          <label key={it.key} className="flex items-center gap-1.5 text-sm text-primary">
            <input
              type="checkbox"
              checked={it.checked}
              onChange={(e) => it.onToggle(e.target.checked)}
            />
            {it.label}
          </label>
        ))}
      </div>
    </div>
  );
}
