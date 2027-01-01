// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
// Unit-Regressionstests für Audit-Runde 17.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { generateKeyPairSync } from "node:crypto";
import forge from "node-forge";
import { PDFDocument } from "pdf-lib";
import sharp from "sharp";
import { blockingIssues, emptyDraft, stepIssues } from "../lib/application-portal/model";
import { renderInvoicePdf } from "../lib/e-invoice/pdf";
import type { InvoiceView } from "../lib/e-invoice/present";
import { signPdf } from "../lib/sign";
import { isSafeNextcloudFolder } from "../lib/nextcloud";
import { sweepCutoff } from "../lib/done-archive";
import { checkSsoSession, invalidateSsoSession, SSO_CHECK_INTERVAL_MS } from "../lib/auth/sso";
import { canAddWorkingFiles, canRemoveWorkingFile } from "../lib/cashbook/working-files";

const validContext = { hasStudentCard: true, locationValid: true, thresholdCents: 3000 };

function makeValidDraft() {
  const draft = emptyDraft();
  draft.applicant = { name: "Erika Muster", email: "erika@example.org" };
  draft.event = { title: "Sommerfest", date: "2026-07-01", place: "Campus", participants: 50, description: "Gemeinsame Veranstaltung" };
  draft.invoiceChosen = true;
  draft.receiptConfirmed = true;
  draft.items = [
    {
      id: "p1",
      label: "Anlage",
      amountCents: 10000,
      invoice: true,
      productName: "Box",
      productUrl: "https://shop.example.org/item",
      offers: [
        { url: "https://a.example.org/item", priceCents: 11000 },
        { url: "https://b.example.org/item", priceCents: 12000 },
      ],
      offerReason: "",
    },
    {
      id: "p2",
      label: "Getränke",
      amountCents: 2000,
      invoice: false,
      productName: "",
      productUrl: "",
      offers: [],
      offerReason: "",
    },
  ];
  draft.payee = {
    holder: "Erika Muster",
    iban: "DE02120300000000202051",
    bank: "Testbank",
    reason: "Vor-Ort-Einkauf",
  };
  return draft;
}

test("R17-B1: Zero-Width- und Steuerzeichen umgehen weder Pflichtfelder noch Angebots-Eindeutigkeit", () => {
  const base = makeValidDraft();
  assert.deepEqual(blockingIssues(base, validContext), []);

  // Zero-Width-Space / BOM / C0 in Pflichtfeldern
  const zw = "\u200B\u2060\uFEFF\u0007";
  const dirty = makeValidDraft();
  dirty.applicant.name = zw;
  dirty.event.title = zw;
  dirty.event.place = zw;
  dirty.event.description = zw;
  dirty.items[0].label = zw;
  dirty.items[0].offers[0].priceCents = 5000; // günstiger → Begründung Pflicht
  dirty.items[0].offerReason = zw;
  dirty.payee.holder = zw;
  dirty.payee.bank = zw;
  dirty.payee.reason = zw;

  const issues = stepIssues(dirty, validContext);
  assert.ok(issues.person.some((m) => /Namen/.test(m)));
  assert.ok(issues.event.some((m) => /Antragsgegenstand/.test(m)));
  assert.ok(issues.event.some((m) => /Ort/.test(m)));
  assert.ok(issues.event.some((m) => /beschreibe/.test(m)));
  assert.ok(issues.costs.some((m) => /Bezeichnung/.test(m)));
  assert.ok(issues.annex_a.some((m) => /günstiger/.test(m)));
  assert.ok(issues.annex_b.some((m) => /Kontoinhaber/.test(m)));
  assert.ok(issues.annex_b.some((m) => /Bank/.test(m)));
  assert.ok(issues.annex_b.some((m) => /begründe/.test(m)));

  // Identische Vergleichs-URLs mit eingebettetem Zero-Width-Space müssen als Duplikat erkannt werden
  const dupOffers = makeValidDraft();
  dupOffers.items[0].offers[0].url = "https://shop.example.org/item\u200B";
  dupOffers.items[0].offers[1].url = "https://shop.example.org/item\uFEFF";
  const dupIssues = stepIssues(dupOffers, validContext);
  assert.ok(
    dupIssues.annex_a.some((m) => /verschiedene Links/.test(m)),
    `Erwartet Duplikat-Fehler für Zero-Width-URLs, erhielt: ${dupIssues.annex_a.join("; ")}`,
  );
});

