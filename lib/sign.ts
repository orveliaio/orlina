// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

import { randomBytes } from "node:crypto";
import {
  PDFArray,
  PDFHexString,
  PDFInvalidObject,
  PDFNumber,
  PDFContentStream,
  PDFDict,
  PDFDocument,
  PDFName,
  PDFPage,
  PDFRef,
  PDFString,
  StandardFonts,
  concatTransformationMatrix,
  popGraphicsState,
  pushGraphicsState,
  rgb,
} from "pdf-lib";
import { P12Signer } from "@signpdf/signer-p12";
import { pdflibAddPlaceholder } from "@signpdf/placeholder-pdf-lib";
import { appendPdfRevision, documentHasSignatures, EncryptedPdfError } from "@/lib/pdf-incremental";
import { CertError } from "@/lib/cert";
import { placeVisibleBox, refreshFieldAppearances, safeFieldName, sanitizeWinAnsi } from "@/lib/pdf-edit";

const SIGNATURE_LENGTH = 30000;
const MAX_SIGNATURE_LENGTH = 200_000;

/**
 * Platz für die Signatur in Hex-Zeichen. Die Signatur enthält alle Zertifikate der .p12; eine Datei mit langer Kette
 * passte nicht in den festen Platz und jedes Signieren scheiterte. Die Dateigröße ist eine sichere Obergrenze für
 * die Zertifikate, dazu kommt die eigentliche Signatur. Übliche Dateien bleiben beim bisherigen Platz.
 */
function signatureLength(p12: Buffer): number {
  const needed = 2 * (p12.length + 2500);
  if (needed > MAX_SIGNATURE_LENGTH) throw new CertError("Die .p12-Datei enthält zu viele Zertifikate für eine PDF-Signatur.");
  return Math.max(SIGNATURE_LENGTH, needed);
}
const SUBFILTER_ADOBE_PKCS7_DETACHED = "adbe.pkcs7.detached";

/** Erzeugt einen unvorhersehbaren Platzhalter-Namen pro Signaturvorgang. */
function makeByteRangePlaceholder(): string {
  return `ORLINA_BR_${randomBytes(12).toString("hex")}`;
}

/**
 * Sucht genau das neu erzeugte Signaturobjekt `sigRef` (von hinten, damit inkrementelle
 * Updates nicht von älteren Byte-Sequenzen im Originaldokument abgelenkt werden) und
 * ersetzt ausschließlich darin `/ByteRange` und `/Contents`.
 */
