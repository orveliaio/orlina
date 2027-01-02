// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

"use client";

import { officeCanMove, type OfficeMoveRules } from "@/lib/board-move-policy";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import {
  DndContext,
  DragOverlay,
  KeyboardSensor,
  MouseSensor,
  TouchSensor,
  getFirstCollision,
  pointerWithin,
  rectIntersection,
  useDroppable,
  useSensor,
  useSensors,
  type CollisionDetection,
  type DragEndEvent,
  type DragOverEvent,
  type DragStartEvent,
  type KeyboardCoordinateGetter,
  type UniqueIdentifier,
} from "@dnd-kit/core";
import {
  SortableContext,
  arrayMove,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { clsx } from "clsx";
import { moveCardAction } from "@/app/intern/board/actions";
import { actionErrorText } from "@/components/callAction";
import { priorityBadgeClass } from "@/lib/constants";
import { todayInBerlin } from "@/lib/dates";
import type { PriorityOption } from "@/lib/priorities";
import { Avatar } from "@/components/Avatar";
import { Select } from "@/components/Select";
import { SORT_ACCESSIBILITY } from "@/components/ui/sortable";
import { BoardViews } from "./BoardViews";
import { BOARD_VIEW_COOKIE, isBoardView, withBoardView, type BoardView } from "./board-view-cookie";
import { Banknote, CalendarDays, CircleCheckBig, Clock, CloudUpload, FilePlus2, Lock, LockKeyhole, Receipt, RotateCcw, Search, X } from "lucide-react";
import { Icon } from "@/components/ui/Icon";
import { usePartialList } from "@/components/ui/PartialList";
import { segmentClass, segmentedGroupClass } from "@/components/ui/Segmented";

/** So viele Karten zeichnet eine Spalte zunächst; weitere folgen beim Scrollen. */
const COLUMN_STEP = 15;

/** Einmal je Bild statt alle 5 ms scrollen, bei gleicher Geschwindigkeit: Jeder Schritt berechnet alle Ziele neu. */
const AUTO_SCROLL = { interval: 16, acceleration: 32 };
/** Eigene Ebene: Beim Bewegen wird die gezogene Karte verschoben statt neu gemalt. */
const OVERLAY_STYLE = { willChange: "transform" };

/** Horizontaler Stand der Spalten beim Öffnen einer Karte (sessionStorage). */
const KANBAN_SCROLL = "orlina:kanban-scroll";

type PriorityMap = Record<number, { label: string; color: string }>;

export type KanbanCard = {
  id: number;
  statusId: number;
  title: string;
  number: string | null;
  applicant: string;
  priorityId: number | null;
  resubmitted: boolean;
  pendingLock?: boolean;
  /** Antragsportal: Rückzugsgrund, solange die Karte nicht in der Zurückgezogen-Spalte liegt. */
  withdrawn?: string | null;
  /** Antragsportal: neue Fassung noch nicht als gesehen markiert. */
  amended?: boolean;
  deadline: string | null;
  meeting: string | null;
  assignees: { id: number; name: string; avatarPath: string | null }[];
  fields?: Record<string, string | number | null>;
  searchText: string; // serverseitig: alle durchsuchbaren Felder, lowercase
};

type StatusCol = {
  id: number;
  name: string;
  isArchiveTrigger: boolean;
  /** Display-only column markers (DESIGN.md §8.5). */
  markers?: { lock?: boolean; done?: boolean; receipt?: boolean; receiptTarget?: boolean; completed?: boolean };
};
type Member = {
  id: number;
  username: string;
  name: string | null;
  avatarPath: string | null;
};

function buildCols(
  statuses: StatusCol[],
  cards: KanbanCard[],
): Record<number, number[]> {
  const map: Record<number, number[]> = {};
  for (const s of statuses) map[s.id] = [];
  for (const c of cards) (map[c.statusId] ??= []).push(c.id);
  return map;
}

export function KanbanBoard({
  statuses,
  cards,
  visible,
  priorities,
  members,
  preferenceKey,
  viewCookie,
  canEdit = true,
  officeMoveRules,
  finalStatusIds = [],
  closedStatusIds = [],
  bookedCardIds = [],
}: {
  statuses: StatusCol[];
  cards: KanbanCard[];
  visible: string[];
  priorities: PriorityOption[];
  members: Member[];
  preferenceKey?: string;
  /** Vom Server aus dem Cookie gelesene Ansicht samt Schlüssel zum Fortschreiben. */
  viewCookie?: { boardId: number; userId: number; initial: BoardView };
  canEdit?: boolean;
  officeMoveRules?: OfficeMoveRules | null;
  /** Spalten „Verfallen“/„Abgelehnt“: Karten mit Kassenbuch-Buchungen dürfen nicht dorthin. */
  finalStatusIds?: number[];
  /** Done- und Abschlussspalten: Karten dort sind nicht mehr überfällig. */
  closedStatusIds?: number[];
  bookedCardIds?: number[];
}) {
  const router = useRouter();
  const [view, setView] = useState<BoardView>(viewCookie?.initial ?? "kanban");
  const viewBoardId = viewCookie?.boardId, viewUserId = viewCookie?.userId;
  function rememberView(next: BoardView) {
    if (viewBoardId == null || viewUserId == null) return;
    const current = document.cookie.split("; ").find((entry) => entry.startsWith(`${BOARD_VIEW_COOKIE}=`))?.slice(BOARD_VIEW_COOKIE.length + 1);
    document.cookie = `${BOARD_VIEW_COOKIE}=${withBoardView(current, viewBoardId, viewUserId, next)}; path=/intern/board; max-age=31536000; samesite=lax`;
  }
  // Vor dem ersten Zeichnen, damit beim Wechsel zum Board nichts umspringt.
  useLayoutEffect(() => {
    try {
      const saved = preferenceKey ? localStorage.getItem(`${preferenceKey}:view`) : null;
      if (!isBoardView(saved)) return;
      setView(saved);
      rememberView(saved);
    } catch { /* Storage may be unavailable in private browsing. */ }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [preferenceKey]);
  function changeView(next: BoardView) {
    setView(next);
    rememberView(next);
    try { if (preferenceKey) localStorage.setItem(`${preferenceKey}:view`, next); } catch { /* Optional preference. */ }
  }
  const priorityMap = useMemo<PriorityMap>(() => Object.fromEntries(
    priorities.map((p) => [p.id, { label: p.label, color: p.color }]),
  ), [priorities]);

  const [cardById, setCardById] = useState<Map<number, KanbanCard>>(
    () => new Map(cards.map((c) => [c.id, c])),
  );
  const [cols, setCols] = useState<Record<number, number[]>>(() =>
    buildCols(statuses, cards),
  );
  const [activeId, setActiveId] = useState<number | null>(null);
  const justDragged = useRef(false);
  const dragging = useRef(false);
  const startOrder = useRef("");
  const dragStartCols = useRef<Record<number, number[]> | null>(null);
  const [moveError, setMoveError] = useState("");
  const canMoveCard = (card: KanbanCard, target: number) => canEdit || officeCanMove(officeMoveRules, card.statusId, target);
  // Server Actions laufen nacheinander: Die Antwort auf die erste von zwei schnellen
  // Bewegungen kennt die zweite noch nicht und darf sie nicht zurücksetzen.
  const pendingMoves = useRef(0);
  const skippedUpdate = useRef(false);
  const latest = useRef({ cards, statuses, cols });
  latest.current = { cards, statuses, cols };
  function restoreCards() {
    setCardById(new Map(latest.current.cards.map(card => [card.id, card])));
    setCols(buildCols(latest.current.statuses, latest.current.cards));
  }
  /** Stellt nur die Spaltenordnung vor dem aktuellen Drag wieder her, ohne laufende Moves anderer Karten zu überschreiben. */
  function revertCurrentDrag() {
    if (pendingMoves.current > 0 && dragStartCols.current) {
      setCols(dragStartCols.current);
      dragStartCols.current = null;
      return;
    }
    dragStartCols.current = null;
    restoreCards();
  }

  // Filter (rein clientseitig)
  const [q, setQ] = useState("");
  const [fPriority, setFPriority] = useState("");
  const [fAssignee, setFAssignee] = useState(""); // "" | "none" | userId
  const [fOverdue, setFOverdue] = useState(false);

  // Server-Daten übernehmen, NUR wenn sich die cards-Prop wirklich ändert
  // (neue Karte, Reload, persistierte Reihenfolge). Nicht an activeId koppeln:
  // sonst würde der Effekt beim Loslassen mit noch-alten Daten laufen und die
  // optimistische Reihenfolge kurz auf den Ausgangszustand zurücksetzen.
  useEffect(() => {
    if (pendingMoves.current > 0) skippedUpdate.current = true;
    if (dragging.current || pendingMoves.current > 0) return;
    setCardById(new Map(cards.map((c) => [c.id, c])));
    setCols(buildCols(statuses, cards));
  }, [cards, statuses]);

  // Mit der Tastatur: hoch/runter zur Nachbarkarte, links/rechts in die nächste
  // Spalte, in die die Karte darf.
  const keyboardCoordinates: KeyboardCoordinateGetter = (event, { context: { active, droppableRects } }) => {
    // Der Sensor behält diese Funktion vom Beginn des Ziehens, die Spalten ändern sich dabei.
    const current = latest.current.cols;
    const step = { ArrowUp: -1, ArrowLeft: -1, ArrowDown: 1, ArrowRight: 1 }[event.code];
    const id = Number(active?.id), from = statuses.find(status => current[status.id]?.includes(id))?.id, card = cardById.get(id);
    if (!step || from == null || !card) return;
    event.preventDefault();
    const visibleIds = (statusId: number) => (current[statusId] ?? []).filter(other => { const c = cardById.get(other); return c && matches(c); });
    let target: UniqueIdentifier | undefined;
    if (event.code === "ArrowUp" || event.code === "ArrowDown") {
      const ids = visibleIds(from);
      target = ids[ids.indexOf(id) + step];
    } else {
      const order = statuses.map(status => status.id);
      let index = order.indexOf(from) + step;
      while (order[index] != null && !canMoveCard(card, order[index])) index += step;
      if (order[index] == null) return;
      const ids = visibleIds(order[index]);
      let at = Math.min(Math.max(0, visibleIds(from).indexOf(id)), ids.length - 1);
      // Auf gleicher Höhe ist die Zielspalte vielleicht noch nicht gezeichnet: dann ihre unterste gezeichnete Karte.
      if (at >= 0) while (at > 0 && !droppableRects.has(ids[at])) at--;
      target = at >= 0 ? ids[at] : `col-${order[index]}`;
    }
    const rect = target == null ? undefined : droppableRects.get(target);
    return rect && { x: rect.left, y: rect.top };
  };
  // Touch erst nach kurzem Halten: Die Karten füllen auf dem Handy fast die ganze
  // Fläche, eine Wischbewegung soll dort scrollen und nicht verschieben.
  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 6 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 250, tolerance: 8 } }),
    useSensor(KeyboardSensor, { coordinateGetter: keyboardCoordinates, keyboardCodes: { start: ["Space"], cancel: ["Escape"], end: ["Space", "Enter"] } }),
  );
  const visibleSet = useMemo(() => new Set(visible), [visible]);
  const today = todayInBerlin();

  const showPriorityFilter = visibleSet.has("priority");
  const showAssigneeFilter = visibleSet.has("assignee");
  const showOverdueFilter = visibleSet.has("deadline");
  const filtersActive =
    q.trim() !== "" || fPriority !== "" || fAssignee !== "" || fOverdue;

  function matches(card: KanbanCard): boolean {
    if (q.trim()) {
      // Über ALLE Felder suchen (serverseitig vorberechneter searchText).
      if (!card.searchText.includes(q.trim().toLowerCase())) return false;
    }
    if (fPriority && String(card.priorityId ?? "") !== fPriority) return false;
    if (fAssignee) {
      if (fAssignee === "none") {
        if (card.assignees.length > 0) return false;
      } else if (!card.assignees.some((a) => String(a.id) === fAssignee))
        return false;
    }
    if (fOverdue) {
      if (!card.deadline || card.deadline >= today || closedStatusIds.includes(card.statusId)) return false;
    }
    return true;
  }

  // Nur Spalten, deren Karten sich geändert haben, erhalten eine neue Liste. Sonst
  // zeichnete jeder Platzwechsel beim Ziehen alle Spalten mit allen Karten neu.
  const filterKey = JSON.stringify([q.trim().toLowerCase(), fPriority, fAssignee, fOverdue, today, closedStatusIds]);
  const drawnCols = useRef<{ key: string; cardById: typeof cardById; source: Record<number, number[]>; ids: Record<number, number[]> } | null>(null);
  const known = drawnCols.current?.key === filterKey && drawnCols.current.cardById === cardById ? drawnCols.current : null;
  const matchingCols: Record<number, number[]> = {};
  for (const { id } of statuses) matchingCols[id] = known?.ids[id] && known.source[id] === cols[id] ? known.ids[id]
    : (cols[id] ?? []).filter((cardId) => { const card = cardById.get(cardId); return card && matches(card); });
  drawnCols.current = { key: filterKey, cardById, source: cols, ids: matchingCols };

  const resultFocusKey = filtersActive ? JSON.stringify([q.trim().toLowerCase(), fPriority, fAssignee, fOverdue]) : "";
  const kanbanViewport = useRef<HTMLDivElement>(null);
  // Zurück von einer Karte: dieselbe Spalte wieder zeigen. Gilt einmal, sonst beginnt das Board vorn.
  useLayoutEffect(() => {
    if (view !== "kanban" || !kanbanViewport.current) return;
    try {
      const [key, left] = JSON.parse(sessionStorage.getItem(KANBAN_SCROLL) ?? "[]") as [string?, number?];
      if (key !== preferenceKey || !Number.isFinite(left)) return;
      sessionStorage.removeItem(KANBAN_SCROLL);
      kanbanViewport.current.scrollLeft = left!;
    } catch {}
  }, [view, preferenceKey]);
  const firstMatchingStatus = statuses.find(st => matchingCols[st.id].length > 0)?.id;
  useEffect(() => {
    if (!resultFocusKey || view !== "kanban") return;
    const viewport = kanbanViewport.current;
    const column = viewport?.querySelector<HTMLElement>(`[data-status-id="${firstMatchingStatus}"]`);
    if (viewport && column) {
      viewport.scrollLeft += column.getBoundingClientRect().left - viewport.getBoundingClientRect().left;
    }
  }, [resultFocusKey, view, firstMatchingStatus]);

  // Eigene Kollisionserkennung: zuerst pointer-basiert (was liegt direkt unter
  // dem Cursor?). Das macht auch LEERE, hohe Spalten zuverlässig als Ziel
  // erkennbar — closestCorners verfehlte sie, weil ihre Ecken weit vom Cursor
  // entfernt sind. Liegt der Cursor über einer Karte → diese (präzises
  // Einsortieren); liegt er nur über dem leeren Spaltenbereich → die Spalte
  // (ans Ende). Fallback: rectIntersection.
  const collisionDetection: CollisionDetection = (args) => {
    // Erst die Spalte unter dem Cursor suchen, dann nur deren Karten prüfen: Das läuft bei jeder Mausbewegung.
    const columns = args.droppableContainers.filter((c) => typeof c.id === "string");
    const column = pointerWithin({ ...args, droppableContainers: columns })[0];
    const inColumn = column && new Set<UniqueIdentifier>(cols[Number(String(column.id).slice(4))]);
    const pointer = inColumn
      ? [...pointerWithin({ ...args, droppableContainers: args.droppableContainers.filter((c) => inColumn.has(c.id)) }), column]
      : pointerWithin(args);
    if (pointer.length > 0) {
      const card = pointer.find((c) => typeof c.id === "number");
      if (card) return [card];
      const col = pointer.find(
        (c) => typeof c.id === "string" && String(c.id).startsWith("col-"),
      );
      if (col) return [col];
      return [pointer[0]];
    }
    const rect = rectIntersection(args);
    const overId = getFirstCollision(rect, "id");
    return overId != null ? [{ id: overId }] : [];
  };

  function containerOfCard(id: number): number | null {
    for (const s of statuses) if (cols[s.id]?.includes(id)) return s.id;
    return null;
  }
  function containerOf(overId: UniqueIdentifier | undefined): number | null {
    if (overId == null) return null;
    if (typeof overId === "string" && overId.startsWith("col-")) {
      return Number(overId.slice(4));
    }
    return containerOfCard(Number(overId));
  }

  function onDragStart(e: DragStartEvent) {
    const card = cardById.get(Number(e.active.id));
    if (!card || !statuses.some(status => canMoveCard(card, status.id))) return;
    setMoveError("");
    justDragged.current = true;
    dragging.current = true;
    startOrder.current = (cols[card.statusId] ?? []).join();
    dragStartCols.current = cols;
    setActiveId(Number(e.active.id));
  }

  // Live während des Ziehens umsortieren — sowohl innerhalb einer Spalte als
  // auch zwischen Spalten. So sitzt die Karte beim Loslassen bereits richtig
  // und springt nicht.
  function onDragOver(e: DragOverEvent) {
    const { active, over } = e;
    if (!over) return;
    const aId = Number(active.id);
    const from = containerOfCard(aId);
    const to = containerOf(over.id);
    if (from == null || to == null) return;
    const card = cardById.get(aId);
    if (!card || !canMoveCard(card, to)) return;

    setCols((prev) => {
      const fromItems = prev[from] ?? [];
      const toItems = prev[to] ?? [];

      if (from === to) {
        // gleiche Spalte: nur über einer anderen Karte neu anordnen
        if (typeof over.id === "string") return prev;
        const oldIndex = fromItems.indexOf(aId);
        const overIndex = fromItems.indexOf(Number(over.id));
        if (oldIndex < 0 || overIndex < 0 || oldIndex === overIndex) return prev;
        return { ...prev, [to]: arrayMove(fromItems, oldIndex, overIndex) };
      }

      // andere Spalte: an Zielposition einfügen
      let idx = toItems.length;
      if (typeof over.id !== "string") {
        const oi = toItems.indexOf(Number(over.id));
        if (oi >= 0) idx = oi;
      }
      return {
        ...prev,
        [from]: fromItems.filter((x) => x !== aId),
        [to]: [...toItems.slice(0, idx), aId, ...toItems.slice(idx)],
      };
    });
  }

  function onDragEnd(e: DragEndEvent) {
    const { active, over } = e;
    dragging.current = false;
    setActiveId(null);
    setTimeout(() => {
      justDragged.current = false;
    }, 60);
    const aId = Number(active.id);
    // onDragOver hat bereits live umsortiert → aktuelle Spalte/Reihenfolge übernehmen.
    const to = containerOfCard(aId);
    const card = cardById.get(aId);
    const dropTarget = over ? containerOf(over.id) : null;
    if (to == null || !card || dropTarget == null || !canMoveCard(card, dropTarget) || !canMoveCard(card, to)) { revertCurrentDrag(); return; }
    if (card.statusId !== to && finalStatusIds.includes(to) && bookedCardIds.includes(card.id)) {
      setMoveError("Karten mit Buchungen im Kassenbuch können nicht nach „Verfallen“, „Abgelehnt“ oder „Zurückgezogen“ verschoben werden.");
      revertCurrentDrag();
      return;
    }
    // Kurz gehalten oder aufgenommen, aber nicht bewegt: nichts zu speichern.
    if (card.statusId === to && (cols[to] ?? []).join() === startOrder.current) {
      dragStartCols.current = null;
      if (!pendingMoves.current) restoreCards();
      return;
    }
    dragStartCols.current = null;
    if (card && card.statusId !== to) {
      const next = new Map(cardById);
      next.set(aId, { ...card, statusId: to });
      setCardById(next);
    }

    pendingMoves.current++;
    const failed = (message: string) => {
      pendingMoves.current--;
      setMoveError(message);
      restoreCards();
      router.refresh();
    };
    void moveCardAction(aId, to, cols[to] ?? []).then((result) => {
      if (result.error) return failed(result.error);
      if (--pendingMoves.current > 0 || !skippedUpdate.current) return;
      skippedUpdate.current = false;
      router.refresh();
    }, (error: unknown) => failed(actionErrorText(error, "Der Statuswechsel ist nicht erlaubt oder konnte nicht gespeichert werden. Bitte erneut laden.")));
  }

  const openCard = useCallback((id: number) => {
    if (justDragged.current) return;
    try { sessionStorage.setItem(KANBAN_SCROLL, JSON.stringify([preferenceKey, kanbanViewport.current?.scrollLeft ?? 0])); } catch {}
    router.push(`/intern/card/${id}`);
  }, [preferenceKey, router]);

  const activeCard = activeId != null ? cardById.get(activeId) ?? null : null;

  return (
    <div data-live-refresh-block={activeId!=null}>
      <div data-live-refresh-filter className="card mb-5 flex flex-wrap items-end gap-x-3 gap-y-3 p-3.5">
        <div className={segmentedGroupClass} role="group" aria-label="Board-Ansicht">
          {([["kanban", "Kanban"], ["list", "Liste"], ["table", "Tabelle"], ["calendar", "Kalender"]] as const).map(([key, label]) => (
            <button key={key} type="button" aria-pressed={view === key}
              className={segmentClass(view === key)} onClick={() => changeView(key)}>{label}</button>
          ))}
        </div>
        <div className="w-full sm:w-64">
          <label className="sr-only" htmlFor="board-search">Suche</label>
          <div className="relative">
            <Icon icon={Search} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted" />
            <input
              id="board-search"
              className="input pl-9"
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="Alle Felder durchsuchen …"
              aria-label="Suche"
            />
          </div>
        </div>
        {showAssigneeFilter && (
          <div className="w-full sm:w-48">
            <label className="label">Zugewiesen</label>
            <Select ariaLabel="Zugewiesen"
              value={fAssignee}
              onChange={setFAssignee}
              options={[
                { value: "", label: "Alle" },
                { value: "none", label: "Niemand" },
                ...members.map((m) => ({
                  value: String(m.id),
                  label: m.name || m.username,
                })),
              ]}
            />
          </div>
        )}
        {/* Priorität + „Nur überfällig" auf Mobil nebeneinander; ab sm: löst sich
            der Wrapper per display:contents auf → Desktop-Layout unverändert. */}
        {(showPriorityFilter || showOverdueFilter) && (
          <div className="flex w-full items-end gap-2 sm:contents">
            {showPriorityFilter && (
              <div className="flex-1 sm:w-44 sm:flex-none">
                <label className="label">Priorität</label>
                <Select ariaLabel="Priorität"
                      value={fPriority}
                  onChange={setFPriority}
                  options={[
                    { value: "", label: "Alle" },
                    ...priorities.map((p) => ({
                      value: String(p.id),
                      label: p.label,
                    })),
                  ]}
                />
              </div>
            )}
            {showOverdueFilter && (
              <label className={clsx(
                "inline-flex h-9 shrink-0 cursor-pointer select-none items-center gap-1.5 rounded-lg border px-3 text-sm font-medium shadow-xs transition-colors duration-fast",
                fOverdue ? "border-danger-200 bg-danger-50 text-danger-800" : "border-strong bg-surface text-neutral-700 hover:bg-surface-hover",
              )}>
                <input
                  type="checkbox"
                  className="h-4 w-4"
                  checked={fOverdue}
                  onChange={(e) => setFOverdue(e.target.checked)}
                />
                Nur überfällig
              </label>
            )}
          </div>
        )}
        {filtersActive && (
          <button
            type="button"
            className="btn-ghost"
            onClick={() => {
              setQ("");
              setFPriority("");
              setFAssignee("");
              setFOverdue(false);
            }}
          >
            <Icon icon={RotateCcw} />
            Zurücksetzen
          </button>
        )}
      </div>

      {moveError && <p role="alert" className="mb-3 text-sm text-red-700">{moveError}</p>}
      {view === "kanban" && filtersActive && firstMatchingStatus == null && <p role="status" className="mb-3 flex items-center gap-2 text-sm text-muted"><Icon icon={X} />Keine Karten für die aktuelle Auswahl.</p>}
      {view !== "kanban" ? (
        <BoardViews closedStatusIds={closedStatusIds} officeMoveRules={officeMoveRules} canEdit={canEdit} resultFocusKey={resultFocusKey} view={view} cards={statuses.flatMap(st => (cols[st.id] ?? []).flatMap(id => {
          const card = cardById.get(id);
          return card && matches(card) ? [card] : [];
        }))} statuses={statuses} visible={visible} priorities={priorities} preferenceKey={preferenceKey}
          onMove={async (cardId, statusId) => {
            setMoveError("");
            const card = cardById.get(cardId);
            if (!card || !canMoveCard(card, statusId)) return;
            if (card.statusId !== statusId && finalStatusIds.includes(statusId) && bookedCardIds.includes(card.id)) { setMoveError("Karten mit Buchungen im Kassenbuch können nicht nach „Verfallen“, „Abgelehnt“ oder „Zurückgezogen“ verschoben werden."); return; }
            const result = await moveCardAction(cardId, statusId, [...(cols[statusId] ?? []).filter(id => id !== cardId), cardId]);
            if (result.error) setMoveError(result.error);
            router.refresh();
          }} />
      ) : <DndContext
        id="dnd-kanban"
        accessibility={SORT_ACCESSIBILITY}
        sensors={sensors}
        collisionDetection={collisionDetection}
        autoScroll={AUTO_SCROLL}
        onDragStart={onDragStart}
        onDragOver={onDragOver}
        onDragEnd={onDragEnd}
        onDragCancel={() => {
          dragging.current = false;
          setActiveId(null);
          revertCurrentDrag();
          justDragged.current = false;
        }}
      >
        <div ref={kanbanViewport} className="-mx-4 flex gap-3 overflow-x-auto px-4 pb-4 md:-mx-6 md:px-6 xl:-mx-8 xl:px-8" aria-label="Kanban-Spalten">
          {statuses.map((st) => {
            const ids = matchingCols[st.id];
            return (
              <Column
                key={st.id}
                officeMoveRules={officeMoveRules}
                canEdit={canEdit}
                status={st}
                closed={closedStatusIds.includes(st.id)}
                cardIds={ids}
                cardById={cardById}
                activeId={activeId != null && ids.includes(activeId) ? activeId : null}
                visibleSet={visibleSet}
                priorityMap={priorityMap}
                onOpen={openCard}
              />
            );
          })}
        </div>
        <DragOverlay dropAnimation={null} style={OVERLAY_STYLE}>
          {activeCard ? (
            <CardView
              card={activeCard}
              visibleSet={visibleSet}
              priorityMap={priorityMap}
              dragging
            />
          ) : null}
        </DragOverlay>
      </DndContext>}
    </div>
  );
}

