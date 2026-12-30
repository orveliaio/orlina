// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

import {
  degrees,
  PDFArray,
  PDFBool,
  PDFDict,
  PDFDocument,
  PDFCheckBox,
  PDFDropdown,
  PDFField,
  PDFForm,
  PDFHexString,
  PDFName,
  PDFOptionList,
  PDFPage,
  PDFRadioGroup,
  PDFRef,
  PDFSignature,
  PDFString,
  PDFTextField,
  StandardFonts,
} from "pdf-lib";
import { assertPdfWithinLimits } from "@/lib/pdf-guard";
import { appendPdfRevision, documentHasSignatures, EncryptedPdfError } from "@/lib/pdf-incremental";
import { locatePdfWidgets, syncLegacyWidgetAppearances } from "@/lib/pdf-widget-compat";

// Markierung an „unseren" Freitextfeldern im Feldwörterbuch, damit sie sich von
// echten Formularfeldern unterscheiden lassen (nur diese sind frei verschieb-/
// skalierbar). Ältere Dokumente tragen einen früheren Schlüssel; beide werden
// erkannt, und ein bearbeitetes Feld erhält den aktuellen.
export const APP_TEXT_KEY = "OrlinaFreeText";
export const LEGACY_APP_TEXT_KEY = "GremioFreeText";

// Some old producers omit the Radio flag on a single-value button group.
// Distinct widget On states distinguish it from repeated views of one checkbox.
function isLegacyRadioGroup(field: PDFField): boolean {
  if (!(field instanceof PDFCheckBox)) return false;
  try { return radioOnOptions(field, 2).length > 1; } catch { return false; }
}

/** Trägt ein Feld unsere Freitext-Markierung? Nur solche dürfen verschoben/überschrieben werden. */
function isAppText(field: PDFField): boolean {
  try {
    const dict = field.acroField.dict;
    return dict.has(PDFName.of(APP_TEXT_KEY)) || dict.has(PDFName.of(LEGACY_APP_TEXT_KEY));
  } catch {
    return false;
  }
}

function markAppText(field: PDFTextField): void {
  field.acroField.dict.delete(PDFName.of(LEGACY_APP_TEXT_KEY));
  field.acroField.dict.set(PDFName.of(APP_TEXT_KEY), PDFBool.True);
}

function isMultilineField(field: PDFTextField): boolean {
  try {
    return field.isMultiline();
  } catch {
    return false;
  }
}

/**
 * Entfernt ein eigenes Freitextfeld samt Seiten-Widgets. pdf-lib 1.17
 * `form.removeField` sucht die Widget-Referenz über das Appearance-Objekt und
 * lässt das Widget dadurch als verwaiste Annotation auf der Seite stehen.
 */
function removeFreeTextField(doc: PDFDocument, field: PDFTextField): void {
  const widgetDicts = new Set<unknown>(field.acroField.getWidgets().map((w) => w.dict));
  widgetDicts.add(field.acroField.dict);
  for (const page of doc.getPages()) {
    const annots = page.node.Annots();
    if (!annots) continue;
    for (let i = annots.size() - 1; i >= 0; i--) {
      if (widgetDicts.has(annots.lookup(i))) annots.remove(i);
    }
  }
  doc.getForm().acroForm.removeField(field.acroField);
  const kids = field.acroField.normalizedEntries().Kids;
  for (let i = 0; i < kids.size(); i++) {
    const kid = kids.get(i);
    if (kid instanceof PDFRef) doc.context.delete(kid);
  }
  doc.context.delete(field.ref);
}

// ── Seitengeometrie: CropBox-Ursprung + Seitenrotation berücksichtigen ────────
// Der Browser (pdf.js) rendert Seiten bereits ROTIERT, mit Ursprung oben-links
// der sichtbaren Fläche; Ratios vom Client beziehen sich also auf die SICHTBARE
// Seite. Sichtbar ist dabei die CropBox (pdf.js schneidet darauf zu), nicht die
// MediaBox — bei zugeschnittenen/gescannten PDFs unterscheiden sich beide, und
// Text bzw. Signatur landeten sonst versetzt. PDF-Nutzerkoordinaten haben ihren
// Ursprung unten-links der unrotierten Seite (ggf. mit Offset). Diese Helfer
// rechnen exakt zwischen beiden Welten um — bei rot=0 und Ursprung (0,0) sind
// sie die Identität.
type PageGeom = {
  ox: number;
  oy: number;
  mw: number;
  mh: number;
  rot: 0 | 90 | 180 | 270;
  vw: number; // sichtbare Breite (rotiert)
  vh: number; // sichtbare Höhe (rotiert)
};

function pageGeom(page: PDFPage): PageGeom {
  const mb = page.getCropBox();
  const raw = page.getRotation().angle || 0;
  const rot = (((((Math.round(raw / 90) * 90) % 360) + 360) % 360) || 0) as
    | 0
    | 90
    | 180
    | 270;
  const swap = rot === 90 || rot === 270;
  return {
    ox: mb.x,
    oy: mb.y,
    mw: mb.width,
    mh: mb.height,
    rot,
    vw: swap ? mb.height : mb.width,
    vh: swap ? mb.width : mb.height,
  };
}

/** Unrotiert-normiert (u: links→rechts, v: unten→oben) → sichtbar-normiert (links/oben). */
function toView(u: number, v: number, rot: number): { rx: number; ry: number } {
  switch (rot) {
    case 90:
      return { rx: v, ry: u };
    case 180:
      return { rx: 1 - u, ry: v };
    case 270:
      return { rx: 1 - v, ry: 1 - u };
    default:
      return { rx: u, ry: 1 - v };
  }
}

