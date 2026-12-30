// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
"use client";

import { useEffect, useRef, useState, useTransition, type ComponentProps, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { Search, X } from "lucide-react";
import { Select } from "@/components/Select";
import { useServerSelection, useServerValue } from "@/components/useServerValue";
import { Icon } from "@/components/ui/Icon";
import { segmentClass, segmentedGroupClass } from "@/components/ui/Segmented";

type Option = { value: string; label: string };

/**
 * Such- und Filterleiste des Beschlussregisters als GET-Formular (teilbare URLs, auch
 * ohne JavaScript nutzbar). Auswahlfelder schicken das Formular sofort ab, ohne die Seite
 * neu zu laden: Scrollposition und Fokus bleiben. Die Suche läuft per Enter oder Schaltfläche. Aufbau: Suche · Gültigkeit und Auswahlfelder in einer
 * Zeile (mobil: Sortierung und Sichtbarkeit in voller Breite) · Unterregister als
 * Chips darunter.
 */
export function ResolutionFilterForm(props: ComponentProps<typeof FilterForm>) {
  // „Zurück" zeigt die Seite aus dem Browserspeicher mit der zuletzt angeklickten Auswahl: neu aus der URL aufbauen.
  const [restored, setRestored] = useState(0);
  useEffect(() => {
    const onShow = (event: PageTransitionEvent) => { if (event.persisted) setRestored((count) => count + 1); };
    window.addEventListener("pageshow", onShow);
    return () => window.removeEventListener("pageshow", onShow);
  }, []);
  return <FilterForm key={restored} {...props} />;
}

function FilterForm({
  action, q, status, statuses, sort, sorts, year, years, registers, selectedRegisters, visibility, showVisibility,
}: {
  action: string;
  q: string;
  status: string;
  statuses: readonly Option[];
  sort: string;
  sorts: readonly Option[];
  year: string;
  years: number[];
  registers: { id: number; name: string }[];
  /** null = alle */
  selectedRegisters: number[] | null;
  visibility?: string;
  showVisibility?: boolean;
}) {
  const form = useRef<HTMLFormElement>(null);
  const router = useRouter();
  const [loading, start] = useTransition();
  const submit = () => setTimeout(() => form.current?.requestSubmit(), 0);
  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const query = new URLSearchParams();
    new FormData(event.currentTarget).forEach((value, key) => { if (typeof value === "string") query.append(key, value); });
    start(() => router.replace(`${action}?${query}`, { scroll: false }));
  }
  // Beim Wechsel auf derselben Seite (Logo, „Zurück“) folgen die Felder der neuen Adresse.
  // Der Server sucht ohne Leerzeichen am Rand; sie sind deshalb keine eigene Eingabe.
  const [text, setText] = useServerValue(q, (value) => value.trim());
  const [validity, setValidity] = useServerValue(status);
  const [selected, setSelected] = useServerSelection(selectedRegisters ?? registers.map((r) => r.id));
  const filtered = q !== "" || year !== "" || status !== "active" || selectedRegisters !== null || (visibility ?? "all") !== "all" || sort !== "decided_desc";
  return (
    <form ref={form} data-live-refresh-filter action={action} onSubmit={onSubmit} aria-busy={loading} method="get" autoComplete="off" role="search" aria-label="Beschlüsse durchsuchen" className="card divide-y divide-subtle">
      <div className="space-y-3 p-3 sm:p-4">
        <div className="flex gap-2">
          <label className="relative block min-w-0 flex-1">
            <span className="sr-only">Suche</span>
            <Icon icon={Search} size={16} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted" />
            <input name="q" value={text} onChange={(event) => setText(event.target.value)} type="search" maxLength={200} className="input h-9 pl-9" placeholder="Nummer, Titel, Beschlusstext oder Sitzung" />
          </label>
          <button className="btn-primary shrink-0">Suchen</button>
        </div>

        <div className="flex flex-wrap items-end gap-x-3 gap-y-3">
          <fieldset className="min-w-0 max-w-full">
            <legend className="label">Gültigkeit</legend>
            <div className={segmentedGroupClass}>
              {statuses.map((option) => (
                <label key={option.value} className={`${segmentClass(option.value === validity)} cursor-pointer has-[:focus-visible]:shadow-focus`}>
                  <input type="radio" name="status" value={option.value} checked={option.value === validity} onChange={() => { setValidity(option.value); submit(); }} className="sr-only" />
                  {option.label}
                </label>
              ))}
            </div>
          </fieldset>
          <div className="grid w-full grid-cols-2 gap-3 sm:contents">
            <div className="min-w-0 sm:w-36">
              <span className="label">Beschlussjahr</span>
              <Select name="jahr" ariaLabel="Beschlussjahr" defaultValue={year} onChange={submit} options={[{ value: "", label: "Alle Jahre" }, ...years.map((y) => ({ value: String(y), label: String(y) }))]} />
            </div>
            <div className="order-first col-span-2 min-w-0 sm:order-none sm:col-span-1 sm:w-64">
              <span className="label">Sortierung</span>
              <Select name="sort" ariaLabel="Sortierung" defaultValue={sort} onChange={submit} options={[...sorts]} />
            </div>
            {showVisibility && (
              <div className="order-first col-span-2 min-w-0 sm:order-none sm:col-span-1 sm:w-56">
                <span className="label">Sichtbarkeit</span>
                <Select name="sichtbarkeit" ariaLabel="Sichtbarkeit" defaultValue={visibility ?? "all"} onChange={submit} options={[{ value: "all", label: "Öffentliche und interne" }, { value: "public", label: "Nur öffentliche" }, { value: "internal", label: "Nur nicht öffentliche" }]} />
              </div>
            )}
          </div>
          {filtered && (
            <a href={action} className="btn-ghost -mr-1 ml-auto"><Icon icon={X} size={14} />Filter zurücksetzen</a>
          )}
        </div>
      </div>

      {registers.length > 1 && (
        <fieldset className="flex min-w-0 flex-col gap-2 px-3 py-3 sm:flex-row sm:items-start sm:gap-3 sm:px-4">
          <legend className="sr-only">Unterregister</legend>
          <span aria-hidden className="shrink-0 text-small font-medium text-neutral-700 sm:pt-1.5">Unterregister</span>
          <input type="hidden" name="rf" value="1" />
          <div className="flex min-w-0 flex-wrap gap-1.5">
            {registers.map((register) => (
              <label key={register.id} className="inline-flex h-8 max-w-full cursor-pointer items-center gap-2 rounded-full border border-strong bg-surface px-3 text-small text-secondary transition-colors duration-fast hover:border-neutral-400 has-[:checked]:border-brand-200 has-[:checked]:bg-brand-50 has-[:checked]:text-brand-800 has-[:focus-visible]:shadow-focus">
                <input type="checkbox" name="r" value={register.id} checked={selected.includes(register.id)} onChange={(event) => { const on = event.target.checked; setSelected((ids) => on ? [...ids, register.id] : ids.filter((id) => id !== register.id)); submit(); }} className="h-3.5 w-3.5 shrink-0 accent-brand-600" />
                <span className="truncate">{register.name}</span>
              </label>
            ))}
          </div>
        </fieldset>
      )}
    </form>
  );
}