async function embedCmsSignature(
  pdfBuffer: Buffer,
  sigRef: PDFRef,
  byteRangePlaceholder: string,
  signer: P12Signer,
  expectedLength: number,
): Promise<Buffer> {
  let pdf = Buffer.from(pdfBuffer);
  while (pdf.length > 0 && (pdf[pdf.length - 1] === 0x0a || pdf[pdf.length - 1] === 0x0d)) {
    pdf = pdf.subarray(0, pdf.length - 1);
  }
  const objHeader = Buffer.from(`${sigRef.objectNumber} ${sigRef.generationNumber} obj`, "latin1");
  let objStart = -1;
  let searchFrom = pdf.length;
  while (searchFrom >= 0) {
    const idx = pdf.lastIndexOf(objHeader, searchFrom);
    if (idx < 0) break;
    const beforeOk = idx === 0 || pdf[idx - 1] === 0x0a || pdf[idx - 1] === 0x0d;
    const afterPos = idx + objHeader.length;
    const afterOk = afterPos < pdf.length && (pdf[afterPos] === 0x0a || pdf[afterPos] === 0x0d || pdf[afterPos] === 0x20);
    if (beforeOk && afterOk) {
      objStart = idx;
      break;
    }
    searchFrom = idx - 1;
  }
  if (objStart < 0) throw new Error("Signaturobjekt im PDF nicht gefunden.");
  let objEnd = -1;
  let endSearch = objStart + objHeader.length;
  while (endSearch < pdf.length) {
    const idx = pdf.indexOf(Buffer.from("endobj", "latin1"), endSearch);
    if (idx < 0) break;
    const beforeOk = pdf[idx - 1] === 0x0a || pdf[idx - 1] === 0x0d || pdf[idx - 1] === 0x20;
    const afterPos = idx + 6;
    const afterOk = afterPos === pdf.length || pdf[afterPos] === 0x0a || pdf[afterPos] === 0x0d || pdf[afterPos] === 0x20;
    if (beforeOk && afterOk) {
      objEnd = idx;
      break;
    }
    endSearch = idx + 6;
  }
  if (objEnd < 0) throw new Error("Signaturobjekt im PDF unvollständig.");

  const objSlice = pdf.subarray(objStart, objEnd).toString("latin1");
  const brRe = new RegExp(`/ByteRange\\s*\\[\\s*0\\s+/${byteRangePlaceholder}\\s+/${byteRangePlaceholder}\\s+/${byteRangePlaceholder}\\s*\\]`);
  const brMatch = brRe.exec(objSlice);
  if (!brMatch || brMatch.index == null) throw new Error("ByteRange-Platzhalter im Signaturobjekt nicht gefunden.");
  const byteRangeStart = objStart + brMatch.index;
  const byteRangeLen = brMatch[0].length;
  const byteRangeEnd = byteRangeStart + byteRangeLen;

  const contentsTagPos = pdf.indexOf(Buffer.from("/Contents", "latin1"), byteRangeEnd);
  if (contentsTagPos < 0 || contentsTagPos >= objEnd) throw new Error("Contents-Platzhalter im Signaturobjekt nicht gefunden.");
  const placeholderPos = pdf.indexOf(0x3c /* '<' */, contentsTagPos);
  const placeholderEnd = placeholderPos >= 0 ? pdf.indexOf(0x3e /* '>' */, placeholderPos + 1) : -1;
  if (placeholderPos < 0 || placeholderEnd < 0 || placeholderEnd >= objEnd) {
    throw new Error("Contents-Begrenzung im Signaturobjekt ungültig.");
  }
  const placeholderLengthWithBrackets = placeholderEnd + 1 - placeholderPos;
  const placeholderLength = placeholderLengthWithBrackets - 2;
  if (placeholderLength !== expectedLength || placeholderLength % 2 !== 0) {
    throw new Error("Unerwartete Länge des Signatur-Platzhalters.");
  }
  for (let i = placeholderPos + 1; i < placeholderEnd; i++) {
    if (pdf[i] !== 0x00) throw new Error("Signatur-Platzhalter ist nicht leer.");
  }

  const byteRange = [0, placeholderPos, placeholderPos + placeholderLengthWithBrackets, pdf.length - (placeholderPos + placeholderLengthWithBrackets)];
  let actualByteRange = `/ByteRange [${byteRange.join(" ")}]`;
  if (actualByteRange.length > byteRangeLen) throw new Error("ByteRange passt nicht in den Platzhalter.");
  actualByteRange += " ".repeat(byteRangeLen - actualByteRange.length);

  pdf = Buffer.concat([pdf.subarray(0, byteRangeStart), Buffer.from(actualByteRange, "latin1"), pdf.subarray(byteRangeEnd)]);
  const payload = Buffer.concat([pdf.subarray(0, byteRange[1]), pdf.subarray(byteRange[2], byteRange[2] + byteRange[3])]);
  const raw = await signer.sign(payload);
  if (raw.length * 2 > placeholderLength) {
    throw new Error(`Signatur überschreitet Platzhalterlänge (${raw.length * 2} > ${placeholderLength}).`);
  }
  const signatureHex = raw.toString("hex") + "0".repeat(placeholderLength - raw.length * 2);
  return Buffer.concat([pdf.subarray(0, byteRange[1]), Buffer.from(`<${signatureHex}>`, "latin1"), pdf.subarray(byteRange[2])]);
}