/** Sichtbar-normiert (links/oben) → unrotiert-normiert (u/v). */
function fromView(rx: number, ry: number, rot: number): { u: number; v: number } {
  switch (rot) {
    case 90:
      return { u: ry, v: rx };
    case 180:
      return { u: 1 - rx, v: ry };
    case 270:
      return { u: 1 - ry, v: 1 - rx };
    default:
      return { u: rx, v: 1 - ry };
  }
}

/** PDF-Widget-Rechteck (Nutzerkoordinaten, absolut) → sichtbare Ratios (links/oben). */
function rectPdfToView(
  g: PageGeom,
  r: { x: number; y: number; width: number; height: number },
): FieldRect {
  const a = toView((r.x - g.ox) / g.mw, (r.y - g.oy) / g.mh, g.rot);
  const b = toView(
    (r.x + r.width - g.ox) / g.mw,
    (r.y + r.height - g.oy) / g.mh,
    g.rot,
  );
  return {
    xRatio: Math.min(a.rx, b.rx),
    yRatio: Math.min(a.ry, b.ry),
    wRatio: Math.abs(a.rx - b.rx),
    hRatio: Math.abs(a.ry - b.ry),
  };
}

/** Sichtbarer Punkt (in Punkten, oben-links) → PDF-Nutzerkoordinaten (absolut). */
function pointViewToPdf(
  g: PageGeom,
  vpx: number,
  vpy: number,
): { x: number; y: number } {
  const { u, v } = fromView(vpx / g.vw, vpy / g.vh, g.rot);
  return { x: g.ox + u * g.mw, y: g.oy + v * g.mh };
}

/**
 * Platziert ein aufrechtes Rechteck der SICHTBAREN Seite (Ratios von oben-links,
 * Mindestmaße in pt) im PDF. Liefert das Annotations-Rechteck in
 * Nutzerkoordinaten und eine Transformationsmatrix, in der (0,0)–(width,height)
 * die Box unten-links → oben-rechts beschreibt, wie man sie sieht — auf
 * gedrehten Seiten erscheint darin Gezeichnetes damit aufrecht.
 */
export function placeVisibleBox(
  page: PDFPage,
  box: { xRatio: number; yRatio: number; wRatio: number; hRatio: number },
  min: { width: number; height: number },
): {
  width: number;
  height: number;
  rect: { x: number; y: number; width: number; height: number };
  matrix: [number, number, number, number, number, number];
} {
  const g = pageGeom(page);
  const width = Math.min(g.vw, Math.max(min.width, box.wRatio * g.vw));
  const height = Math.min(g.vh, Math.max(min.height, box.hRatio * g.vh));
  // Ganze Box auf der sichtbaren Seite halten.
  const left = Math.max(0, Math.min(g.vw - width, box.xRatio * g.vw));
  const top = Math.max(0, Math.min(g.vh - height, box.yRatio * g.vh));
  const o = pointViewToPdf(g, left, top + height);
  const ex = pointViewToPdf(g, left + 1, top + height);
  const ey = pointViewToPdf(g, left, top + height - 1);
  const far = pointViewToPdf(g, left + width, top);
  return {
    width,
    height,
    rect: {
      x: Math.min(o.x, far.x),
      y: Math.min(o.y, far.y),
      width: Math.abs(far.x - o.x),
      height: Math.abs(far.y - o.y),
    },
    matrix: [ex.x - o.x, ex.y - o.y, ey.x - o.x, ey.y - o.y, o.x, o.y],
  };
}

// Freitext: Position als Anteil der Seitenmaße von OBEN-LINKS (wie der
// Canvas-Overlay im Browser), Schriftgröße als Anteil der Seitenhöhe.
// name gesetzt = bestehendes Freitextfeld aktualisieren; sonst neu anlegen.
export type TextEdit = {
  name?: string;
  page: number;
  xRatio: number;
  yRatio: number;
  text: string;
  sizeRatio?: number;
};

/**
 * Box-Maße eines Freitextfelds aus Inhalt + Schriftgröße ableiten. Die Breite
 * wird mit der echten Schrift gemessen (eine Zeichenzahl-Schätzung war für
 * breite Zeichen wie „W" oder „M" zu knapp → abgeschnittener Text).
 */
function deriveBox(
  value: string,
  size: number,
  pageWidth: number,
  measure: (line: string) => number,
) {
  const lines = value.split("\n");
  const textW = Math.max(0, ...lines.map(measure));
  const boxW = Math.min(pageWidth - 4, Math.max(40, textW + 10));
  const boxH = Math.max(size * 1.5, lines.length * size * 1.32 + 6);
  return { boxW, boxH };
}

export type FieldEdit = { name: string; value: string | boolean };
export type PdfEdits = { texts?: TextEdit[]; fields?: FieldEdit[] };

// Helvetica (Standard-14-Schrift, WinAnsi) kann druckbares ASCII, Latin-1 und
// genau diese Zeichen aus dem Bereich 0x80–0x9F darstellen.
const WIN_ANSI_EXTRA = new Set("€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ");

function isWinAnsi(ch: string): boolean {
  const c = ch.codePointAt(0) ?? 0;
  return (c >= 0x20 && c <= 0x7e) || (c >= 0xa0 && c <= 0xff) || WIN_ANSI_EXTRA.has(ch);
}

// Ersatz für häufige Zeichen ohne WinAnsi-Glyphe, die sich nicht per
// Unicode-Zerlegung auf einen Grundbuchstaben zurückführen lassen.
const WIN_ANSI_FALLBACK: Record<string, string> = {
  "\u2010": "-", "\u2011": "-", "\u2012": "-", "\u2015": "-", "\u2212": "-",
  "\u201b": "'", "\u2032": "'", "\u201f": '"', "\u2033": '"',
  "\u2190": "<-", "\u2192": "->", "\u2264": "<=", "\u2265": ">=", "\u2248": "~",
  "ł": "l", "Ł": "L", "đ": "d", "Đ": "D", "ħ": "h", "Ħ": "H", "ı": "i",
  "ŀ": "l", "Ŀ": "L", "ẞ": "SS",
};

