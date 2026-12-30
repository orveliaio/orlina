// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

"use client";

import { SaveState } from "@/components/ui/SaveState";
import { Icon } from "@/components/ui/Icon";
import { TriangleAlert } from "lucide-react";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import type { PriorityOption } from "@/lib/priorities";
import type { AccountOption } from "@/lib/accounts";
import { actionErrorText } from "@/components/callAction";
import { Select } from "@/components/Select";
import { DatePicker } from "@/components/DatePicker";
import { AutoTextarea } from "@/components/AutoTextarea";
import { UserTypeahead } from "./UserTypeahead";
import { UserMultiTypeahead } from "./UserMultiTypeahead";
import { BudgetPositionsEditor } from "./BudgetPositionsEditor";
import { BUDGET_FIELDS } from "@/lib/budget-positions";
import type { BudgetPosition } from "@/lib/card-budget";
import { centsToInput } from "@/lib/money";
import { PORTAL_SUBMISSION_FIELD_KEYS } from "@/lib/application-portal/field-keys";
import {
  saveCardAction,
  type CardValues,
} from "@/app/intern/card/[id]/actions";

type U = {
  id: number;
  username: string;
  name?: string | null;
  avatarPath?: string | null;
};
type Status = "idle" | "dirty" | "saving" | "saved" | "error";
/** Grobe Prüfung während des Tippens; maßgeblich bleibt der Server. */
const COMPLETE_EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@.]{2,}$/;
/** Schlüssel eines Feldes in `visible` zum gespeicherten Wert (Titel ist immer sichtbar). */
const FIELD_VALUES = {
  title: "title", number: "number", applicant: "applicant", submitter_email: "submitterEmail", budget_title: "budgetTitle",
  requested_amount: "requestedAmount", approved_amount: "approvedAmount", actual_amount: "actualAmount",
  instruction_date: "instructionDate", transfer_date: "transferDate", creator: "creatorUserId", assignee: "assigneeUserIds",
  deadline: "deadline", event_date: "eventDate", meeting: "meeting", decision_ref: "decisionRef", priority: "priorityId",
  account: "accountId", notes: "notes", applicant_note: "applicantNote",
} as const satisfies Record<string, keyof CardValues>;
const comparable = (value: CardValues[keyof CardValues]) => Array.isArray(value) ? [...value].sort((a, b) => a - b).join() : String(value ?? "");