test("R17-B4/D5: E-Rechnungs-PDF zählt nur eingebettete Dateien gegen MAX_FILES und bettet Bilder ohne extra Chromium ein", async () => {
  const png = await sharp({
    create: { width: 16, height: 16, channels: 3, background: { r: 20, g: 120, b: 200 } },
  }).png().toBuffer();

  // 35 reine URL-Verweise (kein base64) vor einer eingebetteten PNG-Anlage
  const urlRefs = Array.from({ length: 35 }, (_, i) => ({
    name: `ref-${i}.pdf`,
    description: `Verweis ${i}`,
    mime: "application/pdf",
    base64: "",
    url: `https://example.org/ref/${i}`,
  }));
  const view: InvoiceView = {
    title: "Rechnung RE-17",
    format: "XRechnung",
    info: [{ label: "Rechnungsnummer", value: "RE-17" }],
    warnings: [],
    seller: [{ label: "Name", value: "Lieferant GmbH" }],
    buyer: [{ label: "Name", value: "StuRa" }],
    lines: [{ position: "1", depth: 0, name: "Material", details: [], quantity: "1", price: "10,00 €", vat: "19 %", net: "10,00 €" }],
    totals: [{ label: "Gesamt", value: "11,90 €", strong: true }],
    vat: [],
    payment: [],
    notes: [],
    parties: [],
    references: [],
    files: [
      ...urlRefs,
      { name: "beleg.png", description: "Foto", mime: "image/png", base64: png.toString("base64"), url: "" },
    ],
    extras: [],
  };

  const pdfBytes = await renderInvoicePdf(view);
  const doc = await PDFDocument.load(pdfBytes);
  assert.ok(doc.getPageCount() >= 2, "Eingebettetes Bild nach 35 URL-Verweisen muss eigene PDF-Seite erhalten");
  const hasImageXObject = doc.context.enumerateIndirectObjects().some(([, obj]) =>
    String(obj).includes("/Subtype /Image"),
  );
  assert.equal(hasImageXObject, true, "PNG-Anlage muss als Bild-XObject eingebettet sein");
});

test("R17-E10: signPdf lehnt ungültige Signaturseite statt unsichtbarem [0,0,0,0]-Widget ab", async () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  const key = forge.pki.privateKeyFromPem(privateKey);
  const cert = forge.pki.createCertificate();
  cert.publicKey = forge.pki.publicKeyFromPem(publicKey);
  cert.serialNumber = "01";
  cert.validity.notBefore = new Date(Date.now() - 60_000);
  cert.validity.notAfter = new Date(Date.now() + 86_400_000);
  const attrs = [{ name: "commonName", value: "Test Signer" }];
  cert.setSubject(attrs);
  cert.setIssuer(attrs);
  cert.sign(key, forge.md.sha256.create());
  const p12Asn1 = forge.pkcs12.toPkcs12Asn1(key, [cert], "secret", { algorithm: "3des" });
  const p12 = Buffer.from(forge.asn1.toDer(p12Asn1).getBytes(), "binary");

  const doc = await PDFDocument.create();
  doc.addPage([400, 400]);
  const basePdf = Buffer.from(await doc.save());

  await assert.rejects(
    signPdf(basePdf, {
      p12,
      passphrase: "secret",
      signerName: "Test Signer",
      dateLabel: "01.01.2026",
      placement: { page: 5, xRatio: 0.1, yRatio: 0.1, wRatio: 0.3, hRatio: 0.1 },
    }),
    /Ungültige Signaturseite/,
  );
});