function winAnsiChar(ch: string, multiline: boolean): string {
  if (ch === "\n") return multiline ? "\n" : " ";
  if (isWinAnsi(ch) && ch !== "\u00ad") return ch;
  const c = ch.codePointAt(0) ?? 0;
  // Steuerzeichen, Nullbreiten-/Richtungszeichen und weiche Trennstriche sind
  // unsichtbar gemeint und würden sonst als „?" bzw. „-" mitten im Wort landen.
  if (c < 0x20 || (c >= 0x7f && c <= 0x9f) || /[\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u2064\ufeff]/.test(ch)) return "";
  if (/[\u2000-\u200a\u202f\u205f\u3000]/.test(ch)) return " ";
  if (WIN_ANSI_FALLBACK[ch]) return WIN_ANSI_FALLBACK[ch];
  if (/\p{M}/u.test(ch)) return ""; // verwaiste Akzentzeichen
  // č → c, ő → o, ﬁ → fi, ℃ → °C …
  const base = ch.normalize("NFKD").replace(/\p{M}/gu, "");
  if (base && [...base].every(isWinAnsi)) return base;
  return "?";
}

/**
 * Text für Helvetica/WinAnsi aufbereiten (pdf-lib wirft sonst beim Speichern).
 * Zerlegte Umlaute aus Copy & Paste (u + ¨) werden zusammengesetzt, Zeilenenden
 * vereinheitlicht und bei `multiline` als „\n" erhalten, sonst durch ein
 * Leerzeichen ersetzt. Nur wirklich nicht darstellbare Zeichen werden zu „?".
 */
export function sanitizeWinAnsi(
  s: string,
  opts: { multiline?: boolean } = {},
): string {
  const text = (s ?? "")
    .normalize("NFC")
    .replace(/\r\n?|[\u0085\u2028\u2029\v\f]/g, "\n")
    .replace(/\t/g, " ");
  let out = "";
  for (const ch of text) out += winAnsiChar(ch, !!opts.multiline);
  return out;
}

/**
 * Wendet Freitext + Formularfeld-Werte auf ein PDF an (serverseitig, pdf-lib).
 *
 * Freitext wird als ausfüllbares AcroForm-Textfeld angelegt (nicht fest ins PDF
 * gezeichnet), damit er nach dem Speichern WEITER editierbar bleibt. Bestehende
 * Felder (auch zuvor angelegte Texte) werden per Wert aktualisiert.
 */
export async function applyPdfEdits(
  pdf: Buffer,
  edits: PdfEdits,
): Promise<{ pdf: Buffer; failed: string[] }> {
  const doc = await PDFDocument.load(pdf, { ignoreEncryption: true, updateMetadata: false });
  if (doc.isEncrypted) throw new EncryptedPdfError();
  if (documentHasSignatures(doc)) {
    let failed: string[] = [];
    const result = await appendPdfRevision(pdf, async current => { failed = await applyPdfEditsToDocument(current, edits); });
    return {pdf: result, failed};
  }
  const failed = await applyPdfEditsToDocument(doc, edits);
  return {pdf: Buffer.from(await doc.save({ updateFieldAppearances: false })), failed};
}

