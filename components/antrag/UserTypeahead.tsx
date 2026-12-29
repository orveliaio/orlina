// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

"use client";

import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { Avatar } from "@/components/Avatar";

type U = {
  id: number;
  username: string;
  name?: string | null;
  avatarPath?: string | null;
};

function avatarSrc(u: U): string | null {
  return u.avatarPath ? `/api/avatar/${u.id}` : null;
}

function label(u: U): string {
  return u.name || u.username;
}

export function UserTypeahead({
  boardId,
  ariaLabel,
  name,
  initial,
  onChange,
}: {
  boardId: number;
  ariaLabel?: string;
  name?: string;
  initial: U | null;
  onChange?: (user: U | null) => void;
}) {
  const [selected, setSelected] = useState<U | null>(initial);
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<U[]>([]);
  const [open, setOpen] = useState(false);
  // „ändern“ öffnet nur die Suche. Die bisherige Person bleibt eingetragen, bis eine andere gewählt ist.
  const [replacing, setReplacing] = useState(false);
  // Per Pfeiltasten hervorgehobener Treffer.
  const [active, setActive] = useState(0);
  const activeRef = useRef<HTMLButtonElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);

  // Beim Klick außerhalb schließen.
  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
        setReplacing(false);
      }
    };
    document.addEventListener("mousedown", onDoc);
    return () => document.removeEventListener("mousedown", onDoc);
  }, [open]);

  function choose(user: U | null) {
    setSelected(user);
    onChange?.(user);
  }

  function pick(u: U) {
    choose(u);
    setOpen(false);
    setReplacing(false);
    setQuery("");
  }

  // Tastatursteuerung: ↑/↓ navigieren, Enter bestätigt, Esc schließt.
  function handleKey(e: ReactKeyboardEvent) {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (!open) setOpen(true);
      else setActive((a) => Math.min(a + 1, results.length - 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((a) => Math.max(a - 1, 0));
    } else if (e.key === "Enter") {
      if (open && results[active]) {
        e.preventDefault();
        pick(results[active]);
      }
    } else if (e.key === "Escape" && open) {
      // Mit sichtbarer Trefferliste schließt Escape nur sie, nicht den Dialog darum.
      if (results.length || replacing) e.preventDefault();
      setOpen(false);
      setReplacing(false);
    }
  }

  useEffect(() => {
    if (!open) return;
    const ctrl = new AbortController();
    const t = setTimeout(async () => {
      try {
        const res = await fetch(
          `/api/board/${boardId}/users?q=${encodeURIComponent(query)}`,
          { signal: ctrl.signal },
        );
        if (res.ok) {
          const data = (await res.json()) as { users: U[] };
          setResults(data.users);
        }
      } catch {
        /* abgebrochen */
      }
    }, 200);
    return () => {
      clearTimeout(t);
      ctrl.abort();
    };
  }, [query, open, boardId]);

  // Hervorhebung bei neuen Treffern zurücksetzen und ins Sichtfeld scrollen.
  useEffect(() => setActive(0), [results]);
  useEffect(() => {
    activeRef.current?.scrollIntoView({ block: "nearest" });
  }, [active]);

  return (
    <div ref={rootRef} className="relative">
      {name && <input type="hidden" name={name} value={selected?.id ?? ""} />}
      {selected && !replacing ? (
        <div className="flex min-h-9 items-center gap-2">
          <span className="inline-flex min-w-0 items-center gap-1.5 [overflow-wrap:anywhere] rounded bg-brand-50 px-2 py-1 text-sm text-brand-700">
            <Avatar username={label(selected)} src={avatarSrc(selected)} size={20} />
            {label(selected)}
          </span>
          <button
            type="button"
            onClick={() => {
              setQuery("");
              setReplacing(true);
              setOpen(true);
            }}
            className="text-xs text-muted hover:text-secondary disabled:hidden"
          >
            ändern
          </button>
          <button
            type="button"
            onClick={() => choose(null)}
            className="text-xs text-muted hover:text-secondary disabled:hidden"
          >
            entfernen
          </button>
        </div>
      ) : (
        <>
          <input
            aria-label={ariaLabel}
            autoFocus={replacing}
            className="input disabled:placeholder:text-transparent"
            placeholder={selected ? `Bisher ${label(selected)}, tippen zum Suchen…` : "Tippen zum Suchen…"}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setOpen(true);
            }}
            onFocus={() => setOpen(true)}
            onBlur={(e) => {
              // Mit Tab verlassen: Es bleibt bei der bisherigen Person.
              if (!rootRef.current?.contains(e.relatedTarget)) setReplacing(false);
            }}
            onKeyDown={handleKey}
          />
          {open && results.length > 0 && (
            <ul className="absolute z-10 mt-1.5 max-h-48 w-full overflow-auto rounded-xl border border-subtle bg-surface p-1 shadow-lg">
              {results.map((u, idx) => (
                <li key={u.id}>
                  <button
                    ref={idx === active ? activeRef : null}
                    type="button"
                    className={
                      "flex w-full items-center gap-2 px-3 py-1.5 text-left text-sm" +
                      (idx === active ? " bg-brand-50" : " hover:bg-sunken")
                    }
                    // Safari gibt Schaltflächen beim Klicken keinen Fokus: Ohne das schlösse onBlur die Liste vor dem Klick.
                    onMouseDown={(e) => e.preventDefault()}
                    onMouseEnter={() => setActive(idx)}
                    onClick={() => pick(u)}
                  >
                    <Avatar username={label(u)} src={avatarSrc(u)} size={22} />
                    {label(u)}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </div>
  );
}