const Column = memo(function Column({
  status,
  closed,
  cardIds,
  cardById,
  activeId,
  canEdit,
  officeMoveRules,
  visibleSet,
  priorityMap,
  onOpen,
}: {
  canEdit: boolean;
  officeMoveRules?: OfficeMoveRules | null;
  status: StatusCol;
  closed: boolean;
  cardIds: number[];
  cardById: Map<number, KanbanCard>;
  /** Gerade gezogene Karte dieser Spalte; sie bleibt gezeichnet, auch wenn sie ans Ende einer langen Spalte rückt. */
  activeId: number | null;
  visibleSet: Set<string>;
  priorityMap: PriorityMap;
  onOpen: (id: number) => void;
}) {
  const { setNodeRef, isOver } = useDroppable({ id: `col-${status.id}` });
  const { limit, extend, more } = usePartialList(`col-${status.id}`, cardIds.length, COLUMN_STEP);
  const activeIndex = activeId == null ? -1 : cardIds.indexOf(activeId);
  const trailingActive = activeId != null && activeIndex >= limit && limit < cardIds.length;
  const headIds = useMemo(() => (limit >= cardIds.length ? cardIds : cardIds.slice(0, limit)), [cardIds, limit]);
  const shownIds = useMemo(() => (trailingActive ? [...headIds, activeId!] : headIds), [headIds, trailingActive, activeId]);
  // Mit den Pfeiltasten bis kurz vor das gezeichnete Ende (oder ans Ende): rechtzeitig die nächsten Karten bereitstellen.
  const nearEnd = !!more && activeIndex >= limit - 3;
  useEffect(() => { if (nearEnd) extend(); }, [nearEnd, extend]);
  const markers: { icon: typeof Lock; label: string }[] = [
    ...(status.isArchiveTrigger ? [{ icon: CloudUpload, label: "Nextcloud-Archiv-Trigger" }] : []),
    ...(status.markers?.lock ? [{ icon: Lock, label: "Sperrspalte" }] : []),
    ...(status.markers?.completed ? [{ icon: Banknote, label: "Zahlungsabschluss" }] : []),
    ...(status.markers?.done ? [{ icon: CircleCheckBig, label: "Done-Spalte (automatisches Archiv)" }] : []),
    ...(status.markers?.receipt ? [{ icon: Receipt, label: "Quittungsquelle" }] : []),
    ...(status.markers?.receiptTarget ? [{ icon: Receipt, label: "Ziel nach Quittungseinreichung" }] : []),
  ];
  return (
    <div
      ref={setNodeRef}
      data-status-id={status.id}
      className={clsx(
        "flex w-[304px] shrink-0 flex-col rounded-2xl p-2.5 transition-[background-color,border-color,box-shadow] duration-fast md:max-h-[calc(100vh-12.5rem)]",
        isOver ? "border border-brand-400 bg-brand-50/75 shadow-sm" : "border border-subtle/90 bg-sunken/80",
      )}
    >
      <div className="mb-2.5 flex h-8 shrink-0 items-center justify-between gap-2 px-1.5">
        <h3 className="min-w-0 truncate text-sm font-semibold text-primary" title={status.name}>{status.name}</h3>
        <div className="flex shrink-0 items-center gap-1.5">
          {markers.map((marker) => (
            <span key={marker.label} title={marker.label} aria-label={marker.label} role="img" className="text-muted">
              <Icon icon={marker.icon} size={14} />
            </span>
          ))}
          <span className="inline-flex h-5 min-w-6 items-center justify-center rounded-full bg-surface px-1.5 text-2xs font-semibold tabular-nums text-primary shadow-xs ring-1 ring-inset ring-subtle">
            {cardIds.length}
          </span>
        </div>
      </div>
      <SortableContext items={shownIds} strategy={verticalListSortingStrategy}>
        {/* Innenabstand oben/seitlich mit Gegenversatz: Die angehobene Hover-Karte
            (Versatz, Rahmen, Schatten) wird vom Scrollcontainer nicht abgeschnitten. */}
        <div className="-mx-1.5 -mt-1 flex min-h-[64px] flex-1 flex-col gap-2 px-1.5 pb-1.5 pt-1 md:overflow-y-auto">
          {headIds.map((id) => {
            const c = cardById.get(id);
            return c ? (
              <SortableCard
                key={id}
                canEdit={canEdit || !!officeMoveRules?.targetStatusIds.some(target => officeCanMove(officeMoveRules, c.statusId, target))}
                card={c}
                closed={closed}
                visibleSet={visibleSet}
                priorityMap={priorityMap}
                onOpen={onOpen}
              />
            ) : null;
          })}
          {more}
          {trailingActive && (() => {
            const c = cardById.get(activeId!);
            return c ? (
              <SortableCard
                key={activeId!}
                canEdit={canEdit || !!officeMoveRules?.targetStatusIds.some(target => officeCanMove(officeMoveRules, c.statusId, target))}
                card={c}
                closed={closed}
                visibleSet={visibleSet}
                priorityMap={priorityMap}
                onOpen={onOpen}
              />
            ) : null;
          })()}
        </div>
      </SortableContext>
    </div>
  );
});