async function applyPdfEditsToDocument(doc: PDFDocument, edits: PdfEdits): Promise<string[]> {
  const form = doc.getForm();
  const allFields = form.getFields();
  // pdf-lib returns fresh PDFField wrappers; their underlying dictionaries are stable.
  const widgetLocations = new Map([...locatePdfWidgets(doc, allFields)].map(([field, widgets]) => [field.acroField.dict, widgets]));
  // Felder einmalig sicher indizieren (O(F + E), ohne überlange Parent-/T-Ketten zu expandieren).
  const decodeCache = new WeakMap<object, string>();
  const fieldsByName = new Map<string, PDFField>();
  for (const candidate of allFields) {
    const name = safeFieldName(candidate, decodeCache);
    if (name && !fieldsByName.has(name)) fieldsByName.set(name, candidate);
  }
  const changedFields = new Set<PDFField>();
  // Felder, die NICHT gesetzt werden konnten — der Aufrufer meldet sie statt sie
  // still zu verschlucken (sonst „gespeichert" trotz Datenverlust).
  const failed: string[] = [];

  if (edits.fields?.length) {
    for (const fe of edits.fields) {
      let field = fieldsByName.get(fe.name);
      if (!field) {
        console.warn("[pdf-edit] Feld nicht gefunden:", fe.name);
        failed.push(fe.name);
        continue;
      }
      if (field.isReadOnly()) {
        // Schreibgeschützte Felder serverseitig NICHT überschreiben (die UI blendet
        // sie ohnehin aus) — sonst täte das RPC mehr als die Oberfläche zulässt.
        console.warn("[pdf-edit] Schreibgeschütztes Feld übersprungen:", fe.name);
        continue;
      }
      try {
        if (isLegacyRadioGroup(field)) {
          // Only explicit editing repairs the missing flag; opening is read-only.
          const origDict = field.acroField.dict;
          field.acroField.setFlags(field.acroField.getFlags() | (1 << 15));
          // Wrapper per Dict-Identität neu laden, ohne form.getField() über alle Fremdfelder laufen zu lassen.
          field = form.getFields().find((candidate) => candidate.acroField.dict === origDict) ?? field;
          fieldsByName.set(fe.name, field);
        }
        if (field instanceof PDFTextField) {
          const multiline = isMultilineField(field);
          // Überlanges/kaputtes /DA vor pdf-lib-Aufrufen normalisieren (pdf-lib's interner tfRegex ist ReDoS-anfällig).
          const rawDa = inheritedPdfKey(field.acroField.dict, "DA");
          if ((rawDa instanceof PDFString || rawDa instanceof PDFHexString) && rawDa.asString().length > MAX_DA_RAW_BYTES) {
            field.acroField.setDefaultAppearance("/Helv 11 Tf 0 g");
          }
          // Mehrzeilen-Felder mit Auto-/absurd großer Schrift auf eine
          // vernünftige feste Größe setzen — sonst bäckt pdf-lib beim Speichern
          // eine riesige Größe ein (Fließtext-Felder sind dann unbrauchbar groß).
          try {
            if (multiline) {
              const cur = safeDefaultAppearanceFontSize(field);
              if (cur === 0 || cur > 14) field.setFontSize(11);
            }
          } catch {
            /* ignore */
          }
          // WinAnsi-sicher, sonst scheitert die Appearance-Erzeugung beim Speichern.
          // Zeilenumbrüche bleiben nur in mehrzeiligen Feldern erhalten.
          field.setText(
            sanitizeWinAnsi(typeof fe.value === "string" ? fe.value : "", { multiline }),
          );
        } else if (field instanceof PDFCheckBox) {
          if (fe.value) field.check();
          else field.uncheck();
        } else if (
          field instanceof PDFDropdown ||
          field instanceof PDFOptionList
        ) {
          if (typeof fe.value === "string" && fe.value) {
            selectChoice(field, fe.value);
          } else {
            field.clear();
          }
        } else if (field instanceof PDFRadioGroup) {
          if (typeof fe.value === "string" && fe.value) {
            selectRadio(field, fe.value);
          } else {
            field.clear();
          }
        }
        changedFields.add(field);
      } catch {
        // PDF library errors can repeat the submitted value, including private
        // application data. Keep both the value and raw error out of logs.
        console.warn("[pdf-edit] Formularfeld konnte nicht gesetzt werden.");
        failed.push(fe.name);
      }
    }
  }

  if (edits.texts?.length) {
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const pages = doc.getPages();
    // Bereits sicher aufgebaute Feld-Map nutzen (kein ungeprüftes f.getName() auf Fremdfeldern).
    const byName = new Map(fieldsByName);
    const used = new Set(byName.keys());
    let counter = 1;
    const nextName = () => {
      let n: string;
      do {
        n = `Text ${counter++}`;
      } while (used.has(n));
      used.add(n);
      return n;
    };

    for (const t of edits.texts) {
      const page = pages[t.page];
      if (!page) continue;
      const g = pageGeom(page);
      const size = Math.max(6, Math.min(64, (t.sizeRatio ?? 0.02) * g.vh));
      // Freitext darf mehrzeilig sein; leere Randzeilen tragen keinen Inhalt.
      const value = sanitizeWinAnsi(t.text ?? "", { multiline: true }).replace(/^\n+|\n+$/g, "");
      const multiline = value.includes("\n");
      // Box-Maße in SICHTBAREN Punkten ableiten, dann ins (ggf. rotierte/
      // versetzte) PDF-Koordinatensystem abbilden.
      const { boxW, boxH } = deriveBox(value, size, g.vw, (line) => font.widthOfTextAtSize(line, size));
      // Ganze Box auf der Seite halten (sonst wird Text am Rand abgeschnitten).
      const vx = Math.max(0, Math.min(Math.max(0, g.vw - boxW), t.xRatio * g.vw));
      const vy = Math.max(0, Math.min(Math.max(0, g.vh - boxH), t.yRatio * g.vh));
      const c1 = pointViewToPdf(g, vx, vy);
      const c2 = pointViewToPdf(g, vx + boxW, vy + boxH);
      const rect = {
        x: Math.min(c1.x, c2.x),
        y: Math.min(c1.y, c2.y),
        width: Math.abs(c1.x - c2.x),
        height: Math.abs(c1.y - c2.y),
      };

      const existing = t.name ? byName.get(t.name) : undefined;
      if (existing) {
        // Nur EIGENE Freitextfelder (mit Marker) dürfen verschoben/überschrieben
        // werden — ein manipuliertes `name` darf kein echtes Formularfeld kapern.
        if (!(existing instanceof PDFTextField) || !isAppText(existing)) {
          console.warn(
            "[pdf-edit] Freitext-Update auf fremdes Feld ignoriert:",
            t.name,
          );
          continue;
        }
        if (!value.trim()) {
          // Geleerter oder im Editor entfernter Freitext: Feld ganz entfernen
          // statt eines leeren, unsichtbaren Feldes im PDF.
          removeFreeTextField(doc, existing);
          if (t.name) byName.delete(t.name);
          continue;
        }
        if (multiline) existing.enableMultiline();
        const widget = existing.acroField.getWidgets()[0];
        if (widget) widget.setRectangle(rect);
        existing.setFontSize(size);
        existing.setText(value);
        markAppText(existing);
        existing.updateAppearances(font);
      } else {
        if (!value.trim()) continue; // keine leeren Felder neu anlegen
        const tf = form.createTextField(nextName());
        if (multiline) tf.enableMultiline();
        // addToPage zuerst — danach existiert die /DA-Angabe (für setFontSize nötig).
        // Auf rotierten Seiten das Widget mitdrehen (bei rot=0 ein No-op), damit
        // der Text aufrecht erscheint.
        tf.addToPage(page, {
          x: rect.x,
          y: rect.y,
          width: rect.width,
          height: rect.height,
          font,
          borderWidth: 0,
          rotate: degrees(g.rot),
        });
        // `rect` ist schon das fertige Rechteck der gedrehten Seite; addToPage verschiebt und
        // vertauscht es für die Drehung ein zweites Mal.
        tf.acroField.getWidgets()[0].setRectangle(rect);
        tf.setFontSize(size);
        tf.setText(value);
        markAppText(tf);
        tf.updateAppearances(font);
      }
    }
  }

  if ([...changedFields].some(field => widgetLocations.get(field.acroField.dict)?.some(w => w.widget.dict !== w.source.dict))) {
    refreshFieldAppearances(form, changedFields);
    for (const field of changedFields) syncLegacyWidgetAppearances(field, widgetLocations.get(field.acroField.dict) ?? []);
  }
  refreshFieldAppearances(form, changedFields);
  return failed;
}

