"use server";

import { revalidatePath } from "next/cache";
import { EInvoiceError, isXml, validateReceiptUpload } from "@/lib/e-invoice/upload";
import { logActivity } from "@/lib/activity";
import { archiveAfterCommit } from "@/lib/archive";
import { applyStatusTriggerAssignments, applyTriggerAssignments } from "@/lib/trigger-assignments";
import { logUnexpected } from "@/lib/reports/errors";
import { allowFormRequest } from "@/lib/rate-limit";
import { resolveApplicationCardId } from "@/lib/public-status";
import { assertPublicUploadAllowed, storePublicAttachment, submitPublicWorkflow, PublicWorkflowError } from "@/lib/public-workflow";
import { parseItemIds, ReceiptItemError } from "@/lib/application-portal/receipt-items";

export type PublicUploadState = { error?: string; success?: string };

export async function addPublicFileAction(token: string, _prev: PublicUploadState, formData: FormData): Promise<PublicUploadState> {
  if (!(await allowFormRequest("public-upload"))) return { error: "Zu viele Uploads. Bitte versuche es in einer Minute erneut." };
  const cardId = await resolveApplicationCardId(token);
  if (cardId == null) return { error: "Antrag nicht gefunden." };
  const purpose = formData.get("purpose") ?? "general";
  if (purpose !== "general" && purpose !== "resubmission" && purpose !== "receipt") return { error: "Ungültige Uploadart." };
  const file = formData.get("file");
  if (!(file instanceof File) || !file.size) return { error: "Bitte eine PDF-Datei oder E-Rechnung auswählen." };
  const error = validateReceiptUpload(file);
  if (error) return { error };
  // Lesen und Darstellen einer XML-Rechnung kostet deutlich mehr als das Ablegen einer PDF.
  if (isXml(file) && !(await allowFormRequest("public-upload:xml", { limit: 10, windowMs: 60_000 }))) return { error: "Zu viele E-Rechnungen in kurzer Zeit. Bitte versuche es in einer Minute erneut." };
  let itemIds: number[] = [];
  try { itemIds = purpose === "receipt" ? parseItemIds(formData.getAll("itemId")) : []; }
  catch (e) { return { error: e instanceof ReceiptItemError ? e.message : "Ungültige Auswahl." }; }
  let filename: string;
  try { await assertPublicUploadAllowed(cardId, purpose); filename = await storePublicAttachment(cardId, purpose, file, itemIds); }
  catch (e) {
    if (e instanceof PublicWorkflowError || e instanceof EInvoiceError) return { error: e.message };
    logUnexpected("status-upload", e);
    return { error: "Datei konnte nicht zugeordnet werden. Bitte erneut versuchen." };
  }
  // Committed uploads remain successful even if ancillary activity logging fails.
  try { await logActivity(cardId, null, "attachment_added", `Datei eingereicht (öffentlich, ${purpose}): ${filename}`); } catch { /* upload remains successful */ }
  revalidatePath(`/status/${token}`);
  return { success: `Hinzugefügt: ${filename}` };
}

export async function submitPublicAction(token: string, _prev: PublicUploadState, formData: FormData): Promise<PublicUploadState> {
  if (!(await allowFormRequest("public-submit"))) return { error: "Zu viele Anfragen. Bitte versuche es in einer Minute erneut." };
  const cardId = await resolveApplicationCardId(token);
  if (cardId == null) return { error: "Antrag nicht gefunden." };
  const purpose = formData.get("purpose");
  if (purpose !== "receipt" && purpose !== "resubmission") return { error: "Bitte den Einreichungsbereich auswählen." };
  try {
    const result = await submitPublicWorkflow(cardId, purpose);
    await logActivity(cardId, null, "status", purpose === "receipt" ? "Quittung eingereicht (öffentlich)" : "Nachreichung eingereicht (öffentlich)");
    if (result.target != null) {
      await applyStatusTriggerAssignments(cardId, result.target, ["receipt"]);
      await archiveAfterCommit(cardId);
    } else if (purpose === "receipt") {
      await applyTriggerAssignments(cardId, ["receipt"]);
    } else if (purpose === "resubmission") {
      await applyTriggerAssignments(cardId, ["resubmit"]);
    }
    revalidatePath(`/status/${token}`);
    revalidatePath(`/intern/board/${result.boardId}`);
    return { success: "Eingereicht. Vielen Dank!" };
  } catch (e) {
    if (e instanceof PublicWorkflowError) return { error: e.message };
    logUnexpected("status-submit", e);
    return { error: "Einreichen konnte nicht abgeschlossen werden. Bitte den Status prüfen." };
  }
}
