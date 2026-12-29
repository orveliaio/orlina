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
let allocated = 0;
globalThis.Uint8Array = new Proxy(Uint8Array, {
  construct(target, args, newTarget) {
    if (typeof args[0] === "number" && args[0] > 65_536 && (allocated += args[0]) > MAX_ALLOCATED) throw new RangeError("PDF too large when unpacked");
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
    return file ? { bytes: new Uint8Array(file.content) } : null;
  } finally {
    await task.destroy().catch(() => undefined);
  }
}
async function plainPages(bytes, maxPages) {
  const { PDFDocument } = createRequire(import.meta.url)("pdf-lib/dist/pdf-lib.min.js");
  const source = await PDFDocument.load(bytes, { updateMetadata: false, throwOnInvalidObject: true });
  const pages = source.getPageCount();
  if (!pages || pages > maxPages) return null;
  const out = await PDFDocument.create();
  for (const page of await out.copyPages(source, source.getPageIndices())) out.addPage(page);
  return { bytes: await out.save({ useObjectStreams: false }), pages };
}
// pdf-lib durchläuft Seiten- und Feldbaum rekursiv und ohne Gedächtnis. Verweist jeder Knoten zweimal auf
// denselben nächsten, kostet das bei wenigen Kilobyte Dateigröße 2^Tiefe Schritte. Geerbte Angaben sucht
// es je Knoten über die gesamte Elternkette.
const MAX_TREE_NODES = 20_000, MAX_TREE_DEPTH = 64;
function treeWithinLimits({ PDFArray, PDFDict, PDFName }, root) {
  const pending = [[root, 0]];
  for (let nodes = 0; pending.length; ) {
    const [list, depth] = pending.pop();
    if (!(list instanceof PDFArray)) continue;
    if (depth > MAX_TREE_DEPTH || (nodes += list.size()) > MAX_TREE_NODES) return false;
    for (let index = 0; index < list.size(); index++) {
      const node = list.lookup(index);
      if (!(node instanceof PDFDict)) continue;
      let parent = node.lookup(PDFName.of("Parent")), above = 0;
      while (parent instanceof PDFDict && ++above <= MAX_TREE_DEPTH) parent = parent.lookup(PDFName.of("Parent"));
      if (above > MAX_TREE_DEPTH) return false;
      pending.push([node.lookup(PDFName.of("Kids")), depth + 1]);
    }
  }
  return true;
}
/** true auch für beschädigte Dateien: Hier zählt nur, ob Entpacken und Bäume innerhalb der Grenzen bleiben. */
async function withinLimits(bytes) {
  const pdf = createRequire(import.meta.url)("pdf-lib/dist/pdf-lib.min.js"), { PDFDict, PDFName } = pdf;
  const source = await pdf.PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false }).catch(() => undefined);
  if (allocated > MAX_ALLOCATED) return false;
  const catalog = source?.context.lookup(source.context.trailerInfo.Root);
  if (!(catalog instanceof PDFDict)) return true;
  return [["Pages", "Kids"], ["AcroForm", "Fields"]].every(([entry, list]) => {
    const parent = catalog.lookup(PDFName.of(entry));
    return !(parent instanceof PDFDict) || treeWithinLimits(pdf, parent.lookup(PDFName.of(list)));
  });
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