const MAX_UNTOUCHED_APPEARANCE_RAW_BYTES = 512_000;

/**
 * Wie `form.updateFieldAppearances()`, aber je Feld abgesichert: Der Wert eines
 * unberührten Feldes, den Helvetica nicht darstellen kann (z. B. „Łódź"), darf nicht
 * jede andere Bearbeitung oder Unterschrift dieses PDFs verhindern. Anschließend mit
 * `updateFieldAppearances: false` speichern, sonst wiederholt pdf-lib den Lauf.
 * Unberührte Felder mit überlangen Rohwerten werden gedeckelt, damit geteilte
 * Riesen-/V-Referenzen beim Speichern/Signieren keinen OOM erzeugen.
 */
export function refreshFieldAppearances(form: PDFForm, priorityFields?: ReadonlySet<PDFField>): void {
  const font = form.getDefaultFont();
  const priorityDicts = priorityFields ? new Set([...priorityFields].map((f) => f.acroField.dict)) : null;
  let untouchedBudget = MAX_UNTOUCHED_APPEARANCE_RAW_BYTES;
  for (const field of form.getFields()) {
    try {
      const isPriority = priorityDicts?.has(field.acroField.dict) ?? false;
      const rawDa = inheritedPdfKey(field.acroField.dict, "DA");
      const oversizedDa = (rawDa instanceof PDFString || rawDa instanceof PDFHexString) && rawDa.asString().length > MAX_DA_RAW_BYTES;
      if (!isPriority) {
        if (oversizedDa) continue;
        const rawV = inheritedPdfKey(field.acroField.dict, "V");
        if (hasOversizedPdfString(rawV)) continue;
        const estBytes = rawV instanceof PDFString || rawV instanceof PDFHexString ? rawV.asString().length : 64;
        if (untouchedBudget <= 0 || estBytes > untouchedBudget) continue;
        if (field.needsAppearancesUpdate()) {
          untouchedBudget -= Math.max(64, estBytes);
          field.defaultUpdateAppearances(font);
        }
        continue;
      }
      if (oversizedDa) field.acroField.setDefaultAppearance("/Helv 11 Tf 0 g");
      if (field.needsAppearancesUpdate()) field.defaultUpdateAppearances(font);
    } catch {
      // Feldwerte können vertraulich sein: weder Wert noch Fehlertext protokollieren.
      console.warn("[pdf-edit] Darstellung eines Formularfelds konnte nicht erneuert werden.");
    }
  }
}

export type FieldType =
  | "text"
  | "checkbox"
  | "dropdown"
  | "optionlist"
  | "radio"
  | "other";

export type FieldRect = {
  xRatio: number;
  yRatio: number;
  wRatio: number;
  hRatio: number;
};

export type FieldMeta = {
  name: string;
  type: FieldType;
  value: string | boolean | null;
  options?: string[];
  readOnly: boolean;
  // Für positionierte, in-place editierbare Darstellung (v. a. Textfelder):
  page?: number;
  rect?: FieldRect;
  sizeRatio?: number;
  // true = von uns angelegter Freitext (frei verschieb-/skalierbar).
  appText?: boolean;
  // Textfelder: mehrzeilig (Zeilenumbrüche erlaubt) und ggf. Zeichenlimit.
  multiline?: boolean;
  maxLength?: number;
  // Radio-Buttons: pro Option ein Widget (eigene Seite/Position + Export-Wert).
  optionWidgets?: { value: string; page: number; rect: FieldRect }[];
  // Alle Widgets eines Feldes (Text/Checkbox können MEHRERE haben, z. B. zwei
  // synchronisierte „Antragsnummer"-Felder). Alle teilen denselben Wert.
  widgets?: { page: number; rect: FieldRect }[];
};

const MAX_READ_FIELDS = 2_000;
const MAX_FIELD_NAME_RAW_BYTES = 4_096;
const MAX_DA_RAW_BYTES = 512;
const MAX_NAME_RAW_BYTES = 1_024;
const MAX_FIELD_RAW_STRING_BYTES = 65_536;
const MAX_FIELD_OPTIONS = 500;
const MAX_CHOICE_TOTAL_CHARS = 256_000;
const MAX_TOTAL_FIELD_CHARS = 2_000_000;

function inheritedPdfKey(dict: PDFDict, key: string): unknown {
  const seen = new Set<PDFDict>();
  let current: PDFDict | undefined = dict;
  while (current && !seen.has(current) && seen.size < 64) {
    seen.add(current);
    const value = current.lookup(PDFName.of(key));
    if (value) return value;
    current = current.lookupMaybe(PDFName.of("Parent"), PDFDict);
  }
  return undefined;
}

function safePdfNameText(name: PDFName): string | null {
  if (name.asString().length > MAX_NAME_RAW_BYTES) return null;
  try {
    return name.decodeText();
  } catch {
    return null;
  }
}

function safeDecodeSmallString(value: PDFString | PDFHexString, maxRawBytes: number, cache?: WeakMap<object, string>): string | null {
  if (value.asString().length > maxRawBytes) return null;
  const cached = cache?.get(value);
  if (cached !== undefined) return cached;
  try {
    const text = value.decodeText();
    cache?.set(value, text);
    return text;
  } catch {
    return null;
  }
}

