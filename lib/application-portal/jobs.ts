// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

// Rendern und Siegeln der Antrags-PDFs nach dem Commit der Einreichung
// (docs/ANTRAGSPORTAL_PLAN.md, Phase 5). Die dauerhafte Warteschlange
// application_pdf_jobs übersteht Abstürze; Wiederholungen sind idempotent.
import { createHash } from "node:crypto";
import { and, asc, eq, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { applicationPdfJobs, applicationVersions, attachments, cardActivity, cards } from "@/lib/db/schema";
import { deleteStoredFile, saveAntragBuffer } from "@/lib/attachments";
import { activeSealCertificate, sealPdf } from "@/lib/seal";
import { getReceiptBranding } from "@/lib/receipt-branding";
import { publicBaseUrl } from "@/lib/public-api";
import { declarationParagraphs } from "@/lib/application-portal/model";
import { renderApplicationPdf, type ApplicationPdfData } from "@/lib/application-portal/pdf";
import { activeRows } from "@/lib/trash-visibility";
import { versionItems, versionPayload } from "@/lib/application-portal/versions";
import { cardFileFields, logFileEvent, SYSTEM_ACTOR } from "@/lib/file-audit";
import { processState } from "@/lib/process-state";

const running = processState("application-pdf-jobs", () => new Set<number>());

export function applicationPdfFileName(number: string | null, version: number): string {
  const base = number ? `${number}_Finanzantrag` : "Finanzantrag";
  return `${base}${version > 1 ? `_Fassung${version}` : ""}.pdf`;
}

/** PDF-Daten einer eingereichten Fassung (Endfassung). */
export async function versionPdfData(versionId: number, sealFingerprint: string | null): Promise<ApplicationPdfData | null> {
  const [version] = await db.select().from(applicationVersions).where(eq(applicationVersions.id, versionId));
  if (!version) return null;
  const [card] = await db.select({ number: cards.number }).from(cards).where(and(activeRows.cards, eq(cards.id, version.cardId)));
  if (!card) return null;
  const payload = versionPayload(version);
  const items = await versionItems(version.id);
  const [previous] = version.version > 1 ? await db.select().from(applicationVersions).where(and(eq(applicationVersions.cardId, version.cardId), eq(applicationVersions.version, version.version - 1))) : [];
  const hasReceipts = items.some((item) => item.annex === "B");
  return {
    preview: false, number: card.number, version: version.version, submittedAt: version.submittedAt, locationName: payload.locationName,
    applicant: payload.applicant, event: payload.event,
    items: items.map((item) => ({ position: item.position, annex: item.annex, label: item.label, productName: item.productName, requestedCents: item.requestedCents, productUrl: item.productUrl, offers: item.offers, offerReason: item.offerReason })),
    payee: hasReceipts ? payload.payee : null,
    declaration: declarationParagraphs(version.declarationText, hasReceipts), declarationVersion: version.declarationVersion,
    studentCard: payload.studentCard, sealFingerprint, verifyUrl: `${publicBaseUrl()}/antragssiegel`,
    supersedes: previous ? { version: previous.version, submittedAt: previous.submittedAt, sha256: previous.pdfSha256 } : null,
    branding: await getReceiptBranding(payload.locationId != null ? { kind: "location", id: payload.locationId } : undefined),
  };
}

/** Erzeugt, siegelt und hängt das PDF einer Fassung an. Gibt true zurück, wenn fertig. */
export async function processApplicationPdf(versionId: number): Promise<boolean> {
  if (running.has(versionId)) return false;
  running.add(versionId);
  let savedPath: string | null = null;
  try {
    const [version] = await db.select().from(applicationVersions).where(eq(applicationVersions.id, versionId));
    if (!version) return true;
    if (version.pdfAttachmentId != null) { await db.delete(applicationPdfJobs).where(eq(applicationPdfJobs.versionId, versionId)); return true; }
    const [cardMeta] = await db.select({ lockedAt: cards.lockedAt }).from(cards).where(and(activeRows.cards, eq(cards.id, version.cardId)));
    if (!cardMeta) return true;
    // Eine bereits irreversibel gesperrte Karte erlaubt keine neuen Antrags-PDF-Anhänge mehr (Trigger enforce_frozen_card_child).
    // Abgelaufenen Auftrag sauber abschließen, statt Chromium dauerhaft in einer Endlosschleife zu starten.
    if (cardMeta.lockedAt) {
      await db.transaction(async (tx) => {
        await tx.update(applicationVersions).set({ pdfState: "failed" }).where(and(eq(applicationVersions.id, versionId), sql`${applicationVersions.pdfAttachmentId} is null`));
        await tx.delete(applicationPdfJobs).where(eq(applicationPdfJobs.versionId, versionId));
      });
      return true;
    }
    const certificate = await activeSealCertificate();
    const data = await versionPdfData(versionId, certificate?.fingerprintSha256 ?? null);
    if (!data) return true;
    const rendered = Buffer.from(await renderApplicationPdf(data));
    const bytes = certificate ? await sealPdf(rendered, certificate) : rendered;
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const saved = await saveAntragBuffer(version.cardId, applicationPdfFileName(data.number, version.version), bytes, "application/pdf");
    savedPath = saved.relPath;
    const attached = await db.transaction(async (tx) => {
      const [card] = await tx.select({ id: cards.id, boardId: cards.boardId, lockedAt: cards.lockedAt }).from(cards).where(and(activeRows.cards, eq(cards.id, version.cardId))).for("update");
      const [fresh] = await tx.select().from(applicationVersions).where(eq(applicationVersions.id, versionId)).for("update");
      if (!card || !fresh || fresh.pdfAttachmentId != null) return false;
      if (card.lockedAt) {
        await tx.update(applicationVersions).set({ pdfState: "failed" }).where(eq(applicationVersions.id, versionId));
        await tx.delete(applicationPdfJobs).where(eq(applicationPdfJobs.versionId, versionId));
        return false;
      }
      // Eine inzwischen ersetzte Fassung wird direkt als „Frühere Fassung“ abgelegt.
      const kind = fresh.supersededAt ? "previous_version" as const : "finance_request" as const;
      const [attachment] = await tx.insert(attachments).values({ cardId: version.cardId, kind, filename: saved.filename, path: saved.relPath, mime: "application/pdf", size: saved.size }).returning();
      await logFileEvent(tx, { ...cardFileFields(attachment), action: "generate", actor: SYSTEM_ACTOR, sha256, details: { source: "system", version: version.version, sealed: !!certificate } });
      await tx.update(applicationVersions).set({ pdfAttachmentId: attachment.id, pdfSha256: sha256, pdfLength: bytes.length, pdfState: "ready", sealCertificateId: certificate?.id ?? null }).where(eq(applicationVersions.id, versionId));
      await tx.delete(applicationPdfJobs).where(eq(applicationPdfJobs.versionId, versionId));
      await tx.insert(cardActivity).values({ cardId: version.cardId, userId: null, type: "attachment_added", detail: certificate ? `Antrags-PDF (Fassung ${version.version}) erzeugt und gesiegelt` : `Antrags-PDF (Fassung ${version.version}) erzeugt (ohne Siegel)` });
      // Die Kartenzeile selbst ändert sich nicht; offene Statusseiten sollen das fertige PDF trotzdem zeigen.
      await tx.execute(sql`select pg_notify('card_change', ${JSON.stringify({ boardId: card.boardId, cardId: card.id })})`);
      return true;
    });
    if (!attached) { await deleteStoredFile(saved.relPath); savedPath = null; return true; }
    savedPath = null;
    return true;
  } catch (error) {
    if (savedPath) await deleteStoredFile(savedPath);
    const message = error instanceof Error ? error.message.slice(0, 300) : "Unbekannter Fehler";
    await db.update(applicationPdfJobs).set({ attempts: sql`${applicationPdfJobs.attempts} + 1`, lastAttemptAt: new Date(), lastError: message }).where(eq(applicationPdfJobs.versionId, versionId)).catch(() => undefined);
    console.error("[application-portal] PDF-Erzeugung fehlgeschlagen", error instanceof Error ? error.name : "Error");
    return false;
  } finally {
    running.delete(versionId);
  }
}

/** Ausstehende PDF-Aufträge wiederholen (Scheduler). */
export async function retryApplicationPdfs(limit = 10, options: { minUntriedAgeMs?: number } = {}): Promise<number> {
  const due = new Date(Date.now() - 60_000);
  const untriedCutoff = options.minUntriedAgeMs ? new Date(Date.now() - options.minUntriedAgeMs) : null;
  const rows = await db.select({ versionId: applicationPdfJobs.versionId }).from(applicationPdfJobs)
    .innerJoin(applicationVersions, eq(applicationVersions.id, applicationPdfJobs.versionId))
    // Karten im Papierkorb lassen sich nicht ändern; ihre Aufträge ruhen bis zur Wiederherstellung.
    .innerJoin(cards, and(eq(cards.id, applicationVersions.cardId), activeRows.cards))
    .where(
      untriedCutoff
        ? sql`((${applicationPdfJobs.lastAttemptAt} is null and ${applicationPdfJobs.createdAt} < ${untriedCutoff}) or ${applicationPdfJobs.lastAttemptAt} < ${due})`
        : sql`(${applicationPdfJobs.lastAttemptAt} is null or ${applicationPdfJobs.lastAttemptAt} < ${due})`,
    )
    // Noch nie Versuchte zuerst, dann die am längsten Wartenden: Dauerhaft scheiternde Aufträge halten so keine neuen auf.
    .orderBy(sql`${applicationPdfJobs.lastAttemptAt} asc nulls first`, asc(applicationPdfJobs.createdAt)).limit(limit);
  let done = 0;
  for (const row of rows) if (await processApplicationPdf(row.versionId)) done++;
  return done;
}