// Sichtbare Platzierung der Signatur: Anteile der Seitenmaße von OBEN-LINKS.
export type SignPlacement = {
  page: number;
  xRatio: number;
  yRatio: number;
  wRatio: number;
  hRatio: number;
};

export type SignOptions = {
  p12: Buffer;
  passphrase: string;
  signerName: string;
  dateLabel: string; // vorformatiertes Datum (Europe/Berlin) für die Anzeige
  reason?: string;
  location?: string;
  placement?: SignPlacement; // fehlt → unsichtbare (nur kryptografische) Signatur
  additionalText?: { placement: SignPlacement; text: string }[];
  signatureImage?: Buffer; // optionales Unterschriftsbild (PNG/JPG), rein optisch
  /**
   * Zertifizierungssignatur (DocMDP) statt gewöhnlicher Signatur. 1 = keine
   * Änderungen erlaubt (Antragssiegel, docs/ANTRAGSPORTAL_PLAN.md). Nur für das
   * erste Signieren eines Dokuments zulässig.
   */
  certify?: 1 | 2 | 3;
};

/**
 * Bereitet die AcroForm eines bestehenden Formulars fürs Signieren vor, damit
 * Adobe die Signatur erkennt:
 *
 * 1) `/Fields` zu einem DIREKTEN Array machen. `@signpdf/placeholder-pdf-lib`
 *    prüft `Fields instanceof PDFArray` über `acroForm.get(...)` (ohne zu
 *    dereferenzieren). Bei indirektem `/Fields` (echte Acrobat-/LibreOffice-
 *    Formulare) schlägt der Test fehl → die Lib ERSETZT das Array durch ein neues
 *    mit nur dem Signaturfeld und löscht alle Formularfelder. Vorher auflösen →
 *    die Lib ERGÄNZT korrekt.
 *
 * 2) `/NeedAppearances` entfernen. Steht es auf `true` (typisch bei mit Adobe
 *    Sign erzeugten Formularen), würde Adobe beim Öffnen ALLE Feld-Darstellungen
 *    neu generieren — also das Dokument NACH der Signatur verändern — und zeigt
 *    die Signatur deshalb GAR NICHT an (poppler/qpdf sind hier nachlässiger). Die
 *    Feldwerte haben bereits eigene Appearance-Streams, daher ist das Entfernen
 *    optisch unkritisch.
 */
function prepareAcroFormForSigning(doc: PDFDocument): void {
  try {
    const acroForm = doc.catalog.lookupMaybe(PDFName.of("AcroForm"), PDFDict);
    if (!acroForm) return;
    const fields = acroForm.lookupMaybe(PDFName.of("Fields"), PDFArray);
    if (fields) acroForm.set(PDFName.of("Fields"), fields);
    if (acroForm.has(PDFName.of("NeedAppearances"))) {
      acroForm.delete(PDFName.of("NeedAppearances"));
    }
  } catch {
    // Defensiv: bei exotischen PDFs lieber ohne Vorbereitung weiter signieren.
  }
}

/**
 * Signiert ein PDF kryptografisch (PAdES, CMS/PKCS#7 detached) mit dem .p12 des
 * Nutzers. Bei gesetzter Platzierung wird zusätzlich eine sichtbare
 * Signatur-Box gezeichnet (das Signatur-Widget selbst zeichnet nichts).
 */