/**
 * Parst die Schriftgröße aus `/DA` (z. B. `/Helv 11 Tf`) in linearer Zeit ohne ReDoS
 * und ohne überlange indirekte `/DA`-Strings in den Speicher zu dekodieren.
 */
function safeDefaultAppearanceFontSize(field: PDFField): number {
  const rawDa = inheritedPdfKey(field.acroField.dict, "DA");
  if (!(rawDa instanceof PDFString || rawDa instanceof PDFHexString)) return 0;
  const da = safeDecodeSmallString(rawDa, MAX_DA_RAW_BYTES);
  if (!da) return 0;
  const tokens = da.trim().split(/\s+/);
  for (let i = 1; i < tokens.length; i++) {
    if (tokens[i] === "Tf" && /^\d{1,6}(?:\.\d{1,6})?$/.test(tokens[i - 1])) {
      const n = Number.parseFloat(tokens[i - 1]);
      return Number.isFinite(n) ? n : 0;
    }
  }
  return 0;
}

function hasOversizedPdfString(value: unknown, depth = 0): boolean {
  if (value instanceof PDFString || value instanceof PDFHexString) {
    return value.asString().length > MAX_FIELD_RAW_STRING_BYTES;
  }
  if (value instanceof PDFArray && depth < 2) {
    if (value.size() > MAX_FIELD_OPTIONS) return true;
    for (let i = 0; i < value.size(); i++) {
      if (hasOversizedPdfString(value.lookup(i), depth + 1)) return true;
    }
  }
  return false;
}

/**
 * Liest den vollständigen Feldnamen entlang der `/Parent`-Kette mit kumulativem
 * Rohbytes-Limit, bevor `.decodeText()` aufgerufen wird (verhindert Stack-Overflow und
 * Multi-GB-Amplifikation über geteilte Parent-`/T`-Objekte).
 */
export function safeFieldName(field: PDFField, cache?: WeakMap<object, string>): string | null {
  try {
    const chain: (PDFString | PDFHexString)[] = [];
    const seen = new Set<PDFDict>();
    let current: PDFDict | undefined = field.acroField.dict;
    let totalRawBytes = 0;
    while (current && !seen.has(current) && seen.size < 64) {
      seen.add(current);
      const t = current.lookup(PDFName.of("T"));
      if (t instanceof PDFString || t instanceof PDFHexString) {
        totalRawBytes += t.asString().length;
        if (totalRawBytes > MAX_FIELD_NAME_RAW_BYTES) return null;
        chain.push(t);
      }
      current = current.lookupMaybe(PDFName.of("Parent"), PDFDict);
    }
    if (!chain.length) return "";
    const parts: string[] = [];
    for (let i = chain.length - 1; i >= 0; i--) {
      const seg = safeDecodeSmallString(chain[i], MAX_FIELD_NAME_RAW_BYTES, cache);
      if (seg === null) return null;
      parts.push(seg);
    }
    return parts.join(".");
  } catch {
    return null;
  }
}

function safeTextValue(field: PDFTextField): { value: string; oversized: boolean } {
  try {
    const rawV = inheritedPdfKey(field.acroField.dict, "V");
    if (hasOversizedPdfString(rawV)) return { value: "", oversized: true };
    return { value: field.getText() ?? "", oversized: false };
  } catch {
    return { value: "", oversized: false };
  }
}

function readChoiceEntries(field: PDFDropdown | PDFOptionList, budget: number, cache: WeakMap<object, string>): { exportValue: string; display: string }[] {
  const rawOpt = inheritedPdfKey(field.acroField.dict, "Opt");
  const out: { exportValue: string; display: string }[] = [];
  let used = 0;
  const maxChars = Math.max(0, Math.min(MAX_CHOICE_TOTAL_CHARS, budget));
  if (rawOpt instanceof PDFString || rawOpt instanceof PDFHexString) {
    const text = safeDecodeSmallString(rawOpt, Math.min(MAX_FIELD_RAW_STRING_BYTES, maxChars), cache);
    if (text !== null && text.length <= maxChars) out.push({ exportValue: text, display: text });
    return out;
  }
  if (rawOpt instanceof PDFArray) {
    const limit = Math.min(rawOpt.size(), MAX_FIELD_OPTIONS);
    for (let i = 0; i < limit; i++) {
      const entry = rawOpt.lookup(i);
      let rawExport: unknown = entry;
      let rawDisplay: unknown = entry;
      if (entry instanceof PDFArray) {
        rawExport = entry.lookup(0);
        rawDisplay = entry.size() >= 2 ? entry.lookup(1) : rawExport;
      }
      if (!(rawDisplay instanceof PDFString || rawDisplay instanceof PDFHexString)) continue;
      const display = safeDecodeSmallString(rawDisplay, MAX_FIELD_RAW_STRING_BYTES, cache);
      if (display === null) continue;
      if (used + display.length > maxChars) break;
      const exportValue = rawExport instanceof PDFString || rawExport instanceof PDFHexString
        ? (safeDecodeSmallString(rawExport, MAX_FIELD_RAW_STRING_BYTES, cache) ?? display)
        : display;
      used += display.length;
      out.push({ exportValue, display });
    }
    return out;
  }
  return out;
}

