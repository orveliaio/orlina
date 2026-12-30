// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

import { createHash } from "node:crypto";
import { PDFArray, PDFBool, PDFDict, PDFDocument, PDFField, PDFHexString, PDFName, PDFNumber, PDFRef, PDFString, PDFWidgetAnnotation } from "pdf-lib";

export type LocatedPdfWidget = {
  page: number;
  widget: PDFWidgetAnnotation;
  source: PDFWidgetAnnotation;
};

const MAX_KEY_STRING_BYTES = 1024;
const MAX_UNOWNED_INDEX = 10_000;
const MAX_WIDGETS_PER_FIELD = 500;

function parents(dict: PDFDict, cache?: WeakMap<PDFDict, PDFDict[]>): PDFDict[] {
  const cached = cache?.get(dict);
  if (cached) return cached;
  const chain: PDFDict[] = [];
  const seen = new Set<PDFDict>();
  let current: PDFDict | undefined = dict;
  while (current && !seen.has(current) && chain.length < 64) {
    seen.add(current); chain.push(current);
    current = current.lookupMaybe(PDFName.of("Parent"), PDFDict);
  }
  cache?.set(dict, chain);
  return chain;
}

function inherited(dict: PDFDict, key: string, parentsCache?: WeakMap<PDFDict, PDFDict[]>) {
  for (const node of parents(dict, parentsCache)) {
    const value = node.lookup(PDFName.of(key));
    if (value) return value;
  }
}

function hashLongKey(prefix: string, raw: string): string {
  return `${prefix}:${createHash("sha256").update(raw).digest("hex").slice(0, 16)}`;
}

function createKeyContext() {
  const decodedCache = new WeakMap<object, string>();
  const parentsCache = new WeakMap<PDFDict, PDFDict[]>();
  const fieldNameCache = new WeakMap<PDFDict, string>();

  function safeStringKey(value: PDFString | PDFHexString): string {
    const cached = decodedCache.get(value);
    if (cached !== undefined) return cached;
    // Rohbytes prüfen BEVOR decodeText() große Strings vervielfacht (ObjStm-Amplification).
    const raw = value.asString();
    const key = raw.length > MAX_KEY_STRING_BYTES ? hashLongKey("#long", raw) : value.decodeText();
    decodedCache.set(value, key);
    return key;
  }

  function safeNameKey(value: PDFName): string {
    const cached = decodedCache.get(value);
    if (cached !== undefined) return cached;
    const raw = value.asString();
    const key = raw.length > MAX_KEY_STRING_BYTES ? hashLongKey("#name", raw) : raw;
    decodedCache.set(value, key);
    return key;
  }

  function safePrimitiveKey(value: unknown, depth = 0): string {
    if (value instanceof PDFString || value instanceof PDFHexString) return safeStringKey(value);
    if (value instanceof PDFName) return safeNameKey(value);
    if (value instanceof PDFNumber || value instanceof PDFBool) return value.toString();
    if (value instanceof PDFArray && depth < 1 && value.size() <= 32) {
      const cached = decodedCache.get(value);
      if (cached !== undefined) return cached;
      const parts: string[] = [];
      let totalLen = 0;
      for (let i = 0; i < value.size(); i++) {
        const part = safePrimitiveKey(value.lookup(i), depth + 1);
        parts.push(part);
        totalLen += part.length;
      }
      const joined = `[${parts.join(",")}]`;
      const key = totalLen > MAX_KEY_STRING_BYTES ? hashLongKey("#arr", joined) : joined;
      decodedCache.set(value, key);
      return key;
    }
    return "";
  }

  function fieldName(dict: PDFDict): string {
    const cached = fieldNameCache.get(dict);
    if (cached !== undefined) return cached;
    const chain = parents(dict, parentsCache);
    const parts: string[] = [];
    let totalLen = 0;
    for (let i = chain.length - 1; i >= 0; i--) {
      const name = chain[i].lookup(PDFName.of("T"));
      if (name instanceof PDFString || name instanceof PDFHexString) {
        const seg = safeStringKey(name);
        parts.push(seg);
        totalLen += seg.length;
      }
    }
    const rawJoined = parts.join(".");
    const joined = totalLen > MAX_KEY_STRING_BYTES ? hashLongKey("#fn", rawJoined) : rawJoined;
    fieldNameCache.set(dict, joined);
    return joined;
  }

  function valueKey(dict: PDFDict, key: string): string {
    return safePrimitiveKey(inherited(dict, key, parentsCache));
  }

  return { fieldName, valueKey, safeNameKey };
}