test("R17-A2/A7/E8/E9: Schutzprüfungen in Live-Refresh, SSE, Agenda und Inventar-Zertifikatsprüfung", () => {
  const liveRefresh = readFileSync("components/AppLiveRefresh.tsx", "utf8");
  assert.ok(liveRefresh.includes("/^\\/(intern|admin|finanzen|vorlagen|archiv)(\\/|$)/"));

  const sse = readFileSync("lib/sse.ts", "utf8");
  assert.match(sse, /"Cache-Control":\s*"private, no-store, no-transform"/);

  const agenda = readFileSync("components/meetings/Agenda.tsx", "utf8");
  assert.doesNotMatch(agenda, /sectionItems\.reduce\(\(sum,item\)=>sum\+item\.durationMinutes,0\)/);
  assert.match(agenda, /sectionItems\.reduce\(\(sum,item\)=>sum\+agendaMinutes\(item\),0\)/);

  const itemPage = readFileSync("app/intern/inventar/item/[itemId]/page.tsx", "utf8");
  const loanPage = readFileSync("app/intern/inventar/loan/[loanId]/page.tsx", "utf8");
  assert.doesNotMatch(itemPage, /hasCert=\{!!user\.certSubject\}/);
  assert.doesNotMatch(loanPage, /hasCert=\{!!user\.certSubject\}/);
  assert.match(itemPage, /hasCert=\{!!user\.certP12Enc\}/);
  assert.match(loanPage, /hasCert=\{!!user\.certP12Enc\}/);
});

test("R17-P2: Nextcloud-Zielordner, DST-Lücke in sweepCutoff, SSO-Revocation-TTL und Bürokraft-Arbeitshilfen", async () => {
  // Nextcloud-Pfadvalidierung
  assert.equal(isSafeNextcloudFolder("/"), true);
  assert.equal(isSafeNextcloudFolder("/Anträge/2026"), true);
  assert.equal(isSafeNextcloudFolder("Archiv/Kasse 2026"), true);
  for (const bad of ["", "   ", "..", ".", "/..", "/a/../b", "/a/./b", "/a\\b", "/a?x=1", "/a#frag", "/a\nb"]) {
    assert.equal(isSafeNextcloudFolder(bad), false, `Sollte abgelehnt werden: ${JSON.stringify(bad)}`);
  }

  // Sommerzeit-Lücke Europe/Berlin (2026-03-29 02:00 → 03:00): 02:30 darf nicht auf 01:30 CET fallen
  const beforeGap = new Date("2026-03-29T00:45:00Z"); // 01:45 CET
  assert.equal(sweepCutoff("02:30", beforeGap)?.toISOString(), "2026-03-28T01:30:00.000Z");
  const afterGap = new Date("2026-03-29T01:45:00Z"); // 03:45 CEST
  assert.equal(sweepCutoff("02:30", afterGap)?.toISOString(), "2026-03-29T01:30:00.000Z");

  // Abgemeldetes SSO-Token bleibt über SSO_CHECK_INTERVAL_MS hinaus bis authExpiresAt gesperrt
  const realNow = Date.now;
  const base = realNow();
  try {
    Date.now = () => base;
    const expires = base + 3_600_000;
    const token = `r17-p2-rt-${base}`;
    invalidateSsoSession({ refreshToken: token, authExpiresAt: expires });
    Date.now = () => base + SSO_CHECK_INTERVAL_MS + 60_000;
    const status = await checkSsoSession({ userId: 1, refreshToken: token, authExpiresAt: expires }, "sub-r17");
    assert.equal(status, "invalid");
  } finally {
    Date.now = realNow;
  }

  // Bürokraft mit zusätzlicher Lesefreigabe behält Bearbeitungshilfen-Rechte auf offenen Büchern
  assert.equal(canAddWorkingFiles("read", false, false), false);
  assert.equal(canAddWorkingFiles("read", false, true), true);
  assert.equal(canAddWorkingFiles("read", true, true), false);
  assert.equal(canRemoveWorkingFile("read", false, 7, 7, true), true);
  assert.equal(canRemoveWorkingFile("read", false, 7, 8, true), false);
});