function safeChoiceRead(field: PDFDropdown | PDFOptionList, remainingBudget: number, cache: WeakMap<object, string>): { value: string; options: string[] } {
  try {
    const entries = readChoiceEntries(field, remainingBudget, cache);
    const options = entries.map((e) => e.display);
    const rawV = inheritedPdfKey(field.acroField.dict, "V");
    let rawSel: string | null = null;
    if (rawV instanceof PDFString || rawV instanceof PDFHexString) {
      rawSel = safeDecodeSmallString(rawV, MAX_FIELD_RAW_STRING_BYTES, cache);
    } else if (rawV instanceof PDFArray && rawV.size() > 0) {
      const first = rawV.lookup(0);
      if (first instanceof PDFString || first instanceof PDFHexString) {
        rawSel = safeDecodeSmallString(first, MAX_FIELD_RAW_STRING_BYTES, cache);
      }
    }
    if (!rawSel) return { value: "", options };
    const matched = entries.find((e) => e.exportValue === rawSel);
    return { value: matched ? matched.display : rawSel, options };
  } catch {
    return { value: "", options: [] };
  }
}

/** Liest die ausfüllbaren AcroForm-Felder eines PDFs (für den Editor). */
export async function readPdfFields(pdf: Buffer): Promise<FieldMeta[]> {
  let doc: PDFDocument;
  try {
    await assertPdfWithinLimits(pdf);
    doc = await PDFDocument.load(pdf, { ignoreEncryption: true });
  } catch {
    return [];
  }
  // Namen und Werte wären ohne Entschlüsselung unlesbar; bearbeiten lässt sich die Datei ohnehin nicht.
  if (doc.isEncrypted) return [];
  const pages = doc.getPages();

  let fields: PDFField[];
  try { fields = doc.getForm().getFields(); } catch { return []; }
  if (fields.length > MAX_READ_FIELDS) fields = fields.slice(0, MAX_READ_FIELDS);
  const locations = locatePdfWidgets(doc, fields);

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function placement(field: any, multiline = false): Pick<FieldMeta, "page" | "rect" | "sizeRatio"> {
    try {
      const first = locations.get(field)?.[0];
      if (!first) return {};
      const { widget: w, page: pageIndex } = first;
      const g = pageGeom(pages[pageIndex]);
      const r = w.getRectangle();
      const rect = rectPdfToView(g, r);
      // Schriftgröße aus der DA-Angabe (linear und längenbegrenzt ohne ReDoS).
      // Auto (0) ODER Mehrzeilen-Felder NICHT aus der Feldhöhe ableiten (sonst riesig).
      const fs = safeDefaultAppearanceFontSize(field);
      const pt = multiline
        ? Math.min(12, fs > 0 ? fs : 12)
        : fs > 0
          ? fs
          : Math.min(12, r.height * 0.7);
      return { page: pageIndex, rect, sizeRatio: pt / g.vh };
    } catch {
      return {};
    }
  }

  // Alle Widget-Rechtecke eines Feldes (für mehrfach platzierte Felder).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function widgetRects(field: any): NonNullable<FieldMeta["widgets"]> {
    const out: NonNullable<FieldMeta["widgets"]> = [];
    try {
      for (const { widget: w, page: pageIndex } of locations.get(field) ?? []) {
        const g = pageGeom(pages[pageIndex]);
        out.push({ page: pageIndex, rect: rectPdfToView(g, w.getRectangle()) });
      }
    } catch {
      /* ignore */
    }
    return out;
  }

  // Radio-Buttons: pro Options-Widget eigene Position + der Widget-On-State als
  // Wert (maßgeblich, auch wenn /Opt kaputt/uneindeutig ist).
  function radioWidgets(field: PDFField): NonNullable<FieldMeta["optionWidgets"]> {
    const out: NonNullable<FieldMeta["optionWidgets"]> = [];
    try {
      for (const { widget: w, page: pageIndex } of locations.get(field) ?? []) {
        if (out.length >= MAX_FIELD_OPTIONS) break;
        const on = w.getOnValue?.();
        const value = on ? safePdfNameText(on) : null;
        if (!value) continue;
        const g = pageGeom(pages[pageIndex]);
        out.push({
          value,
          page: pageIndex,
          rect: rectPdfToView(g, w.getRectangle()),
        });
      }
    } catch {
      /* ignore */
    }
    return out;
  }

  const out: FieldMeta[] = [];
  const decodeCache = new WeakMap<object, string>();
  let totalChars = 0;
  for (const f of fields) {
    if (totalChars >= MAX_TOTAL_FIELD_CHARS) break;
    // Ein einzelnes defektes oder überlanges Feld darf nicht zu OOM führen oder alle anderen blockieren.
    const resolvedName = safeFieldName(f, decodeCache);
    if (!resolvedName) continue;
    let readOnly: boolean;
    try {
      readOnly = f.isReadOnly();
    } catch {
      continue;
    }
    const name = resolvedName;
    if (f instanceof PDFSignature) continue; // Signaturfelder nicht ausfüllbar
    if (f instanceof PDFTextField) {
      // Ausschließlich am Marker erkennen — KEIN Namensmuster wie „Text 1", das
      // auch echte Formularfelder fälschlich als verschiebbaren Freitext einstufte.
      const appText = isAppText(f);
      const multiline = isMultilineField(f);
      const { value, oversized } = safeTextValue(f);
      totalChars += name.length + value.length;
      let maxLength: number | undefined;
      try {
        maxLength = f.getMaxLength() ?? undefined;
      } catch {
        /* ignore */
      }
      out.push({
        name,
        type: "text",
        value,
        // Überlange Rohwerte schreibgeschützt belassen, damit beim Speichern nichts versehentlich geleert wird.
        readOnly: readOnly || oversized,
        appText,
        multiline,
        maxLength,
        // Eigene Freitexte behalten ihre Größe (der ≤12-pt-Deckel gilt nur für
        // fremde Fließtextfelder) — sonst schrumpften sie bei jedem Speichern.
        ...placement(f, multiline && !appText),
        widgets: widgetRects(f),
      });
    } else if (isLegacyRadioGroup(f)) {
      const value = radioOnValue(f);
      const options = radioOnOptions(f);
      const optWidgets = radioWidgets(f);
      totalChars += name.length + value.length + options.reduce((sum, opt) => sum + opt.length, 0) + optWidgets.reduce((sum, w) => sum + w.value.length, 0);
      out.push({ name, type: "radio", value, options, readOnly, optionWidgets: optWidgets });
    } else if (f instanceof PDFCheckBox) {
      totalChars += name.length;
      out.push({
        name,
        type: "checkbox",
        value: f.isChecked(),
        readOnly,
        ...placement(f),
        widgets: widgetRects(f),
      });
    } else if (f instanceof PDFDropdown) {
      const { value, options } = safeChoiceRead(f, MAX_TOTAL_FIELD_CHARS - totalChars, decodeCache);
      totalChars += name.length + value.length + options.reduce((sum, opt) => sum + opt.length, 0);
      out.push({
        name,
        type: "dropdown",
        value,
        options,
        readOnly,
        ...placement(f),
        widgets: widgetRects(f),
      });
    } else if (f instanceof PDFOptionList) {
      const { value, options } = safeChoiceRead(f, MAX_TOTAL_FIELD_CHARS - totalChars, decodeCache);
      totalChars += name.length + value.length + options.reduce((sum, opt) => sum + opt.length, 0);
      out.push({
        name,
        type: "optionlist",
        value,
        options,
        readOnly,
        ...placement(f),
        widgets: widgetRects(f),
      });
    } else if (f instanceof PDFRadioGroup) {
      const value = radioOnValue(f);
      const options = radioOnOptions(f);
      const optWidgets = radioWidgets(f);
      totalChars += name.length + value.length + options.reduce((sum, opt) => sum + opt.length, 0) + optWidgets.reduce((sum, w) => sum + w.value.length, 0);
      out.push({
        name,
        type: "radio",
        value,
        options,
        readOnly,
        optionWidgets: optWidgets,
      });
    } else {
      totalChars += name.length;
      out.push({ name, type: "other", value: null, readOnly });
    }
  }
  return out;
}