function appearanceKey(dict: PDFDict, safeNameKey: (name: PDFName) => string): string {
  const ap = dict.lookup(PDFName.of("AP"));
  if (!(ap instanceof PDFDict)) return "";
  return (["N", "R", "D"] as const)
    .map((k) => {
      const raw = ap.get(PDFName.of(k));
      if (raw instanceof PDFRef) return `${k}:${raw.toString()}`;
      if (raw instanceof PDFDict) {
        const entries: string[] = [];
        for (const [subK, subV] of raw.entries()) {
          if (entries.length >= 16) break;
          entries.push(`${safeNameKey(subK)}=${subV instanceof PDFRef ? subV.toString() : ""}`);
        }
        return `${k}:{${entries.sort().join(",")}}`;
      }
      return `${k}:`;
    })
    .join("|");
}

function safeFieldWidgets(field: PDFField): PDFWidgetAnnotation[] {
  // Einzelnes kaputtes /Kids-Element (z. B. PDFName statt PDFDict) darf nicht alle übrigen Felder blockieren,
  // und mehrfache identische /Kids-Referenzen pro Feld werden dedupliziert + gedeckelt.
  let raw: PDFWidgetAnnotation[];
  try {
    raw = field.acroField.getWidgets();
  } catch {
    return [];
  }
  const unique: PDFWidgetAnnotation[] = [];
  const seen = new Set<PDFDict>();
  for (const w of raw) {
    if (seen.has(w.dict)) continue;
    seen.add(w.dict);
    unique.push(w);
    if (unique.length >= MAX_WIDGETS_PER_FIELD) break;
  }
  return unique;
}

/** Resolve the page annotations without rewriting the document or its signatures.
 * Legacy forms may have separate copies in AcroForm/Fields and page Annots.
 * Never match by rectangle alone: unrelated/ambiguous fields stay in the panel.
 */
export function locatePdfWidgets(doc: PDFDocument, fields: PDFField[]): Map<PDFField, LocatedPdfWidget[]> {
  const result = new Map<PDFField, LocatedPdfWidget[]>();
  const pageWidgets: { page: number; widget: PDFWidgetAnnotation }[] = [];
  const direct = new Map<PDFDict, number>();
  const seenWidgets = new Set<PDFDict>();
  const pages = doc.getPages();
  pages.forEach((page, index) => {
    const annots = page.node.Annots();
    for (let i = 0; i < (annots?.size() ?? 0); i++) {
      try {
        const dict = annots!.lookup(i, PDFDict);
        if (dict.get(PDFName.of("Subtype")) !== PDFName.of("Widget")) continue;
        direct.set(dict, index);
        // Mehrfache Referenzen auf dasselbe Widget-Dict (auf einer oder mehreren Seiten) nur einmal indizieren.
        if (seenWidgets.has(dict)) continue;
        seenWidgets.add(dict);
        pageWidgets.push({ page: index, widget: PDFWidgetAnnotation.fromDict(dict) });
      } catch { /* One malformed annotation must not hide other fields. */ }
    }
  });
  const owners = new Map<PDFDict, PDFField>();
  const fieldSources = new Map<PDFField, PDFWidgetAnnotation[]>();
  let hasUnlocatedSource = false;
  for (const field of fields) {
    const sources = safeFieldWidgets(field);
    fieldSources.set(field, sources);
    for (const source of sources) {
      owners.set(source.dict, field);
      if (!direct.has(source.dict)) hasUnlocatedSource = true;
    }
  }
  if (!hasUnlocatedSource) {
    for (const field of fields) {
      const located: LocatedPdfWidget[] = [];
      for (const source of fieldSources.get(field) ?? []) {
        const page = direct.get(source.dict);
        if (page != null) located.push({ page, widget: source, source });
      }
      result.set(field, located);
    }
    return result;
  }
  const { fieldName, valueKey, safeNameKey } = createKeyContext();
  const fieldNames = new Map<PDFField, string>();
  const names = new Map<string, number>();
  for (const field of fields) {
    const name = fieldName(field.acroField.dict);
    fieldNames.set(field, name);
    names.set(name, (names.get(name) ?? 0) + 1);
  }
  // Unzugeordnete Widgets genau einmal nach Feldname indizieren (O(A*D) statt O(F*A*D)).
  const unownedByName = new Map<string, { page: number; widget: PDFWidgetAnnotation; ft: string; v: string }[]>();
  let unownedCount = 0;
  for (const entry of pageWidgets) {
    if (owners.has(entry.widget.dict)) continue; // Native references always win.
    if (unownedCount >= MAX_UNOWNED_INDEX) break;
    try {
      const name = fieldName(entry.widget.dict);
      if (!name || names.get(name) !== 1) continue;
      unownedCount++;
      const bucket = unownedByName.get(name);
      const indexed = { page: entry.page, widget: entry.widget, ft: valueKey(entry.widget.dict, "FT"), v: valueKey(entry.widget.dict, "V") };
      if (bucket) bucket.push(indexed);
      else unownedByName.set(name, [indexed]);
    } catch { /* An ambiguous/damaged legacy widget remains a panel fallback. */ }
  }
  const MAX_LEGACY_CHECKS = 20_000;
  let legacyChecks = 0;
  for (const field of fields) {
    const located: LocatedPdfWidget[] = [];
    const sources = fieldSources.get(field) ?? [];
    for (const source of sources) {
      const page = direct.get(source.dict);
      if (page != null) located.push({ page, widget: source, source });
    }
    const nameKey = fieldNames.get(field) ?? "";
    const candidatesByName = nameKey && names.get(nameKey) === 1 ? unownedByName.get(nameKey) : undefined;
    if (candidatesByName && legacyChecks < MAX_LEGACY_CHECKS) {
      const seenSources = new Set<PDFDict>();
      const unlocatedSources: {
        source: PDFWidgetAnnotation;
        declaredPage: PDFRef | undefined;
        rect: { x: number; y: number; width: number; height: number };
        onValue: string | undefined;
        apKey?: string;
      }[] = [];
      for (const source of sources) {
        if (direct.has(source.dict) || seenSources.has(source.dict)) continue;
        seenSources.add(source.dict);
        try {
          unlocatedSources.push({
            source,
            declaredPage: source.P(),
            rect: source.getRectangle(),
            onValue: source.getOnValue()?.toString(),
          });
        } catch { /* Damaged source widget stays in panel fallback. */ }
      }
      if (unlocatedSources.length > 0) {
        const expectedFt = valueKey(field.acroField.dict, "FT");
        const expectedV = valueKey(field.acroField.dict, "V");
        for (const entry of candidatesByName) {
          if (legacyChecks >= MAX_LEGACY_CHECKS) break;
          try {
            if (entry.ft !== expectedFt || entry.v !== expectedV) continue;
            const rect = entry.widget.getRectangle();
            if (![rect.x, rect.y, rect.width, rect.height].every(Number.isFinite) || rect.width <= 0 || rect.height <= 0) continue;
            const entryOnValue = entry.widget.getOnValue()?.toString();
            const pageRef = pages[entry.page].ref;
            let matched: typeof unlocatedSources = [];
            for (const src of unlocatedSources) {
              if (++legacyChecks > MAX_LEGACY_CHECKS) { matched = []; break; }
              if (src.declaredPage && src.declaredPage !== pageRef) continue;
              if (!(["x", "y", "width", "height"] as const).every((key) => Math.abs(rect[key] - src.rect[key]) < 0.01)) continue;
              if (src.onValue !== entryOnValue) continue;
              matched.push(src);
            }
            if (matched.length > 1) {
              const ap = appearanceKey(entry.widget.dict, safeNameKey);
              matched = ap
                ? matched.filter((src) => (src.apKey ??= appearanceKey(src.source.dict, safeNameKey)) === ap)
                : [];
            }
            if (matched.length === 1) located.push({ page: entry.page, widget: entry.widget, source: matched[0].source });
          } catch { /* An ambiguous/damaged legacy widget remains a panel fallback. */ }
        }
      }
    }
    result.set(field, located);
  }
  return result;
}

