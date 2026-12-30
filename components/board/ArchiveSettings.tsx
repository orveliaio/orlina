// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

"use client";

import { Icon } from "@/components/ui/Icon";
import { GripVertical } from "lucide-react";
import { useActionState, useRef, useState, useTransition } from "react";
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
import { callAction } from "@/components/callAction";
import { useServerValue } from "@/components/useServerValue";
import { SORT_ACCESSIBILITY, useSortSensors } from "@/components/ui/sortable";
import {
  setArchiveConfigAction,
  testArchiveAction,
  type State,
} from "@/app/intern/board/[id]/einstellungen/actions";
import { ARCHIVE_FOLDER_FIELDS } from "@/lib/constants";

const FIELD_LABEL = new Map<string, string>(
  ARCHIVE_FOLDER_FIELDS.map((f) => [f.key, f.label]),
);
const FIELD_EXAMPLE = new Map<string, string>(
  ARCHIVE_FOLDER_FIELDS.map((f) => [f.key, f.example]),
);
const ALL_KEYS = ARCHIVE_FOLDER_FIELDS.map((f) => f.key as string);

export function ArchiveSettings({
  boardId,
  config,
  revision,
}: {
  boardId: number;
  config: {
    enabled: boolean;
    ncUrl: string | null;
    ncUsername: string | null;
    targetFolder: string | null;
    hasPassword: boolean;
    folderFields: string[];
    folderSeparator: string;
  };
  revision: string;
}) {
  // Imperativer Action-Aufruf (kein <form action>), damit React 19 das Formular
  // nach dem Speichern nicht zurücksetzt — sonst entkoppeln sich die
  // kontrollierten Ordnernamen-Haken kurz (Flackern). Muster wie BoardNumberingForm.
  // Server-Action (`setArchiveConfigAction`) wendet auf URL, Benutzername und Zielordner nur `.trim()` an (keine Leerzeichen-Kollabierung).
  const rawTrimmed = (value: string) => JSON.stringify(value.trim());
  const normSep = (value: string) => JSON.stringify(value === "" || value === " " ? " " : value);
  const [archiveEnabled, setArchiveEnabled] = useServerValue(config.enabled);
  const [ncUrl, setNcUrl] = useServerValue(config.ncUrl ?? "", rawTrimmed);
  const [ncUsername, setNcUsername] = useServerValue(config.ncUsername ?? "", rawTrimmed);
  const [ncPassword, setNcPassword] = useState("");
  const [targetFolder, setTargetFolder] = useServerValue(config.targetFolder ?? "", rawTrimmed);
  const [pending, startTransition] = useTransition();
  const [msg, setMsg] = useState<State>({});

  // „Verbindung testen" hat keine Eingaben → harmlos als eigenes Action-Formular.
  const [testState, testAction, testing] = useActionState(
    (previous: State, form: FormData): Promise<State> => callAction(() => testArchiveAction(boardId, previous, form)),
    {} as State,
  );

  // Reihenfolge ALLER Felder: gewählte (in gespeicherter Reihenfolge) zuerst,
  // danach die übrigen. Auswahl separat als Set; Synchronisierung erfolgt über die effektive aktive Reihenfolge.
  const initialEnabled = config.folderFields.filter((k) => ALL_KEYS.includes(k));
  const initialEffective = initialEnabled.length ? initialEnabled : ["title"];
  const initialFieldsKey = initialEffective.join(",");
  const [order, setOrder] = useState<string[]>(() => [
    ...initialEnabled,
    ...ALL_KEYS.filter((k) => !initialEnabled.includes(k)),
  ]);
  const [enabled, setEnabled] = useState<Set<string>>(() => new Set(initialEnabled));
  const liveEnabledRef = useRef(enabled);
  liveEnabledRef.current = enabled;
  const [seenFieldsKey, setSeenFieldsKey] = useState(initialFieldsKey);
  const currentActiveKey = (order.filter((k) => enabled.has(k)).join(",")) || "title";
  if (initialFieldsKey !== seenFieldsKey) {
    setSeenFieldsKey(initialFieldsKey);
    if (currentActiveKey === seenFieldsKey || currentActiveKey === initialFieldsKey) {
      setOrder([...initialEnabled, ...ALL_KEYS.filter((k) => !initialEnabled.includes(k))]);
      setEnabled(new Set(initialEnabled));
    }
  }
  // Leeres Feld = Leerzeichen → gespeichertes " " als leeres Feld anzeigen und semantisch gleich behandeln.
  const [sep, setSep] = useServerValue(
    config.folderSeparator === " " ? "" : config.folderSeparator,
    normSep,
  );

  const sensors = useSortSensors();
  const onDragEnd = (e: DragEndEvent) => {
    const { active, over } = e;
    if (!over || active.id === over.id) return;
    setOrder((prev) => {
      const oi = prev.indexOf(String(active.id));
      const ni = prev.indexOf(String(over.id));
      return oi < 0 || ni < 0 ? prev : arrayMove(prev, oi, ni);
    });
  };

  const enabledOrdered = order.filter((k) => enabled.has(k));
  const folderFieldsValue = enabledOrdered.join(",");
  const effectiveFolderFields = folderFieldsValue || "title";
  const effSep = sep === "" ? " " : sep;
  const storedSep = config.folderSeparator === "" ? " " : config.folderSeparator;
  const values = JSON.stringify([archiveEnabled, rawTrimmed(ncUrl), rawTrimmed(ncUsername), ncPassword, rawTrimmed(targetFolder), effectiveFolderFields, effSep]);
  const stored = JSON.stringify([config.enabled, rawTrimmed(config.ncUrl ?? ""), rawTrimmed(config.ncUsername ?? ""), "", rawTrimmed(config.targetFolder ?? ""), initialFieldsKey, storedSep]);
  const [saved, setSaved] = useState(stored);
  const [seenStored, setSeenStored] = useState(stored);
  if (stored !== seenStored) {
    setSeenStored(stored);
    setSaved(stored);
  }
  const preview =
    enabledOrdered.map((k) => FIELD_EXAMPLE.get(k)).join(effSep) ||
    "(leer → Titel)";

  function save() {
    const submittedKey = JSON.stringify([archiveEnabled, rawTrimmed(ncUrl), rawTrimmed(ncUsername), "", rawTrimmed(targetFolder), effectiveFolderFields, effSep]);
    const fd = new FormData();
    if (archiveEnabled) fd.set("enabled", "on");
    fd.set("ncUrl", ncUrl);
    fd.set("ncUsername", ncUsername);
    fd.set("ncPassword", ncPassword);
    fd.set("targetFolder", targetFolder);
    fd.set("folderFields", folderFieldsValue);
    fd.set("folderSeparator", sep);
    fd.set("revision", revision);
    startTransition(async () => {
      const res = await callAction(() => setArchiveConfigAction(boardId, {} as State, fd));
      setMsg(res);
      if (res.error) return;
      // Das Passwort ist jetzt hinterlegt. Bliebe es im Feld, überschriebe das nächste Speichern ein neueres.
      setNcPassword("");
      setSaved((current) => (current === saved ? submittedKey : current));
      // Nur anpassen, wenn der Nutzer während `pending` noch nicht selbst weiterbearbeitet hat.
      if (!enabledOrdered.length && liveEnabledRef.current.size === 0) {
        setEnabled(new Set(["title"]));
        setOrder(["title", ...ALL_KEYS.filter((k) => k !== "title")]);
      }
      if (sep === " ") setSep((live) => (live === " " ? "" : live));
    });
  }

  return (
    <div className="space-y-4" data-live-refresh-managed data-live-refresh-dirty={(values !== saved && values !== stored) || pending}>
      <p className="text-sm text-slate-500">
        Erreicht ein Antrag die oben gewählte Trigger-Spalte und ist die
        Archivierung aktiv, werden alle Anhänge automatisch in einen Unterordner
        des Zielordners hochgeladen. Zugangsdaten werden verschlüsselt
        gespeichert (Empfehlung: Nextcloud-App-Passwort).
      </p>

      <div className="space-y-3">
        <label className="flex items-center gap-3 text-sm font-medium">
          <input
            type="checkbox"
            checked={archiveEnabled}
            onChange={(e) => setArchiveEnabled(e.target.checked)}
            className="switch"
          />
          Archivierung für dieses Board aktiv
        </label>
        <div>
          <label className="block"><span className="label">WebDAV-URL</span>
          <input
            value={ncUrl}
            onChange={(e) => setNcUrl(e.target.value)}
            className="input"
            placeholder="https://cloud.example.org/remote.php/dav/files/USER/"
          /></label>
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <label className="block"><span className="label">Benutzername</span>
            <input
              value={ncUsername}
              onChange={(e) => setNcUsername(e.target.value)}
              className="input"
            /></label>
          </div>
          <div>
            <label className="block"><span className="label">
              Passwort {config.hasPassword && "(gesetzt — leer lassen zum Behalten)"}
            </span>
            <input
              type="password"
              value={ncPassword}
              onChange={(e) => setNcPassword(e.target.value)}
              className="input"
              placeholder={config.hasPassword ? "••••••••" : ""}
              autoComplete="new-password"
            /></label>
          </div>
        </div>
        <div>
          <label className="block"><span className="label">Zielordner</span>
          <input
            value={targetFolder}
            onChange={(e) => setTargetFolder(e.target.value)}
            className="input"
            placeholder="/Archiv"
          /></label>
        </div>

        <div className="space-y-2 border-t border-slate-100 pt-3">
          <span className="label">Ordnername je Antrag</span>
          <p className="text-xs text-slate-500">
            Hake die Felder an, aus denen der Unterordner-Name gebaut wird, und
            ziehe sie am Griff in die gewünschte
            Reihenfolge. Leere Felder werden übersprungen.
          </p>

          <DndContext
            id="dnd-archive-folder"
            accessibility={SORT_ACCESSIBILITY}
            sensors={sensors}
            collisionDetection={closestCenter}
            onDragEnd={onDragEnd}
          >
            <SortableContext items={order} strategy={verticalListSortingStrategy}>
              <div className="max-w-sm space-y-1">
                {order.map((k) => (
                  <SortableField
                    key={k}
                    id={k}
                    label={FIELD_LABEL.get(k) ?? k}
                    checked={enabled.has(k)}
                    onToggle={(on) =>
                      setEnabled((prev) => {
                        const next = new Set(prev);
                        if (on) next.add(k);
                        else next.delete(k);
                        return next;
                      })
                    }
                  />
                ))}
              </div>
            </SortableContext>
          </DndContext>

          <div className="flex items-center gap-2 pt-1">
            <label className="text-sm text-slate-600" htmlFor="folderSeparator">
              Trennzeichen
            </label>
            <input
              id="folderSeparator"
              value={sep}
              onChange={(e) => setSep(e.target.value)}
              maxLength={5}
              placeholder="Leerzeichen"
              className="input w-28"
            />
            <span className="text-xs text-muted">leer = Leerzeichen</span>
          </div>
          <p className="text-xs text-slate-500">
            Beispiel-Ordner:{" "}
            <span className="rounded bg-slate-100 px-1.5 py-0.5 tabular-nums text-slate-700">
              {preview}
            </span>
          </p>
        </div>

        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={save}
            disabled={pending}
            className="btn-primary"
          >
            {"Speichern"}
          </button>
          {msg.error && <span role="alert" className="text-sm text-red-600">{msg.error}</span>}
          {msg.success && (
            <span role="status" className="text-sm text-green-600">{msg.success}</span>
          )}
        </div>
      </div>

      <form action={testAction} className="flex items-center gap-3 border-t border-slate-100 pt-3">
        <button type="submit" disabled={testing} className="btn-secondary">
          {testing ? "Teste…" : "Verbindung testen"}
        </button>
        {testState.error && (
          <span role="alert" className="text-sm text-red-600">{testState.error}</span>
        )}
        {testState.success && (
          <span role="status" className="text-sm text-green-600">{testState.success}</span>
        )}
      </form>
    </div>
  );
}

function SortableField({
  id,
  label,
  checked,
  onToggle,
}: {
  id: string;
  label: string;
  checked: boolean;
  onToggle: (on: boolean) => void;
}) {
  const {
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
    attributes,
    listeners,
  } = useSortable({ id });
  return (
    <div
      ref={setNodeRef}
      style={{ transform: CSS.Transform.toString(transform), transition }}
      data-live-refresh-block={isDragging}
      className={`flex items-center gap-2 rounded border border-slate-200 bg-white px-2 py-1.5 text-sm ${
        isDragging ? "opacity-60 shadow" : ""
      }`}
    >
      <button
        type="button"
        ref={setActivatorNodeRef}
        {...attributes}
        {...listeners}
        className="cursor-grab touch-none select-none rounded text-muted active:cursor-grabbing focus-visible:shadow-focus focus-visible:outline-none"
        title="Ziehen zum Sortieren"
        aria-label={`${label} sortieren`}
      >
        <Icon icon={GripVertical} />
      </button>
      <input
        type="checkbox"
        checked={checked}
        onChange={(e) => onToggle(e.target.checked)}
        aria-label={label}
        className="h-4 w-4"
      />
      <span className={checked ? "" : "text-slate-400"}>{label}</span>
    </div>
  );
}