function SortableCard({
  card,
  closed,
  canEdit,
  visibleSet,
  priorityMap,
  onOpen,
}: {
  canEdit: boolean;
  card: KanbanCard;
  closed: boolean;
  visibleSet: Set<string>;
  priorityMap: PriorityMap;
  onOpen: (id: number) => void;
}) {
  const {
    attributes,
    listeners,
    setNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: card.id, disabled: !canEdit });
  return (
    <div
      ref={setNodeRef}
      style={{ transform: CSS.Transform.toString(transform), transition }}
      {...attributes}
      // Auch ohne Schreibrecht lässt sich die Karte öffnen.
      aria-disabled={undefined}
      aria-describedby={canEdit ? attributes["aria-describedby"] : undefined}
      aria-roledescription={canEdit ? attributes["aria-roledescription"] : undefined}
      {...listeners}
      onKeyDown={(event) => {
        if (!isDragging && (event.key === "Enter" || (event.key === " " && !canEdit))) {
          event.preventDefault();
          onOpen(card.id);
        } else listeners?.onKeyDown?.(event);
      }}
      onClick={() => onOpen(card.id)}
      className={clsx(
        "rounded-xl border bg-surface p-3.5 shadow-xs transition-[border-color,box-shadow] duration-fast hover:shadow-md focus-visible:shadow-focus focus-visible:outline-none",
        canEdit ? "cursor-grab touch-manipulation select-none [-webkit-touch-callout:none] active:cursor-grabbing" : "cursor-pointer",
        card.withdrawn ? "border-danger-600 bg-danger-50 ring-1 ring-danger-600/30" : card.pendingLock ? "border-danger-600 ring-1 ring-danger-600/30" : card.resubmitted
          ? "border-warning-300 hover:border-warning-500"
          : "border-subtle hover:border-brand-300/80",
        isDragging && "border-2 border-dashed border-brand-300 bg-brand-50/50 shadow-none [&>*]:invisible",
      )}
    >
      {card.withdrawn && <p className="mb-2 rounded-md bg-surface px-2 py-1 text-xs font-semibold text-red-700 ring-1 ring-inset ring-danger-200"><Icon icon={RotateCcw} size={14} className="mr-1 inline align-[-0.15em]" />Zurückgezogen: {card.withdrawn}</p>}
      {card.pendingLock && <p className="mb-2 inline-flex h-6 items-center gap-1 rounded-md bg-danger-50 px-2 text-xs font-semibold text-red-700 ring-1 ring-inset ring-danger-200"><Icon icon={LockKeyhole} size={14} />Sperrbestätigung ausstehend</p>}
      <CardView card={card} closed={closed} visibleSet={visibleSet} priorityMap={priorityMap} />
    </div>
  );
}

