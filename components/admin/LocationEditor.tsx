// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

"use client";

import { useFormAction } from "@/components/useFormAction";
import { useServerValue } from "@/components/useServerValue";
import { Select } from "@/components/Select";
import { DeleteConfirm } from "@/components/DeleteConfirm";
import { ConfirmButton } from "@/components/ConfirmButton";
import { RenameWithConfirm } from "@/components/admin/RenameWithConfirm";
import {
  deleteLocationAction,
  renameLocationAction,
  setLocationTargetAction,
  toggleLocationEnabledAction,
  type State,
} from "@/app/admin/standorte/actions";

type BoardWithStatuses = {
  missingRequiredFields?:string[];
  /** Meldung, wenn das Board grundsätzlich keine Anträge annehmen kann. */
  unsuitable?: string;
  id: number;
  name: string;
  statuses: { id: number; name: string }[];
};

type LocationLite = {
  id: number;
  name: string;
  enabled: boolean;
  targetBoardId: number | null;
  targetStatusId: number | null;
};

export function LocationEditor({
  location,
  boards,
  receiptSettings,
  moduleActive = true,
}: {
  location: LocationLite;
  boards: BoardWithStatuses[];
  receiptSettings?: React.ReactNode;
  moduleActive?: boolean;
}) {
  // Kontrollierter Zustand, der einem neuen Serverstand folgt, solange lokal nichts geändert wurde.
  const [target, setTarget] = useServerValue({
    boardId: location.targetBoardId ? String(location.targetBoardId) : "",
    statusId: location.targetStatusId ? String(location.targetStatusId) : "",
  });
  const { boardId, statusId } = target;

  const [targetState, targetAction, targetPending, targetRef] = useFormAction(
    setLocationTargetAction.bind(null, location.id),
    {} as State,
  );
  const selectedBoard = boards.find((b) => String(b.id) === boardId);
  const statuses = selectedBoard?.statuses ?? [];

  return (
    <div className="card p-4">
      <div className="mb-3 flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between">
        <RenameWithConfirm
          currentName={location.name}
          action={renameLocationAction.bind(null, location.id)}
          entityLabel="Standort"
          inputClassName="input min-w-0 flex-1 sm:w-48 sm:flex-none"
        />
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span
            className={`rounded px-2 py-0.5 text-xs font-medium ${
              location.enabled
                ? "bg-green-100 text-green-700"
                : "bg-slate-100 text-slate-500"
            }`}
          >
            {location.enabled ? "aktiv" : "inaktiv"}
          </span>
          <DeleteConfirm
            action={deleteLocationAction.bind(null, location.id)}
            compact
            buttonLabel="Löschen"
            buttonClassName="btn-danger"
            title={`Standort „${location.name}" löschen`}
            message="Der Standort wird gelöscht; Karten, die von dort kamen, bleiben erhalten."
          />
        </div>
      </div>

      <div className="flex flex-wrap items-end gap-2">
        <form ref={targetRef} action={targetAction} className="flex flex-wrap items-end gap-2 max-sm:w-full">
          <div className="w-full sm:w-56">
            <label className="label">Ziel-Board</label>
            <Select
              name="boardId"
              ariaLabel="Ziel-Board"
              value={boardId}
              onChange={(v) => setTarget({ boardId: v, statusId: "" })}
              placeholder="— kein Ziel —"
              options={[
                { value: "", label: "— kein Ziel —" },
                ...boards.map((b) => ({ value: String(b.id), label: b.name })),
              ]}
            />
          </div>
          <div className="w-full sm:w-56">
            <label className="label">Ziel-Spalte</label>
            <Select
              name="statusId"
              ariaLabel="Ziel-Spalte"
              value={statusId}
              onChange={(v) => setTarget((prev) => ({ ...prev, statusId: v }))}
              disabled={!boardId}
              placeholder="— Spalte wählen —"
              options={[
                { value: "", label: "— Spalte wählen —" },
                ...statuses.map((s) => ({ value: String(s.id), label: s.name })),
              ]}
            />
          </div>
          {selectedBoard?.unsuitable?<p role="alert" className="max-w-lg rounded-lg border border-warning-200 bg-warning-50 px-4 py-3 text-sm text-warning-800">{selectedBoard.unsuitable}</p>:!!selectedBoard?.missingRequiredFields?.length&&<p role="alert" className="max-w-lg rounded-lg border border-warning-200 bg-warning-50 px-4 py-3 text-sm text-warning-800">Bitte zuerst folgende Pflichtfelder in den <a className="underline" href={`/intern/board/${selectedBoard.id}/einstellungen`}>Boardeinstellungen</a> aktivieren: {selectedBoard.missingRequiredFields.join(", ")}.</p>}
          <button type="submit" disabled={targetPending||!!selectedBoard?.unsuitable||!!selectedBoard?.missingRequiredFields?.length} className="btn-primary max-sm:w-full">
            {"Ziel speichern"}
          </button>
          {(targetState.error || targetState.success) && (
            <p
              role={targetState.error ? "alert" : "status"}
              className={`w-full text-sm ${
                targetState.error ? "text-red-600" : "text-green-600"
              }`}
            >
              {targetState.error ?? targetState.success}
            </p>
          )}
        </form>
        <ConfirmButton
          action={toggleLocationEnabledAction.bind(null, location.id)}
          className="btn-secondary max-sm:w-full"
          label={location.enabled ? "Deaktivieren" : "Aktivieren"}
          title={`Standort „${location.name}" ${
            location.enabled ? "deaktivieren" : "aktivieren"
          }`}
          message={
            location.enabled
              ? "Der Standort verschwindet aus dem öffentlichen Formular — es können keine neuen Anträge mehr darüber eingereicht werden."
              : moduleActive ? "Der Standort erscheint im öffentlichen Formular und kann Anträge empfangen (Ziel-Board und Spalte müssen gesetzt sein)." : "Der Standort wird für dieses Modul freigeschaltet. Im öffentlichen Formular erscheint er erst, wenn das Modul aktiviert ist."
          }
          confirmLabel={location.enabled ? "Deaktivieren" : "Aktivieren"}
          confirmClassName={location.enabled ? "btn-danger" : "btn-primary"}
        />
      </div>
      {receiptSettings&&<details className="mt-4 border-t border-slate-200 pt-4"><summary className="cursor-pointer text-sm font-semibold">Empfangsbestätigung gestalten</summary><div className="mt-4 max-w-2xl">{receiptSettings}</div></details>}
    </div>
  );
}
