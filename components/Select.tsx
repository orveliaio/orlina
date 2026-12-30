// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

"use client";

import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { clsx } from "clsx";
import { Check, ChevronsUpDown } from "lucide-react";
import { Icon } from "./ui/Icon";
import { AnchoredPopover } from "./AnchoredPopover";
import { useServerValue } from "./useServerValue";

export type SelectOption = { value: string; label: string };

export function Select({
  options,
  value,
  defaultValue,
  onChange,
  name,
  placeholder = "Bitte wählen…",
  disabled,
  className,
  id,
  searchable = false,
  searchPlaceholder = "Suchen…",
  ariaLabel,
  portal = true,
}: {
  options: SelectOption[];
  value?: string;
  defaultValue?: string;
  onChange?: (value: string) => void;
  name?: string;
  placeholder?: string;
  disabled?: boolean;
  className?: string;
  id?: string;
  searchable?: boolean;
  searchPlaceholder?: string;
  ariaLabel?: string;
  portal?: boolean;
}) {
  const isControlled = value !== undefined;
  const [internal, setInternal] = useServerValue(defaultValue ?? "");
  const current = isControlled ? value : internal;
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const ref = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuId = useId();
  const searchRef = useRef<HTMLInputElement>(null);
  // Per Pfeiltasten hervorgehobener Eintrag (Index in visibleOptions).
  const [active, setActive] = useState(0);
  const activeRef = useRef<HTMLButtonElement>(null);
  const resetValueRef = useRef(defaultValue ?? "");
  // Synchron in der Layout-Phase aktualisieren, damit ein Commit-Reset von React 19
  // im anschließenden Microtask bereits den neuen Server-Standardwert liest.
  useLayoutEffect(() => {
    resetValueRef.current = defaultValue ?? "";
  }, [defaultValue]);

  // Unkontrollierte Auswahl beim nativen Formular-Reset zurücksetzen (sofern kein Hook das Reset verhindert hat).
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

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node) && !menuRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDoc);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const q = query.trim().toLowerCase();
  // Beim Öffnen: Suchfeld leeren und fokussieren.
  useEffect(() => {
    if (open && searchable) {
      setQuery("");
      searchRef.current?.focus();
    }
  }, [open, searchable]);

  // Beim Öffnen steht die Hervorhebung auf der aktuellen Auswahl (Enter ändert dann nichts), beim Filtern auf dem ersten Treffer.
  useEffect(() => {
    setActive(q ? 0 : Math.max(0, options.findIndex((o) => o.value === current)));
    // Nur Öffnen und Filtern setzen zurück, nicht jede neue Optionsliste.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, q]);
  // Nur die Liste selbst scrollen; `scrollIntoView` verschöbe beim Öffnen auch die Seite.
  useEffect(() => {
    const item = activeRef.current?.parentElement, list = item?.parentElement;
    if (!item || !list) return;
    const above = item.getBoundingClientRect().top - list.getBoundingClientRect().top;
    if (above < 0) list.scrollTop += above;
    else if (above + item.offsetHeight > list.clientHeight) list.scrollTop += above + item.offsetHeight - list.clientHeight;
  }, [active, open]);

  function choose(val: string) {
    if (!isControlled) setInternal(val);
    onChange?.(val);
    close();
  }
  function close() {
    setOpen(false);
    ref.current?.querySelector("button")?.focus({ preventScroll: true });
  }

  const selectedLabel = options.find((o) => o.value === current)?.label;
  const visibleOptions =
    searchable && q
      ? options.filter((o) => o.label.toLowerCase().includes(q))
      : options;

  // Tastatursteuerung: ↑/↓ navigieren, Enter bestätigt, Esc schließt.
  function handleKey(e: ReactKeyboardEvent) {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive((a) => (visibleOptions.length ? Math.min(a + 1, visibleOptions.length - 1) : 0));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((a) => Math.max(a - 1, 0));
    } else if (e.key === "Enter" || (e.key === " " && !searchable)) {
      e.preventDefault();
      const opt = visibleOptions[active];
      if (opt) choose(opt.value);
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      close();
    } else if (e.key === "Tab") {
      // Ohne preventDefault: Vom Auswahlfeld aus geht es normal zum nächsten Element.
      close();
    }
  }

  const activeOptionId = open && visibleOptions[active] ? `${menuId}-opt-${active}` : undefined;
  const menu = <div ref={menuRef} className={`${portal ? "" : "absolute z-popover mt-1.5 "}w-full animate-pop-in rounded-xl border border-subtle bg-surface p-1.5 text-sm shadow-lg`} onKeyDown={e => { if (e.target !== searchRef.current && (e.key === "Escape" || e.key === "Tab")) handleKey(e); }}>
    {searchable && <div className="-mx-1.5 -mt-1.5 mb-1.5 border-b border-subtle bg-surface-hover p-2"><input ref={searchRef} autoFocus={portal} type="text" role="combobox" aria-autocomplete="list" aria-expanded={open} aria-controls={menuId} aria-activedescendant={activeOptionId} value={query} onChange={e => setQuery(e.target.value)} onKeyDown={handleKey} placeholder={searchPlaceholder} aria-label={searchPlaceholder} className="h-8 w-full rounded-lg border border-strong bg-surface px-2.5 text-sm text-primary placeholder:text-disabled focus:border-brand-500 focus:outline-none" /></div>}
    <ul id={menuId} role="listbox" aria-label={ariaLabel} onMouseDown={e => e.preventDefault()} className="max-h-60 overflow-auto">
      {visibleOptions.length === 0 ? <li role="presentation" className="px-2.5 py-2 text-small text-muted">Keine Treffer</li> : visibleOptions.map((o, idx) => <li key={o.value} role="presentation"><button ref={idx === active ? activeRef : null} id={`${menuId}-opt-${idx}`} type="button" tabIndex={-1} role="option" aria-selected={o.value === current} onMouseDown={e => e.preventDefault()} onClick={() => choose(o.value)} onMouseEnter={() => setActive(idx)} className={clsx("flex min-h-9 w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left transition-colors duration-fast", idx === active && "bg-neutral-50", o.value === current ? "bg-selected font-medium text-brand-800" : "text-primary")}><span className="min-w-0 break-words">{o.label}</span>{o.value === current && <Icon icon={Check} size={14} className="text-brand-600" />}</button></li>)}
    </ul>
  </div>;
  return (
    <div ref={ref} className={clsx("relative", className)}>
      {name && <input type="hidden" name={name} value={current} />}
      <button
        type="button"
        id={id}
        aria-label={ariaLabel}
        // Der Name ersetzt den sichtbaren Text; die aktuelle Auswahl bleibt so trotzdem hörbar.
        aria-describedby={ariaLabel ? `${menuId}-value` : undefined}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-activedescendant={!searchable ? activeOptionId : undefined}
        disabled={disabled}
        // Klick, <label htmlFor>, Screenreader und Enter/Space (wenn geschlossen) öffnen/schließen zuverlässig;
        // bei geöffnetem Menü fängt handleKey Enter/Space mit preventDefault ab.
        onClick={() => {
          if (!disabled) setOpen((o) => !o);
        }}
        onKeyDown={(e) => {
          if (disabled) return;
          if (!open) {
            if (e.key === "ArrowDown" || e.key === "ArrowUp") {
              e.preventDefault();
              setOpen(true);
            }
          } else {
            // Bei searchable liegt der Fokus im Suchfeld; ohne Suche navigiert/
            // bestätigt die Tastatur direkt hier auf dem Button.
            handleKey(e);
          }
        }}
        className={clsx(
          "flex h-9 w-full items-center justify-between gap-2 rounded-lg border border-strong bg-surface px-3 text-left text-sm text-primary shadow-xs transition-[border-color,box-shadow] duration-fast hover:border-neutral-400 focus:outline-none focus-visible:border-brand-500 focus-visible:shadow-focus",
          open && "border-brand-500 shadow-focus",
          // Als Variante statt über `disabled`: gilt so auch in einem gesperrten <fieldset>.
          "disabled:cursor-not-allowed disabled:border-subtle disabled:bg-neutral-50 disabled:text-secondary disabled:hover:border-subtle",
        )}
      >
        <span id={`${menuId}-value`} className={clsx("truncate", !selectedLabel && "text-disabled")}>
          {selectedLabel ?? placeholder}
        </span>
        <Icon icon={ChevronsUpDown} className="text-muted" />
      </button>

      {open && (portal ? <AnchoredPopover anchor={ref}>{menu}</AnchoredPopover> : menu)}
    </div>
  );
}
