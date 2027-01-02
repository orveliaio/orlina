// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

"use client";

import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { isCalendarDate, todayInBerlin } from "@/lib/dates";
import { clsx } from "clsx";
import { CalendarDays, ChevronLeft, ChevronRight } from "lucide-react";
import { Icon } from "./ui/Icon";
import { AnchoredPopover } from "./AnchoredPopover";
import { useServerValue } from "./useServerValue";

const WEEKDAYS = ["Mo", "Di", "Mi", "Do", "Fr", "Sa", "So"];
const MONTHS = [
  "Januar",
  "Februar",
  "März",
  "April",
  "Mai",
  "Juni",
  "Juli",
  "August",
  "September",
  "Oktober",
  "November",
  "Dezember",
];

// Calendar cells are days, not instants in the browser's local time zone.
// setUTCFullYear also preserves four-digit years below 0100.
function calendarDay(year: number, month: number, day: number): Date {
  const date = new Date(0);
  date.setUTCFullYear(year, month, day);
  return date;
}
function toISO(d: Date): string {
  return d.toISOString().slice(0, 10);
}
function parseISO(value: string): Date | null {
  return isCalendarDate(value) ? new Date(value + "T00:00:00Z") : null;
}
function formatDE(value: string): string {
  return isCalendarDate(value) ? value.split("-").reverse().join(".") : "";
}
function sameDay(a: Date | null, b: Date | null): boolean {
  return !!a && !!b && a.getTime() === b.getTime();
}

function sameMonth(a: Date | null, b: Date): boolean {
  return !!a && a.getUTCFullYear() === b.getUTCFullYear() && a.getUTCMonth() === b.getUTCMonth();
}