export async function signPdf(pdf: Buffer, opts: SignOptions): Promise<Buffer> {
  const doc = await PDFDocument.load(pdf, { ignoreEncryption: true, updateMetadata: false });
  if (doc.isEncrypted) throw new EncryptedPdfError();
  if (documentHasSignatures(doc)) {
    if (opts.certify) throw new Error("Eine Zertifizierungssignatur muss die erste Signatur eines Dokuments sein.");
    return signPdfIncremental(pdf, opts);
  }
  // AcroForm fürs Signieren vorbereiten: Felder retten + NeedAppearances entfernen
  // (sonst zeigt Adobe die Signatur bei Formularen nicht an — s. Helfer).
  prepareAcroFormForSigning(doc);
  const pages = doc.getPages();

  let widgetRect: [number, number, number, number] = [0, 0, 0, 0];
  let targetPage = pages[0];

  const pl = opts.placement;
  if (pl && !pages[pl.page]) {
    throw new Error("Ungültige Signaturseite.");
  }
  if (pl && pages[pl.page]) {
    targetPage = pages[pl.page];
    const { rect } = placeVisibleBox(targetPage, pl, {width:60,height:28});
    widgetRect = [rect.x, rect.y, rect.x+rect.width, rect.y+rect.height];
  }

  const byteRangePlaceholder = makeByteRangePlaceholder();
  const sigRef = await addSignaturePlaceholder(doc, targetPage, opts, widgetRect, byteRangePlaceholder);
  refreshFieldAppearances(doc.getForm());

  // ByteRange/Contents müssen unkomprimiert im Signaturobjekt liegen → keine Object Streams.
  const withPlaceholder = await doc.save({ useObjectStreams: false, updateFieldAppearances: false });
  const signer = new P12Signer(opts.p12, { passphrase: opts.passphrase });
  return embedCmsSignature(Buffer.from(withPlaceholder), sigRef, byteRangePlaceholder, signer, signatureLength(opts.p12));
}

/**
 * Inhalt eines PDF-Strings. pdf-lib und der Platzhalter von @signpdf schreiben den
 * Wert unverändert zwischen zwei Klammern: Eine offene Klammer oder ein Backslash im
 * Grund oder Namen zerstörte sonst das Signaturwörterbuch. Zeichen außerhalb von
 * Latin-1 werden als UTF-16BE mit Oktalsequenzen geschrieben.
 */
function pdfStringContent(value: string): string {
  const octal = (byte: number) => `\\${byte.toString(8).padStart(3, "0")}`;
  if (/^[\x20-\x7e\xa1-\xff]*$/.test(value)) return value.replace(/[\\()]/g, "\\$&");
  const units = [0xfeff, ...Array.from({ length: value.length }, (_, index) => value.charCodeAt(index))];
  return units.map((unit) => octal(unit >> 8) + octal(unit & 0xff)).join("");
}

/**
 * Macht die Signatur zur Zertifizierungssignatur (ISO 32000-1, 12.8.2.2): Die
 * Signatur verweist per DocMDP-Transformation auf die erlaubten Änderungen, der
 * Katalog nennt sie unter /Perms. P=1 untersagt jede weitere Änderung.
 * Der Platzhalter von @signpdf liegt als vorab serialisiertes Objekt vor; es wird
 * mit denselben Einträgen plus /Reference neu geschrieben.
 */
function certifySignature(doc: PDFDocument, widget: PDFDict, permission: 1 | 2 | 3, opts: SignOptions, signingTime: Date, byteRangePlaceholder: string) {
  const signatureRef = widget.get(PDFName.of("V"));
  if (!(signatureRef instanceof PDFRef)) throw new Error("Signaturwörterbuch fehlt.");
  const byteRange = PDFArray.withContext(doc.context);
  byteRange.push(PDFNumber.of(0));
  for (let i = 0; i < 3; i++) byteRange.push(PDFName.of(byteRangePlaceholder));
  const signature = doc.context.obj({
    Type: "Sig", Filter: "Adobe.PPKLite", SubFilter: SUBFILTER_ADOBE_PKCS7_DETACHED, ByteRange: byteRange,
    Contents: PDFHexString.of(String.fromCharCode(0).repeat(signatureLength(opts.p12))),
    Reason: PDFString.of(pdfStringContent(opts.reason ?? "Digitale Signatur")), M: PDFString.fromDate(signingTime), ContactInfo: PDFString.of(""),
    Name: PDFString.of(pdfStringContent(opts.signerName)), Location: PDFString.of(pdfStringContent(opts.location ?? "")),
    Prop_Build: { Filter: { Name: "Adobe.PPKLite" }, App: { Name: "Orlina" } },
    Reference: [{ Type: "SigRef", TransformMethod: "DocMDP", TransformParams: { Type: "TransformParams", P: permission, V: PDFName.of("1.2") } }],
  });
  const buffer = new Uint8Array(signature.sizeInBytes());
  signature.copyBytesInto(buffer, 0);
  doc.context.assign(signatureRef, PDFInvalidObject.of(buffer));
  doc.catalog.set(PDFName.of("Perms"), doc.context.obj({ DocMDP: signatureRef }));
}