/** Called only after an explicit edit, never while opening a PDF. */
export function syncLegacyWidgetAppearances(field: PDFField, widgets: LocatedPdfWidget[]) {
  for (const { widget, source } of widgets) {
    if (widget.dict === source.dict) continue;
    for (const key of ["AP", "AS"] as const) {
      const name = PDFName.of(key), value = source.dict.get(name);
      if (value) widget.dict.set(name, value); else widget.dict.delete(name);
    }
    const value = inherited(field.acroField.dict, "V");
    if (value) widget.dict.set(PDFName.of("V"), value);
    else widget.dict.delete(PDFName.of("V"));
  }
}


/** A single widget may share its field dictionary (ISO 32000). Keep the AP on
 * that dictionary so incremental field filling is unambiguous to validators.
 * Only use this on newly created fields, before their first signature. */
export function mergeSinglePdfWidget(doc: PDFDocument, field: PDFField): void {
  const widgets = field.acroField.getWidgets();
  if (widgets.length !== 1) throw new Error("Genau ein Formular-Widget erforderlich.");
  const widget = widgets[0].dict;
  const reference = doc.context.getObjectRef(widget);
  if (!reference || reference === field.ref) return;
  for (const [key,value] of widget.entries()) if (key !== PDFName.of("Parent")) field.acroField.dict.set(key,value);
  field.acroField.dict.delete(PDFName.of("Kids"));
  for (const page of doc.getPages()) {
    const annots = page.node.Annots();
    if (annots) for (let i=0;i<annots.size();i++) if (annots.get(i) === reference) annots.set(i,field.ref);
  }
  if (reference instanceof PDFRef) doc.context.delete(reference);
}