/**
 * Auswahl-Wert robust setzen: getOptions() liefert Anzeige-Texte, getSelected()
 * aber Export-Werte. Kommt der Wert als Export-Wert rein (z. B. „A" statt
 * „Standort A"), wird er auf den passenden Anzeige-Text abgebildet, den pdf-lib
 * bei .select() erwartet (sonst InvalidAcroFieldValueError bei Combo-Feldern).
 */
function selectChoice(field: PDFDropdown | PDFOptionList, value: string): void {
  let toSelect = value;
  let resolved = true; // konnte der Wert einer Option zugeordnet werden?
  try {
    const raw = field.acroField.getOptions();
    const isDisplay = raw.some(
      (o) => (o.display ?? o.value).decodeText() === value,
    );
    if (!isDisplay) {
      const byExport = raw.find((o) => o.value.decodeText() === value);
      if (byExport) toSelect = (byExport.display ?? byExport.value).decodeText();
      else resolved = false;
    }
  } catch {
    /* Roh-Optionen nicht lesbar — Originalwert versuchen */
    resolved = true;
  }
  if (!resolved) {
    // Editierbares Combo-Feld darf beliebigen Freitext führen; sonst gehört der
    // Wert zu keiner Option → NICHT setzen (würde pdf-lib werfen / Editier-Flag
    // erzwingen). Als Fehlschlag weiterreichen, damit es gemeldet wird.
    if (field instanceof PDFDropdown && field.isEditable()) {
      field.select(value);
      return;
    }
    throw new Error(`Unbekannte Auswahl-Option: ${value}`);
  }
  field.select(toSelect);
}

/** Aktuell gewählter Radio-Wert = der On-State im /V (maßgeblich, /Opt egal). */
function radioOnValue(field: PDFField): string {
  try {
    const v = field.acroField.dict.lookup(PDFName.of("V"));
    return v instanceof PDFName ? (safePdfNameText(v) ?? "") : "";
  } catch {
    return "";
  }
}

/** Radio-Optionen = die Widget-On-States (echte Werte, auch bei kaputtem /Opt; dedupliziert + begrenzt). */
function radioOnOptions(field: PDFField, limit = MAX_FIELD_OPTIONS): string[] {
  try {
    const seenDicts = new Set<PDFDict>();
    const seenValues = new Set<string>();
    const out: string[] = [];
    for (const w of field.acroField.getWidgets()) {
      if (seenDicts.has(w.dict)) continue;
      seenDicts.add(w.dict);
      const raw = w.getOnValue();
      const value = raw ? safePdfNameText(raw) : null;
      if (value && !seenValues.has(value)) {
        seenValues.add(value);
        out.push(value);
        if (out.length >= limit) break;
      }
      if (seenDicts.size >= MAX_FIELD_OPTIONS) break;
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * Radio robust setzen: pdf-lib .select() prüft gegen /Opt (kann kaputt/uneindeutig
 * sein → wirft). Wir setzen direkt den Widget-On-State im /V. Fallbacks: Export-
 * Wert aus /Opt per Index, sonst doch .select().
 */
function selectRadio(field: PDFRadioGroup, value: string): void {
  const acro = field.acroField;
  const onValues = acro.getOnValues();
  const direct = onValues.find((n) => n.decodeText() === value);
  if (direct) {
    acro.setValue(direct);
    return;
  }
  try {
    const ev = acro.getExportValues?.();
    if (ev) {
      const idx = ev.findIndex((s) => s.decodeText() === value);
      if (idx >= 0 && onValues[idx]) {
        acro.setValue(onValues[idx]);
        return;
      }
    }
  } catch {
    /* ignore */
  }
  field.select(value);
}