/** The upstream placeholder always uses Signature1; PDF field names must be unique. */
async function addSignaturePlaceholder(doc: PDFDocument, page: PDFPage, opts: SignOptions, widgetRect: number[], byteRangePlaceholder: string): Promise<PDFRef> {
  const decodeCache = new WeakMap<object, string>();
  const usedNames = new Set<string>();
  for (const field of doc.getForm().getFields()) {
    const name = safeFieldName(field, decodeCache);
    if (name) usedNames.add(name);
  }
  let counter = 1;
  while (usedNames.has(`Signature${counter}`)) counter++;
  const signingTime = new Date();
  pdflibAddPlaceholder({pdfPage:page, reason:pdfStringContent(opts.reason ?? "Digitale Signatur"), contactInfo:"", name:pdfStringContent(opts.signerName),
    location:pdfStringContent(opts.location ?? ""), signingTime, widgetRect, appName:"Orlina", signatureLength:signatureLength(opts.p12), byteRangePlaceholder});
  const fields = doc.catalog.lookup(PDFName.of("AcroForm"), PDFDict).lookup(PDFName.of("Fields"), PDFArray);
  const widget = fields.lookup(fields.size()-1, PDFDict);
  widget.set(PDFName.of("T"), PDFString.of(`Signature${counter}`));
  const signatureRef = widget.get(PDFName.of("V"));
  if (!(signatureRef instanceof PDFRef)) throw new Error("Signaturwörterbuch fehlt.");
  if (opts.certify) certifySignature(doc, widget, opts.certify, opts, signingTime, byteRangePlaceholder);
  if (!opts.placement) return signatureRef;
  const box = placeVisibleBox(page, opts.placement, {width:60,height:28});
  const scratch = PDFPage.create(doc);
  scratch.setSize(box.width,box.height);
  await drawSignatureBox(doc,scratch,{page:0,xRatio:0,yRatio:0,wRatio:1,hRatio:1},opts);
  const contents = scratch.node.lookup(PDFName.of("Contents"),PDFArray);
  const bytes = Buffer.concat(contents.asArray().map(ref => {
    const stream = doc.context.lookup(ref);
    if (!(stream instanceof PDFContentStream)) throw new Error("Signaturdarstellung nicht lesbar.");
    return Buffer.from(stream.getUnencodedContents());
  }));
  const appearance = doc.context.flateStream(bytes,{Type:"XObject",Subtype:"Form",BBox:[0,0,box.width,box.height],
    Matrix:[...box.matrix.slice(0,4),box.matrix[4]-box.rect.x,box.matrix[5]-box.rect.y],Resources:scratch.node.Resources()});
  const ap = widget.lookup(PDFName.of("AP"),PDFDict);
  const previous = ap.get(PDFName.of("N"));
  if (previous instanceof PDFRef) doc.context.delete(previous);
  ap.set(PDFName.of("N"),doc.context.register(appearance));
  // Temporary drawing page/streams are not part of the document or its revision.
  for (const ref of contents.asArray()) if (ref instanceof PDFRef) doc.context.delete(ref);
  doc.context.delete(scratch.ref);
  return signatureRef;
}

/**
 * Zeichnet die sichtbare Signatur-Box und liefert das Widget-Rechteck. Die Box
 * wird auf der Seite so platziert, wie der Nutzer sie im Browser aufgezogen hat
 * (sichtbare CropBox, Seitenrotation berücksichtigt); gezeichnet wird in einem
 * lokalen, aufrechten Koordinatensystem der Box, damit Name/Datum/Bild auch auf
 * gedrehten Seiten lesbar erscheinen.
 */
