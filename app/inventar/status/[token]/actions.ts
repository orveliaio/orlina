// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

"use server";

import { revalidatePath } from "next/cache";
import { allowFormRequest } from "@/lib/rate-limit";
import { AUSWEIS_MIME } from "@/lib/constants";
import { validateUpload } from "@/lib/attachments";
import { logUnexpected } from "@/lib/reports/errors";
import {
  getLoanByToken,
  isLoanContractOpen,
  submitLoanContract,
  withdrawLoan,
} from "@/lib/inventory-loans";
import {
  addSignedLoanContract,
  listLoanAttachments,
  LoanContractError,
} from "@/lib/inventory-attachments";

export type PublicContractState = { error?: string; ok?: boolean };

/**
 * Entleiher lädt den unterschriebenen Leihvertrag (Scan/Foto) hoch. Append-only,
 * landet intern am Vorgang (loanId), uploadedBy NULL (= vom Entleiher).
 */
export async function uploadSignedContractAction(
  token: string,
  _prev: PublicContractState,
  formData: FormData,
): Promise<PublicContractState> {
  if (!(await allowFormRequest("inventory-contract"))) {
    return {
      error: "Zu viele Uploads. Bitte versuche es in einer Minute erneut.",
    };
  }
  const loan = await getLoanByToken(token);
  if (!loan) return { error: "Vorgang nicht gefunden." };
  // Dasselbe Statustor wie beim Einsenden: Ohne diese Prüfung konnte der
  // Entleiher noch Dateien an einen längst abgelehnten, zurückgezogenen,
  // laufenden oder zurückgegebenen Vorgang hängen — die Statusseite bleibt über
  // den Token ja dauerhaft erreichbar. Die Uploads landen unlöschbar
  // (append-only) am Gegenstand und wären für das Gremium nicht mehr
  // zuzuordnen. Verbindlich geprüft wird es beim Speichern erneut.
  if (!(await isLoanContractOpen(loan))) {
    return { error: "Für diesen Vorgang sind derzeit keine Uploads möglich." };
  }

  const file = formData.get("file");
  if (!(file instanceof File)) return { error: "Keine Datei ausgewählt." };
  // Unterschriebener Vertrag als PDF oder Scan/Foto (PNG/JPG).
  const err = validateUpload(file, AUSWEIS_MIME);
  if (err) return { error: err };

  try {
    await addSignedLoanContract(loan.id, loan.itemId, file);
  } catch (e) {
    if (e instanceof LoanContractError) return { error: e.message };
    logUnexpected("inventory-contract-upload", e);
    return { error: "Die Datei konnte nicht gespeichert werden. Bitte versuche es erneut." };
  }
  // Nur anhängen — den Status stellt der Entleiher bewusst per „Vertrag
  // einsenden" weiter (submitContractAction), nicht schon beim Hochladen.
  revalidatePath(`/inventar/status/${token}`);
  return { ok: true };
}

/**
 * Entleiher bestätigt „Vertrag einsenden": alle Unterlagen sind angefügt →
 * Vorgang auf „Vertrag unterschrieben" stellen (und die Tracking-Karte in die
 * passende Spalte bewegen). Verlangt mind. ein hochgeladenes Dokument.
 */
export async function submitContractAction(
  token: string,
  _prev: PublicContractState,
  _formData: FormData,
): Promise<PublicContractState> {
  if (!(await allowFormRequest("inventory-contract"))) {
    return {
      error: "Zu viele Anfragen. Bitte versuche es in einer Minute erneut.",
    };
  }
  const loan = await getLoanByToken(token);
  if (!loan) return { error: "Vorgang nicht gefunden." };
  if (!(await isLoanContractOpen(loan))) {
    return { error: loan.status === "requested" ? "Der Vertrag wurde noch nicht bereitgestellt." : "Der Vertrag wurde bereits eingesendet." };
  }
  const existing = await listLoanAttachments(loan.id);
  const uploaded = existing.filter(
    (a) => a.kind === "loan_contract" && a.fromBorrower,
  );
  if (uploaded.length === 0) {
    return { error: "Bitte lade zuerst deine unterschriebenen Dokumente hoch." };
  }
  let submitted: boolean;
  try {
    submitted = await submitLoanContract(loan.id);
  } catch (e) {
    logUnexpected("inventory-contract-submit", e);
    return { error: "Das Einsenden konnte nicht abgeschlossen werden. Bitte lade die Seite neu und prüfe den Stand." };
  }
  if (!submitted) {
    return { error: "Der Vorgang wurde zwischenzeitlich geändert. Bitte lade die Seite neu." };
  }
  revalidatePath(`/inventar/status/${token}`);
  return { ok: true };
}

/**
 * Einreicher zieht seine Anfrage zurück (nur solange noch nicht angenommen).
 *
 * Ratenbegrenzt wie die übrigen öffentlichen Aktionen: Die Aktion schlägt bei
 * jedem Aufruf eine Datenbanktransaktion an und war als einzige des öffentlichen
 * Leih-Ablaufs ungebremst. Sie liefert nichts an die Oberfläche zurück, deshalb
 * gibt es hier keine Meldung — die Seite lädt einfach unverändert neu.
 */
export async function withdrawRequestAction(token: string): Promise<void> {
  if (!(await allowFormRequest("inventory-request"))) return;
  const loan = await getLoanByToken(token);
  if (!loan) return;
  // Die Aktion meldet nichts zurück: Ein Fehler wird protokolliert, die Seite zeigt danach den unveränderten Stand.
  try { await withdrawLoan(loan.id); } catch (e) { logUnexpected("inventory-withdraw", e); }
  revalidatePath(`/inventar/status/${token}`);
}
