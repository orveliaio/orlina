// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

// Antragsdeckblatt für Exporte und Reports (docs/ANTRAGSPORTAL_PLAN.md, Phase 10):
// Reihenfolge Deckblatt → Antragsbescheid → eingereichter Antrag.
import { formatCents } from "@/lib/money";
import { currentVersion, itemTotals, versionItems, versionPayload } from "@/lib/application-portal/versions";
import type { Card } from "@/lib/db/schema";

const day = (value: string) => value ? value.split("-").reverse().join(".") : "—";

/** Faktenzeilen des Antragsdeckblatts, null für Karten ohne Portal-Antrag. */
export async function portalCoverRows(
  card: Pick<Card, "id" | "number" | "title" | "lockedAt" | "applicationDecision" | "decidedAt" | "withdrawnAt">,
  visible?: ReadonlySet<string>,
): Promise<[string, string][] | null> {
  const version = await currentVersion(card.id);
  if (!version) return null;
  const payload = versionPayload(version), items = await versionItems(version.id), totals = itemTotals(items);
  const decision = card.applicationDecision === "approved" ? "Angenommen" : card.applicationDecision === "rejected" ? "Abgelehnt" : "Noch nicht entschieden";
  // Solange Positionen offen sind, wäre die Summe („genehmigt 0,00 €“) als Entscheidung zu lesen.
  const amounts = (annex?: "A" | "B") => {
    const group = items.filter((item) => !annex || item.annex === annex), open = group.filter((item) => item.approvedCents == null).length;
    const { requested, approved } = annex ? totals[annex === "A" ? "a" : "b"] : totals.total;
    const pending = open > 0 && card.applicationDecision !== "rejected";
    return `beantragt ${formatCents(requested)}, ${!pending ? `genehmigt ${formatCents(approved)}` : open === group.length ? "Genehmigung noch offen" : `bisher genehmigt ${formatCents(approved)} (${open} von ${group.length} Positionen noch offen)`}`;
  };
  return [
    ...(!visible || visible.has("number") ? [["Antragsnummer", card.number ?? "Ohne Antragsnummer"] as [string, string]] : []),
    ["Fassung", `${version.version} vom ${version.submittedAt.toLocaleDateString("de-DE", { timeZone: "Europe/Berlin" })}`],
    ["Titel", card.title],
    ["Antragsteller/in", payload.applicant.name],
    ["Antragsgegenstand", [payload.event.title, payload.event.date && day(payload.event.date), payload.event.place, payload.event.participants && `${payload.event.participants} Personen erwartet`].filter(Boolean).join(", ")],
    ["Anlage A (Rechnung)", amounts("A")],
    ["Anlage B (Quittung)", amounts("B")],
    ["Gesamt", amounts()],
    ["Entscheidung", card.withdrawnAt ? "Zurückgezogen" : `${decision}${card.decidedAt ? ` (${card.decidedAt.toLocaleDateString("de-DE", { timeZone: "Europe/Berlin" })})` : ""}${card.applicationDecision && !card.lockedAt ? " – Bescheid: Entwurf, noch nicht freigegeben" : ""}`],
  ];
}