export async function drawSignatureBox(
  doc: PDFDocument,
  page: PDFPage,
  pl: SignPlacement,
  opts: Pick<SignOptions, "signerName" | "dateLabel" | "reason" | "signatureImage">,
): Promise<[number, number, number, number]> {
  const { width: w, height: h, rect, matrix } = placeVisibleBox(page, pl, { width: 60, height: 28 });

  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const pad = 5;
  const fs = Math.max(7, Math.min(11, h / 4.2));
  const name = sanitizeWinAnsi(opts.signerName).slice(0, 60);
  const dateText = sanitizeWinAnsi(opts.dateLabel).slice(0, 40);
  const reasonText = opts.reason ? sanitizeWinAnsi(opts.reason).slice(0, 60) : "";

  // Optionales Unterschriftsbild einbetten (rein optisch).
  let img = null;
  if (opts.signatureImage) {
    try {
      img = await doc.embedPng(opts.signatureImage);
    } catch {
      try {
        img = await doc.embedJpg(opts.signatureImage);
      } catch {
        img = null;
      }
    }
  }

  page.pushOperators(pushGraphicsState(), concatTransformationMatrix(...matrix));
  page.drawRectangle({
    x: 0,
    y: 0,
    width: w,
    height: h,
    color: rgb(0.93, 0.96, 1),
    borderColor: rgb(0.16, 0.39, 0.78),
    borderWidth: 1,
  });

  if (img) {
    // Bild oben groß, darunter Name + Datum (+ Grund, falls gesetzt).
    const lineH = fs;
    const lines = reasonText ? 3 : 2; // Name, Datum (+ Grund)
    const captionH = pad + lines * lineH;
    const areaW = w - 2 * pad;
    const areaH = h - captionH;
    if (areaW > 4 && areaH > 4) {
      const s = Math.min(areaW / img.width, areaH / img.height);
      const iw = img.width * s;
      const ih = img.height * s;
      page.drawImage(img, {
        x: (w - iw) / 2,
        y: captionH + (areaH - ih) / 2,
        width: iw,
        height: ih,
      });
    }
    // Zeilen von unten nach oben stapeln: ggf. Grund, dann Datum, dann Name.
    let ty = pad * 0.6;
    if (reasonText) {
      page.drawText(reasonText, {
        x: pad,
        y: ty,
        size: Math.max(5, fs - 2),
        font,
        color: rgb(0.4, 0.4, 0.4),
      });
      ty += lineH;
    }
    page.drawText(dateText, {
      x: pad,
      y: ty,
      size: Math.max(5, fs - 2),
      font,
      color: rgb(0.35, 0.35, 0.35),
    });
    ty += lineH;
    page.drawText(name, {
      x: pad,
      y: ty,
      size: Math.max(6, fs - 1),
      font: bold,
      color: rgb(0.12, 0.28, 0.55),
    });
  } else {
    page.drawText("Digital signiert", {
      x: pad,
      y: h - pad - fs,
      size: fs,
      font: bold,
      color: rgb(0.12, 0.28, 0.55),
    });
    page.drawText(name, {
      x: pad,
      y: h - pad - fs * 2.25,
      size: fs,
      font,
      color: rgb(0.1, 0.1, 0.1),
    });
    page.drawText(dateText, {
      x: pad,
      y: h - pad - fs * 3.5,
      size: Math.max(6, fs - 1),
      font,
      color: rgb(0.35, 0.35, 0.35),
    });
    if (reasonText) {
      page.drawText(reasonText, {
        x: pad,
        y: pad,
        size: Math.max(6, fs - 1),
        font,
        color: rgb(0.4, 0.4, 0.4),
      });
    }
  }
  page.pushOperators(popGraphicsState());

  return [rect.x, rect.y, rect.x + rect.width, rect.y + rect.height];
}