export function CardEditor({
  cardId,
  boardId,
  visible,
  initial,
  creator,
  assignees,
  priorities,
  accounts,
  // Feedback-Karten nennen das Feld „Einreicher"; alle anderen bleiben bei
  // „Antragsteller". Nur die Beschriftung — Spalte und API-Feld heißen
  // weiterhin `applicant`.
  applicantLabel = "Antragsteller",
  budgetPositions = [],
  budgetRevision = 0,
  budgetMode = "single",
  onDirtyChange,
  readOnly = false,
  submissionLocked = false,
  stacked = false,
}: {
  readOnly?: boolean;
  /** Schmale Seitenspalte: Felder untereinander (ab lg einspaltig). */
  stacked?: boolean;
  /** Portal-Karte: Titel und Antragsangaben stammen aus dem eingereichten Antrag und sind hier nicht bearbeitbar. */
  submissionLocked?: boolean;
  cardId: number;
  boardId: number;
  visible: string[];
  initial: {
    title: string;
    applicant: string;
    submitterEmail: string | null;
    budgetTitle: string | null;
    number: string | null;
    deadline: string | null;
    meeting: string | null;
    eventDate?: string | null;
    decisionRef: string | null;
    instructionDate: string | null;
    transferDate: string | null;
    requestedAmount: string | null;
    approvedAmount: string | null;
    actualAmount: string | null;
    priorityId: number | null;
    accountId: number | null;
    notes: string | null;
    applicantNote: string | null;
  };
  creator: U | null;
  assignees: U[];
  priorities: PriorityOption[];
  accounts: AccountOption[];
  applicantLabel?: string;
  budgetPositions?: BudgetPosition[];
  budgetRevision?: number;
  budgetMode?: string;
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const [positionsActive, setPositionsActive] = useState(budgetMode === "positions");
  const [budgetDirty, setBudgetDirty] = useState(false);
  const serverValues: CardValues = {
    title: initial.title,
    applicant: initial.applicant,
    submitterEmail: initial.submitterEmail,
    budgetTitle: initial.budgetTitle,
    number: initial.number,
    creatorUserId: creator?.id ?? null,
    assigneeUserIds: assignees.map((a) => a.id),
    deadline: initial.deadline,
    meeting: initial.meeting,
    eventDate: initial.eventDate ?? null,
    decisionRef: initial.decisionRef,
    instructionDate: initial.instructionDate,
    transferDate: initial.transferDate,
    requestedAmount: initial.requestedAmount,
    approvedAmount: initial.approvedAmount,
    actualAmount: initial.actualAmount,
    priorityId: initial.priorityId ?? null,
    accountId: initial.accountId,
    notes: initial.notes,
    applicantNote: initial.applicantNote,
  };
  const valuesRef = useRef<CardValues>(serverValues);
  const seen = useRef<CardValues>(serverValues);
  const people = useRef({ creator, assignees });
  const root = useRef<HTMLDivElement>(null);
  const titleId = useId();
  // Zählt je Feld die Übernahmen vom Server; als Teil des Schlüssels zeigt das Feld den neuen Wert.
  const [adopted, setAdopted] = useState<Record<string, number>>({});
  const [status, setStatus] = useState<Status>("idle");
  const [errorMsg, setErrorMsg] = useState<string>("");
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Nur tatsächlich geänderte Felder werden gespeichert (partieller Patch).
  // Sonst würde jeder Speichervorgang den kompletten (evtl. veralteten)
  // Snapshot zurückschreiben und z. B. ein zwischenzeitlich automatisch
  // gesetztes Anweisungsdatum wieder auf null überschreiben.
  const dirty = useRef<Set<keyof CardValues>>(new Set());
  const inFlight = useRef<Promise<boolean> | null>(null);
  const unmountFlush = useRef(() => {});
  useEffect(() => { unmountFlush.current = () => { if (dirty.current.size > 0) void doSave(); }; });
  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
    unmountFlush.current();
  }, []);
  useEffect(() => { onDirtyChange?.(budgetDirty || status === "saving" || status === "error" || status === "dirty"); }, [budgetDirty, status, onDirtyChange]);
  const observedBudgetMode = useRef(budgetMode);
  useEffect(() => {
    if (observedBudgetMode.current === budgetMode || budgetDirty || dirty.current.size) return;
    observedBudgetMode.current = budgetMode;
    valuesRef.current = { ...valuesRef.current, budgetTitle: initial.budgetTitle, accountId: initial.accountId, requestedAmount: initial.requestedAmount, approvedAmount: initial.approvedAmount, actualAmount: initial.actualAmount };
    setPositionsActive(budgetMode === "positions");
  }, [budgetMode, budgetDirty, initial]);
  // Änderungen anderer erscheinen im Feld, solange es hier weder bearbeitet noch
  // gespeichert wird. Sonst zeigte es den alten Wert, und eine Eingabe darauf
  // überschriebe den neuen.
  const serverKey = JSON.stringify(serverValues);
  const postponed = useRef(false);
  const adoptServerValues = () => {
    postponed.current = false;
    const changed = Object.entries(FIELD_VALUES).filter(([field, key]) => {
      const value = serverValues[key];
      if (comparable(value) === comparable(seen.current[key]) || dirty.current.has(key)) return false;
      if (root.current?.querySelector(`[data-card-field="${field}"]`)?.contains(document.activeElement)) { postponed.current = true; return false; }
      seen.current = { ...seen.current, [key]: value };
      if (comparable(value) === comparable(valuesRef.current[key])) return false;
      valuesRef.current = { ...valuesRef.current, [key]: value };
      if (key === "creatorUserId") people.current.creator = creator;
      if (key === "assigneeUserIds") people.current.assignees = assignees;
      return true;
    });
    if (changed.length) setAdopted((previous) => ({ ...previous, ...Object.fromEntries(changed.map(([field]) => [field, (previous[field] ?? 0) + 1])) }));
  };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(adoptServerValues, [serverKey]);
  // Lag der Fokus in einem geänderten Feld, wird sein neuer Wert beim Verlassen nachgeholt.
  const adoptAfterFocus = useRef(adoptServerValues);
  adoptAfterFocus.current = adoptServerValues;
  const onFieldBlur = () => { if (postponed.current) setTimeout(() => adoptAfterFocus.current(), 0); };

  async function doSave(): Promise<boolean> {
    // Auch nach einem fehlgeschlagenen Vorgang weiter: Der neue Stand kann gültig sein.
    while (inFlight.current) await inFlight.current;
    const keys = [...dirty.current];
    if (keys.length === 0) {
      setStatus((s) => (s === "saving" ? "saved" : s));
      return true;
    }
    const patch: Partial<CardValues> = {};
    for (const k of keys) {
      (patch as Record<string, unknown>)[k] = valuesRef.current[k];
    }
    setStatus("saving");
    const request = saveCardAction(cardId, patch)
      .then((r) => {
        if (r.ok) {
          // Nur die gesendeten Keys als „sauber" markieren — während des
          // Requests geänderte Felder bleiben dirty und werden nachgespeichert.
          for (const k of keys) if (valuesRef.current[k] === patch[k]) dirty.current.delete(k);
          if (dirty.current.size && postponedSave.current) setStatus("dirty");
          else if (dirty.current.size) schedule();
          else setStatus("saved");
          return true;
        } else {
          setStatus("error");
          setErrorMsg(r.error ?? "Fehler beim Speichern.");
          return false;
        }
      })
      .catch((error) => {
        setStatus("error");
        setErrorMsg(actionErrorText(error, "Netzwerkfehler."));
        return false;
      }).finally(() => { inFlight.current = null; });
    inFlight.current = request;
    return request;
  }

  const postponedSave = useRef(false);
  function flushNow() {
    postponedSave.current = false;
    if (timer.current) clearTimeout(timer.current);
    doSave();
  }

  function schedule() {
    setStatus("saving");
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(doSave, 700);
  }

  /** `"later"`: erst beim Verlassen des Felds speichern, z. B. eine noch unvollständige E-Mail-Adresse. */
  function update(patch: Partial<CardValues>, timing: boolean | "later" = false) {
    valuesRef.current = { ...valuesRef.current, ...patch };
    for (const k of Object.keys(patch)) {
      dirty.current.add(k as keyof CardValues);
    }
    postponedSave.current = timing === "later";
    if (timing === true) return flushNow();
    if (timing !== "later") return schedule();
    if (timer.current) clearTimeout(timer.current);
    setStatus("dirty");
  }

  // Pro Feld eine Zelle; die Reihenfolge ergibt sich aus `visible`
  // (vom Board-Eigentümer einstellbar). Jeweils zwei nebeneinander,
  // auf kleinen Screens einspaltig.
  const fieldNodes: Record<string, ReactNode> = {
    number: (
      <div>
        <label className="block"><span className="label">Antragsnummer</span>
        <input
          defaultValue={valuesRef.current.number ?? ""}
          className="input"
          placeholder="automatisch"
          onChange={(e) => update({ number: e.target.value })}
          onBlur={flushNow}
        /></label>
      </div>
    ),
    applicant: (
      <div>
        <label className="block"><span className="label">{applicantLabel}</span>
        <input
          defaultValue={valuesRef.current.applicant}
          className="input"
          onChange={(e) => update({ applicant: e.target.value })}
          onBlur={flushNow}
        /></label>
      </div>
    ),
    submitter_email: (
      <div>
        <label className="block"><span className="label">E-Mail-Adresse</span>
        <input
          type="email"
          maxLength={254}
          defaultValue={valuesRef.current.submitterEmail ?? ""}
          className="input"
          onChange={(e) => update({ submitterEmail: e.target.value }, !!e.target.value.trim() && !COMPLETE_EMAIL.test(e.target.value.trim()) ? "later" : undefined)}
          onBlur={flushNow}
        /></label>
      </div>
    ),
    budget_title: (
      <div>
        <label className="block"><span className="label">Haushaltstitel</span>
        <input
          defaultValue={valuesRef.current.budgetTitle ?? ""}
          className="input"
          onChange={(e) => update({ budgetTitle: e.target.value })}
          onBlur={flushNow}
        /></label>
      </div>
    ),
    requested_amount: (
      <div>
        <label className="block"><span className="label">Beantragter Betrag (€)</span>
        <input
          defaultValue={valuesRef.current.requestedAmount ?? ""}
          className="input"
          inputMode="decimal"
          placeholder="0,00"
          onChange={(e) => update({ requestedAmount: e.target.value })}
          onBlur={flushNow}
        /></label>
      </div>
    ),
    approved_amount: (
      <div>
        <label className="block"><span className="label">Genehmigter Betrag (€)</span>
        <input
          defaultValue={valuesRef.current.approvedAmount ?? ""}
          className="input"
          inputMode="decimal"
          placeholder="0,00"
          onChange={(e) => update({ approvedAmount: e.target.value })}
          onBlur={flushNow}
        /></label>
      </div>
    ),
    actual_amount: (
      <div>
        <label className="block"><span className="label">Tatsächliche Ausgaben (€)</span>
        <input
          defaultValue={valuesRef.current.actualAmount ?? ""}
          className="input"
          inputMode="decimal"
          placeholder="0,00"
          onChange={(e) => update({ actualAmount: e.target.value })}
          onBlur={flushNow}
        /></label>
      </div>
    ),
    instruction_date: (
      <div>
        <label className="label">Anweisungsdatum</label>
        <DatePicker ariaLabel="Anweisungsdatum"
          defaultValue={valuesRef.current.instructionDate ?? ""}
          onChange={(v) => update({ instructionDate: v || null }, true)}
        />
      </div>
    ),
    transfer_date: (
      <div>
        <label className="label">Überweisungsdatum</label>
        <DatePicker ariaLabel="Überweisungsdatum"
          defaultValue={valuesRef.current.transferDate ?? ""}
          onChange={(v) => update({ transferDate: v || null }, true)}
        />
      </div>
    ),
    creator: (
      <div>
        <label className="label">Ersteller</label>
        <UserTypeahead
          ariaLabel="Ersteller"
          boardId={boardId}
          initial={people.current.creator}
          onChange={(u) => update({ creatorUserId: u?.id ?? null }, true)}
        />
      </div>
    ),
    assignee: (
      <div>
        <label className="label">Zugewiesen zu</label>
        <UserMultiTypeahead
          ariaLabel="Zugewiesen zu"
          boardId={boardId}
          initial={people.current.assignees}
          onChange={(us) => update({ assigneeUserIds: us.map((u) => u.id) }, true)}
        />
      </div>
    ),
    deadline: (
      <div>
        <label className="label">Deadline</label>
        <DatePicker ariaLabel="Deadline"
          defaultValue={valuesRef.current.deadline ?? ""}
          onChange={(v) => update({ deadline: v || null }, true)}
        />
      </div>
    ),
    event_date: (
      <div>
        <label className="label">Veranstaltungsdatum</label>
        <DatePicker ariaLabel="Veranstaltungsdatum"
          defaultValue={valuesRef.current.eventDate ?? ""}
          onChange={(v) => update({ eventDate: v || null }, true)}
        />
      </div>
    ),
    meeting: (
      <div>
        <label className="label">Sitzung</label>
        <DatePicker ariaLabel="Sitzung"
          defaultValue={valuesRef.current.meeting ?? ""}
          onChange={(v) => update({ meeting: v || null }, true)}
        />
      </div>
    ),
    decision_ref: (
      <div>
        <label className="block"><span className="label">Beschlussreferenz</span>
        <input
          defaultValue={valuesRef.current.decisionRef ?? ""}
          className="input"
          onChange={(e) => update({ decisionRef: e.target.value })}
          onBlur={flushNow}
        /></label>
      </div>
    ),
    priority: (
      <div>
        <label className="label">Priorität</label>
        <Select ariaLabel="Priorität"
          defaultValue={
            valuesRef.current.priorityId != null
              ? String(valuesRef.current.priorityId)
              : ""
          }
          onChange={(v) => update({ priorityId: v ? Number(v) : null }, true)}
          options={[
            { value: "", label: "—" },
            ...priorities.map((p) => ({ value: String(p.id), label: p.label })),
          ]}
        />
      </div>
    ),
    account: (
      <div>
        <label className="label">Konto</label>
        <Select ariaLabel="Konto"
          defaultValue={
            valuesRef.current.accountId
              ? String(valuesRef.current.accountId)
              : ""
          }
          onChange={(v) => update({ accountId: v ? Number(v) : null }, true)}
          options={[
            { value: "", label: "—" },
            ...accounts.map((a) => ({ value: String(a.id), label: a.name })),
          ]}
        />
      </div>
    ),
    notes: (
      <div className="sm:col-span-2">
        <label className="block"><span className="label">Notizen</span>
        <AutoTextarea
          defaultValue={valuesRef.current.notes ?? ""}
          onChange={(e) => update({ notes: e.target.value })}
          onBlur={flushNow}
        /></label>
      </div>
    ),
    applicant_note: (
      <div className="sm:col-span-2">
        <label className="block"><span className="label">Hinweis für Antragsteller</span>
        <AutoTextarea
          defaultValue={valuesRef.current.applicantNote ?? ""}
          onChange={(e) => update({ applicantNote: e.target.value })}
          onBlur={flushNow}
        /></label>
        <p className="mt-1 text-xs text-amber-700">
          <Icon icon={TriangleAlert} size={14} className="mr-1 inline align-[-2px]" />Dieser Text ist über den Status-Link öffentlich für den
          Antragsteller sichtbar.
        </p>
      </div>
    ),
  };

  return (
    <div ref={root} onBlur={onFieldBlur} data-live-refresh-managed data-live-refresh-dirty={budgetDirty || status === "saving" || status === "dirty" || status === "error"} className={stacked ? "flex min-w-0 flex-col gap-4 sm:grid sm:grid-cols-2 lg:flex" : "grid min-w-0 grid-cols-1 gap-4 sm:grid-cols-2"}>
      {submissionLocked ? (
        <div className={stacked ? "flex flex-col-reverse items-start gap-1 sm:col-span-2" : "flex flex-wrap items-start justify-between gap-x-3 gap-y-1 sm:col-span-2"}>
          <p className="min-w-0 flex-1 text-sm text-muted">Titel, Antragsteller, E-Mail, Veranstaltungsdatum und beantragter Betrag stammen aus dem eingereichten Antrag und stehen unter „Antragsinformationen“. Sie ändern sich nur mit einer neuen Fassung.</p>
          {readOnly ? <span className="text-xs text-muted">Lesender Zugriff</span> : <SaveIndicator status={status} errorMsg={errorMsg} onRetry={flushNow} />}
        </div>
      ) : (
      <div key={`title:${adopted.title ?? 0}`} data-card-field="title" className="relative sm:col-span-2">
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
          <label htmlFor={titleId} className="label">Titel *</label>
          {readOnly ? <span className="text-xs text-muted">Lesender Zugriff</span> : <SaveIndicator status={status} errorMsg={errorMsg} onRetry={flushNow} />}
        </div>
        <input
          id={titleId}
          data-dialog-focus
          defaultValue={valuesRef.current.title}
          className="input"
          placeholder="Titel der Karte"
          onChange={(e) => update({ title: e.target.value })}
          onBlur={flushNow}
        />
      </div>
      )}
      {visible.filter((k) => !submissionLocked || !(PORTAL_SUBMISSION_FIELD_KEYS as readonly string[]).includes(k)).map((k) =>
        positionsActive && Object.values(BUDGET_FIELDS).includes(k as never) ? null : fieldNodes[k] ? <div key={`${k}:${adopted[k] ?? 0}`} data-card-field={k} className="contents">{fieldNodes[k]}</div> : null,
      )}
      {!submissionLocked && <BudgetPositionsEditor cardId={cardId} initial={budgetPositions} revision={budgetRevision} accounts={accounts} visible={visible} active={positionsActive} onDirtyChange={setBudgetDirty} onActive={(active, single) => {
        if (single) valuesRef.current = { ...valuesRef.current, budgetTitle: single.budgetTitle, accountId: single.accountId, requestedAmount: centsToInput(single.requestedAmount), approvedAmount: centsToInput(single.approvedAmount), actualAmount: centsToInput(single.actualAmount) };
        setPositionsActive(active);
      }} />}
    </div>
  );
}

function SaveIndicator({
  status,
  errorMsg,
  onRetry,
}: {
  status: Status;
  errorMsg: string;
  onRetry: () => void;
}) {
  if (status !== "idle")
    return <SaveState status={status} error={errorMsg} onRetry={onRetry} />;
  return <span className="text-xs text-muted">Automatisches Speichern</span>;
}