/** Beim Ziehen und Suchen zeichnet das Board alle Karten neu; ihr Inhalt bleibt dabei unverändert. */
const CardView = memo(function CardView({
  card,
  closed = false,
  visibleSet,
  priorityMap,
  dragging,
}: {
  card: KanbanCard;
  closed?: boolean;
  visibleSet: Set<string>;
  priorityMap: PriorityMap;
  dragging?: boolean;
}) {
  const prio =
    card.priorityId != null ? priorityMap[card.priorityId] : undefined;
  const overdue =
    !closed && card.deadline != null && card.deadline < todayInBerlin();
  const todayYear = todayInBerlin().slice(0, 4);
  const short = (value: string) => {
    const [y, m, d] = value.split("-");
    return y && m && d ? (y === todayYear ? `${d}.${m}.` : `${d}.${m}.${y}`) : value;
  };
  const hasMeta =
    (visibleSet.has("deadline") && !!card.deadline) ||
    (visibleSet.has("meeting") && !!card.meeting) ||
    (visibleSet.has("assignee") && card.assignees.length > 0);
  return (
    <div
      className={clsx(
        dragging &&
          "rotate-1 cursor-grabbing rounded-xl border border-brand-300 bg-surface p-3.5 shadow-lg ring-2 ring-brand-400/70",
      )}
    >
      {visibleSet.has("number") && card.number && (
        <div className="mb-1 inline-flex max-w-full items-center rounded-md bg-brand-50 px-1.5 py-0.5 tabular-nums text-2xs font-semibold text-brand-700 ring-1 ring-inset ring-brand-200/70 [overflow-wrap:anywhere]">{card.number}</div>
      )}
      <div className="line-clamp-3 break-words text-sm font-medium text-primary">{card.title}</div>
      {visibleSet.has("applicant") && card.applicant && (
        <div className="mt-0.5 truncate text-small text-secondary">{card.applicant}</div>
      )}
      {visibleSet.has("submitter_email") && card.fields?.submitter_email && (
        <div className="break-all text-xs text-muted">{card.fields.submitter_email}</div>
      )}
      {(card.resubmitted || card.amended || (visibleSet.has("priority") && prio)) && (
        <div className="mt-2 flex flex-wrap items-center gap-1">
          {card.amended && (
            <span className="inline-flex h-6 items-center gap-1 rounded-md bg-brand-50 px-2 text-xs font-medium text-brand-800 ring-1 ring-inset ring-brand-200">
              <Icon icon={FilePlus2} size={14} />
              Neue Fassung
            </span>
          )}
          {card.resubmitted && (
            <span className="inline-flex h-6 items-center gap-1 rounded-md bg-warning-50 px-2 text-xs font-medium text-warning-800 ring-1 ring-inset ring-warning-200">
              <Icon icon={FilePlus2} size={14} />
              Nachgereicht
            </span>
          )}
          {visibleSet.has("priority") && prio && (
            <span
              className={clsx(
                "inline-flex h-6 items-center rounded-md px-2 text-xs font-medium",
                priorityBadgeClass(prio.color),
              )}
            >
              {prio.label}
            </span>
          )}
        </div>
      )}
      {hasMeta && (
        <div className="mt-2.5 flex items-center justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-xs">
            {visibleSet.has("deadline") && card.deadline && (
              <span
                title={overdue ? `Überfällig · Deadline ${card.deadline}` : `Deadline ${card.deadline}`}
                className={clsx("inline-flex items-center gap-1 tabular-nums", overdue ? "font-medium text-danger-700" : "text-muted")}
              >
                <Icon icon={Clock} size={14} />
                {short(card.deadline)}
              </span>
            )}
            {visibleSet.has("meeting") && card.meeting && (
              <span title={`Sitzung ${card.meeting}`} className="inline-flex items-center gap-1 tabular-nums text-muted">
                <Icon icon={CalendarDays} size={14} />
                {short(card.meeting)}
              </span>
            )}
          </div>
          {visibleSet.has("assignee") && card.assignees.length > 0 && (
            <div className="flex shrink-0 -space-x-1.5" title={card.assignees.map((a) => a.name).join(", ")}>
              {card.assignees.slice(0, 3).map((a) => (
                <span key={a.id} className="rounded-full ring-2 ring-surface">
                  <Avatar
                    username={a.name}
                    src={a.avatarPath ? `/api/avatar/${a.id}` : null}
                    size={24}
                  />
                </span>
              ))}
              {card.assignees.length > 3 && (
                <span className="inline-flex h-6 min-w-6 items-center justify-center rounded-full bg-neutral-150 px-1 text-2xs font-semibold text-secondary ring-2 ring-surface">
                  +{card.assignees.length - 3}
                </span>
              )}
              <span className="sr-only">Zugewiesen: {card.assignees.map((a) => a.name).join(", ")}</span>
            </div>
          )}
        </div>
      )}
    </div>
  );
});