async function drawAdditionalText(doc: PDFDocument, annotations: NonNullable<SignOptions["additionalText"]>) {
  for (const annotation of annotations) {
    const target = doc.getPages()[annotation.placement.page];
    if (!target) throw new Error("Ungültiges Datumsfeld.");
    const box = placeVisibleBox(target, annotation.placement, {width:1,height:1});
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const text = sanitizeWinAnsi(annotation.text);
    let size = Math.min(11,box.height*.65);
    while(size>4 && font.widthOfTextAtSize(text,size)>box.width-2)size-=.25;
    target.pushOperators(pushGraphicsState(),concatTransformationMatrix(...box.matrix));
    target.drawText(text,{x:1,y:Math.max(1,(box.height-size)/2),size,font});
    target.pushOperators(popGraphicsState());
  }
}

/**
 * Fill an existing signature-specific field without changing signed page contents.
 * With several names the first one present in the form is used (current name
 * before older names), together with its numbered copies `<name>_1`, `<name>_2`, ….
 */
export function appendPdfSignatureDetails(pdf: Buffer, fieldNames: string | readonly string[], value: string): Promise<Buffer> {
  const names = typeof fieldNames === "string" ? [fieldNames] : fieldNames;
  return appendPdfRevision(pdf, async doc => {
    const fieldName = names.find(name => {
      try { doc.getForm().getTextField(name); return true; } catch { return false; }
    });
    if (!fieldName) throw new Error("Dieses ältere Formular muss zur Überarbeitung zurückgegeben und neu erstellt werden, damit beide Unterschriften gültig bleiben.");
    const fields = doc.getForm().getFields().filter(candidate => candidate.getName() === fieldName || candidate.getName().startsWith(`${fieldName}_`));
    const font = await doc.embedFont(StandardFonts.Helvetica);
    for (const candidate of fields) {
      const field = doc.getForm().getTextField(candidate.getName());
      const text = sanitizeWinAnsi(value);
      field.setText(text);
      // Einzeiliges Feld: Ohne Verkleinern schnitte ein langer Ort das Datum dahinter ab.
      const width = field.acroField.getWidgets()[0]?.getRectangle().width ?? 0;
      let size = 9.5;
      while (size > 4 && font.widthOfTextAtSize(text, size) > width - 4) size -= 0.25;
      if (width > 4 && size < 9.5) field.setFontSize(size);
      field.updateAppearances(font);
    }
  });
}

/** Append explicitly requested page text; this is a content change, not a pure signature. */
export function appendPdfTextIncremental(pdf: Buffer, annotations: NonNullable<SignOptions["additionalText"]>): Promise<Buffer> {
  return appendPdfRevision(pdf, doc => drawAdditionalText(doc, annotations));
}

/** Append a signature revision without rewriting bytes covered by an earlier signature. */
export async function signPdfIncremental(pdf: Buffer, opts: SignOptions): Promise<Buffer> {
  const byteRangePlaceholder = makeByteRangePlaceholder();
  let sigRef: PDFRef | null = null;
  const prepared = await appendPdfRevision(pdf, async doc => {
    prepareAcroFormForSigning(doc);
    await drawAdditionalText(doc, opts.additionalText ?? []);
    const page = doc.getPages()[opts.placement?.page ?? 0];
    if (!page) throw new Error("Ungültige Signaturseite.");
    const box = opts.placement ? placeVisibleBox(page,opts.placement,{width:60,height:28}).rect : {x:0,y:0,width:0,height:0};
    sigRef = await addSignaturePlaceholder(doc,page,opts,[box.x,box.y,box.x+box.width,box.y+box.height],byteRangePlaceholder);
  });
  if (!sigRef) throw new Error("Signatur-Platzhalter konnte nicht erstellt werden.");
  return embedCmsSignature(prepared, sigRef, byteRangePlaceholder, new P12Signer(opts.p12,{passphrase:opts.passphrase}), signatureLength(opts.p12));
}