export function DatePicker({
  value,
  defaultValue,
  onChange,
  name,
  placeholder = "Datum wählen…",
  disabled,
  className,
  ariaLabel,
  portal = true,
  minDate,
  maxDate,
}: {
  value?: string;
  defaultValue?: string;
  onChange?: (value: string) => void;
  name?: string;
  placeholder?: string;
  disabled?: boolean;
  className?: string;
  ariaLabel?: string;
  portal?: boolean;
  minDate?:string;
  maxDate?:string;
}) {
  const isControlled = value !== undefined;
  const [internal, setInternal] = useServerValue(defaultValue ?? "");
  const current = isControlled ? (value as string) : internal;
  const [open, setOpen] = useState(false);
  const valueId = useId();
  const ref = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const resetValueRef = useRef(defaultValue ?? "");
  useLayoutEffect(() => {
    resetValueRef.current = defaultValue ?? "";
  }, [defaultValue]);

  // Unkontrolliertes Datumsfeld beim nativen Formular-Reset zurücksetzen (sofern nicht unterbunden).
  useEffect(() => {
    if (isControlled) return;
    const form = ref.current?.closest("form");
    if (!form) return;
    const onReset = (event: Event) => {
      queueMicrotask(() => {
        if (!event.defaultPrevented) setInternal(resetValueRef.current);
      });
    };
    form.addEventListener("reset", onReset);
    return () => form.removeEventListener("reset", onReset);
  }, [isControlled, setInternal]);

  const allowed = (date:string) => (!minDate||date>=minDate)&&(!maxDate||date<=maxDate);
  const bounded = (date: Date) => {
    if (minDate && toISO(date) < minDate) return parseISO(minDate) ?? date;
    if (maxDate && toISO(date) > maxDate) return parseISO(maxDate) ?? date;
    return date;
  };
  const selected = parseISO(current);
  const today = parseISO(todayInBerlin())!;
  const [view, setView] = useState<Date>(bounded(selected ?? today));

  function toggle() {
    // Beim Öffnen auf den ausgewählten Monat springen.
    if (!open) setView(bounded(selected ?? today));
    setOpen(!open);
  }
  // Der Kalender hängt je nach Aufruf am Ende der Seite: Der Fokus springt beim
  // Öffnen hinein und beim Schließen zurück.
  const setMenu = useCallback((node: HTMLDivElement | null) => {
    menuRef.current = node;
    (node?.querySelector<HTMLElement>("[data-day-focus]:not(:disabled)") ?? node?.querySelector<HTMLElement>("[data-day]:not(:disabled)") ?? node?.querySelector<HTMLElement>("button:not(:disabled)"))?.focus({ preventScroll: true });
  }, []);
  function onMenuKey(e: ReactKeyboardEvent) {
    if (e.key === "Escape") {
      // Ein umgebender Dialog erkennt daran, dass die Taste schon verbraucht ist.
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
      ref.current?.querySelector("button")?.focus({ preventScroll: true });
    } else if (e.key === "Tab") {
      const buttons = [...(menuRef.current?.querySelectorAll<HTMLElement>("button:not(:disabled)") ?? [])];
      const end = e.shiftKey ? buttons[0] : buttons.at(-1);
      if (document.activeElement !== end) return;
      e.preventDefault();
      (e.shiftKey ? buttons.at(-1) : buttons[0])?.focus();
    }
  }

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node) && !menuRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
        ref.current?.querySelector("button")?.focus({ preventScroll: true });
      }
    };
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDoc);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  function commit(s: string) {
    if(s&&!allowed(s))return;
    if (!isControlled) setInternal(s);
    onChange?.(s);
    setOpen(false);
    ref.current?.querySelector("button")?.focus({ preventScroll: true });
  }

  const year = view.getUTCFullYear();
  const month = view.getUTCMonth();
  const startOffset = (calendarDay(year, month, 1).getUTCDay() + 6) % 7; // Mo=0
  const daysInMonth = calendarDay(year, month + 1, 0).getUTCDate();
  const cells: (Date | null)[] = [];
  for (let i = 0; i < startOffset; i++) cells.push(null);
  for (let d = 1; d <= daysInMonth; d++) cells.push(calendarDay(year, month, d));
  while (cells.length % 7 !== 0) cells.push(null);

  return (
    <div ref={ref} className={clsx("relative", className)}>
      {name && <input type="hidden" name={name} value={current} />}
      <button
        type="button"
        aria-label={ariaLabel}
        aria-describedby={ariaLabel ? valueId : undefined}
        aria-haspopup="dialog"
        aria-expanded={open}
        onKeyDown={e => { if (e.key === "Escape" && open) { e.preventDefault(); e.stopPropagation(); setOpen(false); } }}
        disabled={disabled}
        onClick={() => !disabled && toggle()}
        className={clsx(
          "flex h-9 w-full items-center justify-between gap-2 rounded-lg border border-strong bg-surface px-3 text-left text-sm tabular-nums text-primary shadow-xs transition-[border-color,box-shadow] duration-fast hover:border-neutral-400 focus:outline-none focus-visible:border-brand-500 focus-visible:shadow-focus",
          open && "border-brand-500 shadow-focus",
          // Als Variante statt über `disabled`: gilt so auch in einem gesperrten <fieldset>.
          "disabled:cursor-not-allowed disabled:border-subtle disabled:bg-neutral-50 disabled:text-secondary disabled:hover:border-subtle",
        )}
      >
        <span id={valueId} className={clsx(!current && "text-disabled")}>
          {current ? formatDE(current) : placeholder}
        </span>
        <Icon icon={CalendarDays} className="text-muted" />
      </button>

      {open && (
        <AnchoredPopover anchor={ref} width={288} enabled={portal}>
        <div ref={setMenu} role="dialog" aria-label={ariaLabel ? `${ariaLabel}: Kalender` : "Kalender"} onKeyDown={onMenuKey} className={`${portal ? "w-full" : "absolute z-popover mt-1 w-72"} animate-pop-in rounded-xl border border-subtle bg-surface p-3 shadow-lg`}>
          <div className="mb-2 flex items-center justify-between">
            <button
              type="button"
              onClick={() => setView(calendarDay(year, month - 1, 1))}
              className="inline-flex h-7 w-7 items-center justify-center rounded-lg text-secondary hover:bg-neutral-100 hover:text-primary disabled:cursor-not-allowed disabled:opacity-30"
              aria-label="Vorheriger Monat"
              disabled={(year === 1 && month === 0) || (!!minDate && toISO(calendarDay(year, month, 0)) < minDate)}
            >
              <Icon icon={ChevronLeft} />
            </button>
            <span className="text-sm font-semibold text-primary">
              {MONTHS[month]} {year}
            </span>
            <button
              type="button"
              onClick={() => setView(calendarDay(year, month + 1, 1))}
              className="inline-flex h-7 w-7 items-center justify-center rounded-lg text-secondary hover:bg-neutral-100 hover:text-primary disabled:cursor-not-allowed disabled:opacity-30"
              aria-label="Nächster Monat"
              disabled={(year === 9999 && month === 11) || (!!maxDate && toISO(calendarDay(year, month + 1, 1)) > maxDate)}
            >
              <Icon icon={ChevronRight} />
            </button>
          </div>

          <div className="mb-1 grid grid-cols-7 gap-1 text-center text-xs font-medium text-muted">
            {WEEKDAYS.map((w) => (
              <div key={w}>{w}</div>
            ))}
          </div>

          <div className="grid grid-cols-7 gap-1">
            {cells.map((d, i) =>
              d ? (
                <button
                  key={i}
                  type="button"
                  data-day
                  data-day-focus={sameDay(d, selected) || (!sameMonth(selected, view) && sameDay(d, today)) || undefined}
                  aria-current={sameDay(d, today) ? "date" : undefined}
                  aria-pressed={sameDay(d, selected)}
                  disabled={!allowed(toISO(d))}
                  onClick={() => commit(toISO(d))}
                  className={clsx(
                    "h-9 rounded-lg text-sm tabular-nums transition-colors duration-fast disabled:cursor-not-allowed disabled:text-disabled disabled:hover:bg-transparent",
                    sameDay(d, selected)
                      ? "bg-brand-600 font-semibold text-white"
                      : "text-primary hover:bg-neutral-100",
                    !sameDay(d, selected) &&
                      sameDay(d, today) &&
                      "font-semibold text-brand-700 ring-1 ring-inset ring-brand-300",
                  )}
                >
                  {d.getUTCDate()}
                </button>
              ) : (
                <div key={i} />
              ),
            )}
          </div>

          <div className="mt-2 flex justify-between border-t border-subtle pt-2">
            <button
              type="button"
              disabled={!allowed(toISO(today))}
              onClick={() => commit(todayInBerlin())}
              className="rounded-md px-2 py-1 text-small font-medium text-link hover:bg-brand-50 disabled:cursor-not-allowed disabled:text-disabled disabled:hover:bg-transparent"
            >
              Heute
            </button>
            <button
              type="button"
              onClick={() => commit("")}
              className="rounded-md px-2 py-1 text-small text-secondary hover:bg-neutral-100 hover:text-primary"
            >
              Löschen
            </button>
          </div>
        </div>
        </AnchoredPopover>
      )}
    </div>
  );
}
