// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

/**
 * Öffnet fremde PDFs für E-Rechnungen außerhalb des Serverprozesses:
 * - "xml": holt die Rechnungs-XML aus einem ZUGFeRD-/Factur-X-PDF.
 * - "pages": schreibt ein in der XML eingebettetes PDF ohne komprimierte
 *   Objektströme neu, damit der Server es gefahrlos anfügen kann.
 * - "check": lädt beliebige PDFs nur probeweise, eines je Nachricht (lib/pdf-guard.ts).
 * Nur Bytes, kein Rendern, kein Netzwerk.
 */
import { createRequire } from "node:module";
import { parentPort, workerData } from "node:worker_threads";

globalThis.fetch = async () => {
  throw new Error("Network access disabled");
};
// Kleine Dateien können sich beim Entpacken auf Gigabytes aufblähen, und die
// Speichergrenze eines Workers erfasst Bytefelder nicht. Beide PDF-Bibliotheken
// entpacken in JavaScript; hier ist nach insgesamt 256 MB Schluss.
const MAX_ALLOCATED = 256 * 1024 * 1024;
const MAX_XML_BYTES = 10 * 1024 * 1024;
const MAX_SAVED_PDF_BYTES = 25 * 1024 * 1024;
const MAX_INDIRECT_OBJECTS = 200_000;
let allocated = 0;
globalThis.Uint8Array = new Proxy(Uint8Array, {
  construct(target, args, newTarget) {
    if (typeof args[0] === "number" && args[0] >= 4096 && (allocated += args[0]) > MAX_ALLOCATED) throw new RangeError("PDF too large when unpacked");
    return Reflect.construct(target, args, newTarget === globalThis.Uint8Array ? target : newTarget);
  },
});

const NAMES = new Set(["factur-x.xml", "zugferd-invoice.xml", "xrechnung.xml"]);
async function embeddedXml(bytes) {
  const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const task = getDocument({ data: new Uint8Array(bytes), verbosity: 0, isEvalSupported: false, useSystemFonts: false, disableFontFace: true, useWorkerFetch: false, useWasm: false, isOffscreenCanvasSupported: false, isImageDecoderSupported: false });
  try {
    const attachments = Object.values((await (await task.promise).getAttachments()) ?? {});
    const file = attachments.find((entry) => NAMES.has(String(entry.filename ?? "").toLowerCase()) && entry.content?.length);
    if (!file || file.content.length > MAX_XML_BYTES) return null;
    return { bytes: new Uint8Array(file.content) };
  } finally {
    await task.destroy().catch(() => undefined);
  }
}
async function plainPages(bytes, maxPages) {
  if (!maxPages || maxPages < 1 || bytes.length > MAX_SAVED_PDF_BYTES) return null;
  const pdf = createRequire(import.meta.url)("pdf-lib/dist/pdf-lib.min.js");
  const source = await pdf.PDFDocument.load(bytes, { updateMetadata: false, throwOnInvalidObject: true });
  if (allocated > MAX_ALLOCATED || !documentWithinLimits(pdf, source)) return null;
  const pages = source.getPageCount();
  if (!pages || pages > maxPages) return null;
  const out = await pdf.PDFDocument.create();
  for (const page of await out.copyPages(source, source.getPageIndices())) out.addPage(page);
  const saved = await out.save({ useObjectStreams: false });
  if (saved.length > MAX_SAVED_PDF_BYTES) return null;
  return { bytes: saved, pages };
}
// pdf-lib durchläuft Seiten- und Feldbaum rekursiv und ohne Gedächtnis. Verweist jeder Knoten zweimal auf
// denselben nächsten, kostet das bei wenigen Kilobyte Dateigröße 2^Tiefe Schritte. Geerbte Angaben sucht
// es je Knoten über die gesamte Elternkette.
const MAX_TREE_NODES = 20_000, MAX_TREE_DEPTH = 64, MAX_TOTAL_ANNOTS = 20_000;
function parentChainWithinLimits({ PDFDict, PDFName }, node) {
  const seen = new Set([node]);
  let parent = node.lookup(PDFName.of("Parent")), above = 0;
  while (parent instanceof PDFDict && ++above <= MAX_TREE_DEPTH) {
    if (seen.has(parent)) return false;
    seen.add(parent);
    parent = parent.lookup(PDFName.of("Parent"));
  }
  return above <= MAX_TREE_DEPTH;
}
function treeWithinLimits(pdf, root, checkAnnots = false) {
  const { PDFArray, PDFDict, PDFName } = pdf;
  const pending = [[root, 0]];
  const seenAnnots = checkAnnots ? new Set() : null;
  let totalAnnots = 0;
  for (let nodes = 0; pending.length; ) {
    const [list, depth] = pending.pop();
    if (!(list instanceof PDFArray)) continue;
    if (depth > MAX_TREE_DEPTH || (nodes += list.size()) > MAX_TREE_NODES) return false;
    for (let index = 0; index < list.size(); index++) {
      const node = list.lookup(index);
      if (!(node instanceof PDFDict)) continue;
      if (!parentChainWithinLimits(pdf, node)) return false;
      if (checkAnnots) {
        const annots = node.lookup(PDFName.of("Annots"));
        if (annots instanceof PDFArray) {
          if ((totalAnnots += annots.size()) > MAX_TOTAL_ANNOTS) return false;
          for (let ai = 0; ai < annots.size(); ai++) {
            const annot = annots.lookup(ai);
            if (!(annot instanceof PDFDict) || seenAnnots.has(annot)) continue;
            seenAnnots.add(annot);
            if (!parentChainWithinLimits(pdf, annot)) return false;
          }
        }
      }
      pending.push([node.lookup(PDFName.of("Kids")), depth + 1]);
    }
  }
  return true;
}
function documentWithinLimits(pdf, source) {
  const { PDFDict, PDFName } = pdf;
  if (!source) return true;
  if (source.context.indirectObjects.size > MAX_INDIRECT_OBJECTS) return false;
  const catalog = source.context.lookup(source.context.trailerInfo.Root);
  if (!(catalog instanceof PDFDict)) return true;
  return [["Pages", "Kids", true], ["AcroForm", "Fields", false]].every(([entry, list, checkAnnots]) => {
    const parent = catalog.lookup(PDFName.of(entry));
    return !(parent instanceof PDFDict) || treeWithinLimits(pdf, parent.lookup(PDFName.of(list)), checkAnnots);
  });
}
/** true auch für beschädigte Dateien: Hier zählt nur, ob Entpacken und Bäume innerhalb der Grenzen bleiben. */
async function withinLimits(bytes) {
  const pdf = createRequire(import.meta.url)("pdf-lib/dist/pdf-lib.min.js");
  const source = await pdf.PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false }).catch(() => undefined);
  if (allocated > MAX_ALLOCATED) return false;
  return documentWithinLimits(pdf, source);
}

let result = null;
if (workerData.mode === "check") {
  parentPort.on("message", async (bytes) => {
    allocated = 0;
    parentPort.postMessage(await withinLimits(bytes).catch(() => null));
  });
} else try {
  result = workerData.mode === "pages" ? await plainPages(workerData.bytes, workerData.maxPages) : await embeddedXml(workerData.bytes);
} catch {
  // Beschädigt, verschlüsselt oder zu groß: Der Aufrufer behandelt die Datei als nicht lesbar.
}
if (workerData.mode !== "check") parentPort.postMessage(result);
