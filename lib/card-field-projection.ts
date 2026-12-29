// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

/** Apply before serializing client props or building searchable text. */
export function maskHiddenCardFields<T extends object>(value: T, visible: ReadonlySet<string>): T {
  const result = { ...value } as Record<string, unknown>;
  const fields: Record<string, string[]> = {
    applicant: ["applicant"], submitter_email: ["submitterEmail"], budget_title: ["budgetTitle"], number: ["number"],
    creator: ["creatorUserId", "creator"], assignee: ["assigneeUserIds", "assignees"],
    deadline: ["deadline"], meeting: ["meeting"], event_date: ["eventDate"], decision_ref: ["decisionRef"],
    instruction_date: ["instructionDate"], transfer_date: ["transferDate"],
    requested_amount: ["requestedAmount"], approved_amount: ["approvedAmount"],
    actual_amount: ["actualAmount"], priority: ["priorityId"],
    account: ["accountId", "accountName"], notes: ["notes"], applicant_note: ["applicantNote"],
  };
  for (const [field, keys] of Object.entries(fields)) {
    if (visible.has(field)) continue;
    for (const key of keys) if (key in result) {
      result[key] = key === "applicant" ? "" : key === "assigneeUserIds" || key === "assignees" ? [] : null;
    }
  }
  return result as T;
}

/** Historical free-form details can retain disabled values and private paths. */
export function visibleActivityDetail(event: { type: string; detail: string | null }, visible: ReadonlySet<string>, applicationBoard = false): string | null {
  if (event.type === "budget_plan" || event.type === "budget_plan_correction") return applicationBoard ? event.detail : event.type === "budget_plan" ? "Haushaltstitel-Einplanung aktualisiert" : "Korrektureintrag der Einplanung";
  if (event.type === "status" || event.type === "created") return event.detail;
  if (event.type === "assignee") return visible.has("assignee") ? event.detail : null;
  if (event.type === "deadline") return visible.has("deadline") ? event.detail : null;
  // Den gespeicherten Sitzungstitel darf nur sehen, wer die Sitzung lesen darf; Board-Lesende sind das nicht zwingend.
  if (event.type === "meeting") return visible.has("meeting") ? event.detail?.startsWith("Sitzung verknüpft") ? "Sitzung verknüpft" : "Sitzungsverknüpfung entfernt" : null;
  const labels: Record<string, string> = {
    locked: "Karte dauerhaft gesperrt",
    budget_plan: "Haushaltstitel-Einplanung aktualisiert",
    attachment_added: "Datei hinzugefügt",
    attachment_removed: "Datei entfernt",
    attachment_trashed: "Datei in den Papierkorb verschoben",
    attachment_restored: "Datei aus dem Papierkorb wiederhergestellt",
    attachment_purged: "Datei endgültig aus dem Papierkorb gelöscht",
    attachment_folder_created: "Ordner erstellt",
    attachment_organized: "Datei organisiert",
    receipt_items: "Quittung Kostenpositionen zugeordnet",
    archive: "Archivierung abgeschlossen",
    archive_failed: "Archivierung fehlgeschlagen",
    card_trashed: "Karte in den Papierkorb verschoben",
    card_restored: "Karte aus dem Papierkorb wiederhergestellt",
    // Bescheid, Fassungen und Begründungen stehen auf der Karte selbst; REST und MCP geben sie nicht aus.
    amendment: "Neue Antragsfassung eingereicht",
    withdrawn: "Antrag zurückgezogen",
    loan_withdrawn: "Ausleihanfrage zurückgezogen",
    loan_contract: "Vertrag vom Entleiher eingesendet",
    decision: "Antragsbescheid geändert",
    approved_amounts: "Genehmigte Beträge geändert",
  };
  return Object.hasOwn(labels, event.type) ? labels[event.type] : null;
}
