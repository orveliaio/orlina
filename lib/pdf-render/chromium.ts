// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

/**
 * Serverseitige HTML→PDF-Erzeugung mit Chromium (playwright-core, Apache-2.0).
 *
 * Sicherheitsmodell: Gerendert werden ausschließlich serverseitig erzeugte
 * Templates mit escapten Nutzerdaten. Jede Anfrage außer `data:`-URLs wird
 * abgebrochen (kein Netzwerk, keine Dateien), eine CSP verbietet Skripte im
 * Dokument. Chromium läuft als ein geteilter Prozess, Seiten werden pro
 * Dokument isoliert erzeugt und sofort geschlossen. Nach einer Leerlaufzeit
 * wird der Browser beendet.
 *
 * Konfiguration:
 * - PDF_CHROMIUM_PATH: Pfad zu einer Chromium-/Chrome-Binärdatei (Docker:
 *   /usr/bin/chromium). Ohne Angabe nutzt playwright-core seinen Cache.
 * - PDF_CHROMIUM_IDLE_MS: Leerlaufzeit bis zum Beenden (Standard 60 s).
 * - PDF_RENDERER=legacy: immer die pdf-lib-Generatoren verwenden.
 * - PDF_CHROMIUM_NO_SANDBOX=1: Chromium ohne Namespace-Sandbox starten, wenn
 *   der Container keine User-Namespaces erlaubt. Vertretbar, weil nur eigene,
 *   skript- und netzwerkfreie Templates gerendert werden.
 * Ist Chromium nicht verfügbar, wirft `renderPdf` einen
 * `PdfRendererUnavailable`-Fehler; die Aufrufer fallen dann auf die
 * bisherigen pdf-lib-Generatoren zurück.
 */
import type { Browser } from "playwright-core";
import { processState } from "@/lib/process-state";
import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNumber, PDFString } from "pdf-lib";

export class PdfRendererUnavailable extends Error {
  constructor(cause: unknown) {
    super(`Chromium für die PDF-Erzeugung ist nicht verfügbar: ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = "PdfRendererUnavailable";
  }
}
/** Über den Namen: Der geteilte Browserstart kann aus einer anderen Kopie dieses Moduls stammen. */
export const isRendererUnavailable = (error: unknown): error is PdfRendererUnavailable => error instanceof Error && error.name === "PdfRendererUnavailable";

export type PdfFormat = "A4" | "A3";

export type RenderOptions = {
  format?: PdfFormat;
  landscape?: boolean;
  /** Seitenränder in Millimetern. Kopf- und Fußzeile liegen innerhalb. */
  margin?: { top: number; right: number; bottom: number; left: number };
  headerTemplate?: string;
  footerTemplate?: string;
  /** Seitengröße aus CSS (@page) statt `format` übernehmen. */
  preferCSSPageSize?: boolean;
  metadata?: { title?: string; author?: string; subject?: string };
};

// Leerlaufzeit bis zum Beenden des Browsers; unter dem Node-Test-Runner kurz,
// damit Testprozesse nicht auf den Timer warten.
const IDLE_MS = Number(process.env.PDF_CHROMIUM_IDLE_MS) || (process.env.NODE_TEST_CONTEXT ? 300 : 60_000);
const MAX_PARALLEL = 2;
const RENDER_TIMEOUT_MS = 60_000;
const CLOSE_TIMEOUT_MS = 3_000;

/** Begrenzt auch Operationen ohne eigenes Playwright-Timeout (insbesondere `page.pdf`). */
async function withDeadline<T>(work: Promise<T>, ms: number, label: string): Promise<T> {
  // Verhindert UnhandledPromiseRejection, falls `work` nach Ablauf des Timeouts beim Schließen rejectet.
  void work.catch(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} hat das Zeitlimit überschritten.`)), ms);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Der geteilte Browser ist während des Renderns weggefallen: Ein parallel laufendes Dokument lief ins Zeitlimit
 * (dann wird genau diese Instanz beendet) oder Chromium ist abgestürzt. Das eigene Dokument ist daran nicht schuld.
 */
class BrowserLost extends Error {
  constructor(readonly original: unknown) {
    super("Chromium wurde während der PDF-Erzeugung beendet.");
    this.name = "BrowserLost";
  }
}

/** Ein unbeteiligtes Dokument wird einmal mit einem frischen Browser wiederholt; scheitert auch das, greift der pdf-lib-Ersatz. */
async function withBrowserRetry<T>(render: () => Promise<T>): Promise<T> {
  try {
    return await render();
  } catch (error) {
    if (!(error instanceof BrowserLost)) throw error;
  }
  try {
    return await render();
  } catch (error) {
    if (error instanceof BrowserLost) throw new PdfRendererUnavailable(error.original);
    throw error;
  }
}

/**
 * Ob der Fehler vom Wegfall des Browsers stammt. Beim Zeitlimit eines anderen Dokuments ist der geteilte Eintrag
 * bereits geleert; Playwright meldet die Trennung dagegen erst kurz nach dem „… has been closed“ der laufenden
 * Aufrufe. Der Wiederholungsversuch darf diese Instanz nicht noch einmal erhalten.
 */
function browserGone(browser: Browser, browserPromise: Promise<Browser>, error: unknown): boolean {
  const gone = !browser.isConnected() || shared.browser !== browserPromise || (error instanceof Error && /has been closed|Target closed|Browser closed/i.test(error.message));
  if (gone && shared.browser === browserPromise) {
    shared.browser = null;
    void browser.close().catch(() => undefined);
  }
  return gone;
}

async function openContext(browser: Browser, browserPromise: Promise<Browser>) {
  try {
    return await browser.newContext({ offline: true, locale: "de-DE", timezoneId: "Europe/Berlin" });
  } catch (error) {
    if (browserGone(browser, browserPromise, error)) throw new BrowserLost(error);
    throw error;
  }
}

async function closeContextSafely(
  browserPromise: Promise<Browser>,
  browser: Browser,
  context: Awaited<ReturnType<Browser["newContext"]>>,
  timedOut: boolean,
) {
  const closed = await withDeadline(context.close().then(() => true, () => false), CLOSE_TIMEOUT_MS, "Context-Close").catch(() => false);
  if (!closed || timedOut) {
    // Ein hängendes Page.printToPDF blockiert ggf. den Browserprozess: nur genau diese Instanz zurücksetzen.
    if (shared.browser === browserPromise) shared.browser = null;
    void browser.close().catch(() => undefined);
  }
}

const shared = processState("pdf-chromium", () => ({
  browser: null as Promise<Browser> | null,
  idleTimer: null as ReturnType<typeof setTimeout> | null,
  active: 0,
  waiting: [] as (() => void)[],
}));

async function launch(): Promise<Browser> {
  try {
    const { chromium } = await import("playwright-core");
    const browser = await chromium.launch({
      headless: true,
      executablePath: process.env.PDF_CHROMIUM_PATH || undefined,
      args: [
        "--disable-gpu",
        "--disable-dev-shm-usage",
        "--disable-extensions",
        "--no-first-run",
        "--font-render-hinting=none",
        ...(process.env.PDF_CHROMIUM_NO_SANDBOX === "1" ? ["--no-sandbox"] : []),
      ],
    });
    return browser;
  } catch (error) {
    throw new PdfRendererUnavailable(error);
  }
}

function getBrowser(): Promise<Browser> {
  if (shared.browser) return shared.browser;
  const current = launch();
  shared.browser = current;
  // Nach einem Absturz startet der nächste Aufruf neu. Nur den eigenen Eintrag verwerfen: Es kann längst ein neuer Browser laufen.
  const forget = () => {
    if (shared.browser === current) shared.browser = null;
  };
  current.then((browser) => {
    browser.on("disconnected", forget);
    if (!browser.isConnected()) forget();
  }, forget);
  return current;
}

async function acquire() {
  if (shared.idleTimer) {
    clearTimeout(shared.idleTimer);
    shared.idleTimer = null;
  }
  if (shared.active >= MAX_PARALLEL) await new Promise<void>((resolve) => shared.waiting.push(resolve));
  else shared.active++;
}

function release() {
  // Ein frei werdender Platz geht direkt an den nächsten Wartenden über (der Zähler bleibt dann gleich).
  const next = shared.waiting.shift();
  if (next) return next();
  shared.active--;
  if (shared.active === 0) {
    shared.idleTimer = setTimeout(() => {
      const current = shared.browser;
      shared.browser = null;
      void current?.then((browser) => browser.close()).catch(() => undefined);
    }, IDLE_MS);
    shared.idleTimer.unref?.();
  }
}

/** Setzt die Dokument-Metadaten, die Chromium selbst nicht schreibt. */
async function withMetadata(bytes: Uint8Array, metadata: RenderOptions["metadata"], exactSize?: [number, number]): Promise<Uint8Array> {
  const doc = await PDFDocument.load(bytes, { updateMetadata: false });
  // Chromium quantisiert Seitengrößen (A4 → 595,92 pt); auf exakte ISO-Maße
  // setzen. Der Unterschied (< 1 pt) liegt vollständig im Seitenrand.
  if (exactSize) for (const page of doc.getPages()) page.setSize(exactSize[0], exactSize[1]);
  if (metadata?.title) doc.setTitle(metadata.title);
  doc.setAuthor(metadata?.author || "Orlina");
  if (metadata?.subject) doc.setSubject(metadata.subject);
  doc.setCreator("Orlina");
  doc.setProducer("Orlina");
  doc.setLanguage("de-DE");
  return doc.save();
}

export type MeasuredPdfBox = {
  page: number;
  xRatio: number;
  yRatio: number;
  wRatio: number;
  hRatio: number;
};

const MEASURE_URI_PREFIX = "https://orlina-measure.invalid/";

/**
 * Extrahiert die von Chromium tatsächlich paginierten Rechtecke der
 * Mess-Links direkt aus dem generierten PDF (`/Annots` → `/Link` → `/Rect`).
 * Dadurch stimmen Seite und Position auch bei `.page-break`, `break-inside: avoid`
 * und mehrseitigen Tabellen exakt mit dem endgültigen PDF überein.
 */
function extractMeasuredBoxes(
  doc: PDFDocument,
  selectors: readonly string[],
  targetSize?: [number, number],
): Record<string, MeasuredPdfBox | null> {
  const boxes: Record<string, MeasuredPdfBox | null> = Object.fromEntries(selectors.map((s) => [s, null]));
  const pages = doc.getPages();
  for (let pageIndex = 0; pageIndex < pages.length; pageIndex++) {
    const page = pages[pageIndex];
    const annots = page.node.Annots();
    if (!annots) continue;
    const rawSize = page.getSize();
    const pageW = targetSize ? targetSize[0] : rawSize.width;
    const pageH = targetSize ? targetSize[1] : rawSize.height;
    if (pageW <= 0 || pageH <= 0) continue;

    for (const ref of annots.asArray()) {
      const dict = doc.context.lookupMaybe(ref, PDFDict);
      if (!dict) continue;
      if (dict.lookup(PDFName.of("Subtype")) !== PDFName.of("Link")) continue;
      const action = dict.lookupMaybe(PDFName.of("A"), PDFDict);
      const uriObj = action?.lookup(PDFName.of("URI"));
      const uri = uriObj instanceof PDFString || uriObj instanceof PDFHexString ? uriObj.decodeText() : null;
      if (!uri || !uri.startsWith(MEASURE_URI_PREFIX)) continue;
      const index = Number(uri.slice(MEASURE_URI_PREFIX.length));
      if (!Number.isInteger(index) || index < 0 || index >= selectors.length) continue;
      const rect = dict.lookupMaybe(PDFName.of("Rect"), PDFArray);
      if (!rect || rect.size() < 4) continue;
      const nums = [0, 1, 2, 3].map((i) => rect.lookupMaybe(i, PDFNumber)?.asNumber());
      if (nums.some((n) => typeof n !== "number" || !Number.isFinite(n))) continue;
      const [x1, y1, x2, y2] = nums as [number, number, number, number];
      const minX = Math.min(x1, x2);
      const maxX = Math.max(x1, x2);
      const minY = Math.min(y1, y2);
      const maxY = Math.max(y1, y2);
      if (maxX <= minX || maxY <= minY) continue;
      const xRatio = Math.max(0, Math.min(1, minX / pageW));
      const yRatio = Math.max(0, Math.min(1, (pageH - maxY) / pageH));
      const wRatio = Math.max(0.01, Math.min(1 - xRatio, (maxX - minX) / pageW));
      const hRatio = Math.max(0.01, Math.min(1 - yRatio, (maxY - minY) / pageH));
      boxes[selectors[index]] = { page: pageIndex, xRatio, yRatio, wRatio, hRatio };
    }
  }
  return boxes;
}

/**
 * Rendert ein HTML-Dokument zu PDF-Bytes und vermisst angegebene DOM-Elemente
 * in normierten Seitenkoordinaten (0..1 von oben links). Gedacht für
 * serverseitig nachzutragende AcroForm-Felder (z. B. zweites Ort-/Datumsfeld)
 * sowie einheitliche Signaturbereiche.
 */
export function renderPdfWithBoxes(
  html: string,
  selectors: readonly string[],
  options: RenderOptions = {},
): Promise<{ pdf: Uint8Array; boxes: Record<string, MeasuredPdfBox | null> }> {
  return withBrowserRetry(() => renderWithBoxesOnce(html, selectors, options));
}

async function renderWithBoxesOnce(
  html: string,
  selectors: readonly string[],
  options: RenderOptions,
): Promise<{ pdf: Uint8Array; boxes: Record<string, MeasuredPdfBox | null> }> {
  await acquire();
  try {
    const browserPromise = getBrowser();
    const browser = await browserPromise;
    const context = await openContext(browser, browserPromise);
    let timedOut = false;
    try {
      const renderWork = (async () => {
        const page = await context.newPage();
        page.setDefaultTimeout(RENDER_TIMEOUT_MS);
        await page.route("**/*", (route) => (route.request().url().startsWith("data:") ? route.continue() : route.abort()));
        const margin = options.margin ?? { top: 20, right: 18, bottom: 20, left: 18 };
        const [shortSide, longSide] = (options.format ?? "A4") === "A3" ? [297, 420] : [210, 297];
        const [width, height] = options.landscape ? [longSide, shortSide] : [shortSide, longSide];
        await page.setContent(html, { waitUntil: "load" });
        await page.evaluate(() => document.fonts.ready.then(() => undefined));

        const headerFooter = !!(options.headerTemplate || options.footerTemplate);
        const pdfOptions = {
          width: `${width}mm`,
          height: `${height}mm`,
          printBackground: true,
          preferCSSPageSize: options.preferCSSPageSize ?? false,
          displayHeaderFooter: headerFooter,
          headerTemplate: options.headerTemplate ?? "<span></span>",
          footerTemplate: options.footerTemplate ?? "<span></span>",
          margin: { top: `${margin.top}mm`, right: `${margin.right}mm`, bottom: `${margin.bottom}mm`, left: `${margin.left}mm` },
          outline: false,
        };

        // 1. Sauberes, unverändertes Ziel-PDF (tagged, ohne Mess-Marker).
        const bytes = await page.pdf({ ...pdfOptions, tagged: true });
        const pt = (mm: number) => Math.round((mm * 72 / 25.4) * 100) / 100;
        const exactSize: [number, number] | undefined = options.preferCSSPageSize ? undefined : [pt(width), pt(height)];
        const pdf = await withMetadata(new Uint8Array(bytes), options.metadata, exactSize);

        if (!selectors.length) return { pdf, boxes: {} };

        // 2. Layout-neutrale Link-Marker (position: absolute; inset: 0) injizieren
        // und die tatsächlich paginierten PDF-Rechtecke direkt aus Chromium lesen.
        await page.evaluate(
          ({ list, prefix }: { list: readonly string[]; prefix: string }) => {
            list.forEach((selector, index) => {
              const el = document.querySelector<HTMLElement>(selector);
              if (!el) return;
              if (getComputedStyle(el).position === "static") el.style.position = "relative";
              const anchor = document.createElement("a");
              anchor.href = `${prefix}${index}`;
              anchor.textContent = "\u00A0";
              anchor.style.cssText =
                "position:absolute;inset:0;display:block;width:100%;height:100%;margin:0;padding:0;border:0;box-sizing:border-box;text-decoration:none;color:transparent;font-size:1px;line-height:1;overflow:hidden;";
              el.appendChild(anchor);
            });
          },
          { list: selectors, prefix: MEASURE_URI_PREFIX },
        );

        const measureBytes = await page.pdf({ ...pdfOptions, tagged: false });
        const measureDoc = await PDFDocument.load(measureBytes, { updateMetadata: false });
        const boxes = extractMeasuredBoxes(measureDoc, selectors, exactSize);
        return { pdf, boxes };
      })();
      return await withDeadline(renderWork, RENDER_TIMEOUT_MS, "PDF-Rendering").catch((error) => {
        if (error instanceof Error && error.message.includes("Zeitlimit")) timedOut = true;
        else if (browserGone(browser, browserPromise, error)) throw new BrowserLost(error);
        throw error;
      });
    } finally {
      await closeContextSafely(browserPromise, browser, context, timedOut);
    }
  } finally {
    release();
  }
}

/** Rendert ein vollständiges HTML-Dokument zu PDF-Bytes. */
export function renderPdf(html: string, options: RenderOptions = {}): Promise<Uint8Array> {
  return withBrowserRetry(() => renderOnce(html, options));
}

async function renderOnce(html: string, options: RenderOptions): Promise<Uint8Array> {
  await acquire();
  try {
    const browserPromise = getBrowser();
    const browser = await browserPromise;
    const context = await openContext(browser, browserPromise);
    let timedOut = false;
    try {
      const renderWork = (async () => {
        const page = await context.newPage();
        page.setDefaultTimeout(RENDER_TIMEOUT_MS);
        await page.route("**/*", (route) => (route.request().url().startsWith("data:") ? route.continue() : route.abort()));
        await page.setContent(html, { waitUntil: "load" });
        await page.evaluate(() => document.fonts.ready.then(() => undefined));
        const margin = options.margin ?? { top: 20, right: 18, bottom: 20, left: 18 };
        const headerFooter = !!(options.headerTemplate || options.footerTemplate);
        // Exakte ISO-Maße statt Chromiums gerundeter Formatgrößen.
        const [shortSide, longSide] = (options.format ?? "A4") === "A3" ? [297, 420] : [210, 297];
        const [width, height] = options.landscape ? [longSide, shortSide] : [shortSide, longSide];
        const bytes = await page.pdf({
          width: `${width}mm`,
          height: `${height}mm`,
          printBackground: true,
          preferCSSPageSize: options.preferCSSPageSize ?? false,
          displayHeaderFooter: headerFooter,
          headerTemplate: options.headerTemplate ?? "<span></span>",
          footerTemplate: options.footerTemplate ?? "<span></span>",
          margin: { top: `${margin.top}mm`, right: `${margin.right}mm`, bottom: `${margin.bottom}mm`, left: `${margin.left}mm` },
          tagged: true,
          outline: false,
        });
        const pt = (mm: number) => Math.round((mm * 72 / 25.4) * 100) / 100;
        return await withMetadata(new Uint8Array(bytes), options.metadata, options.preferCSSPageSize ? undefined : [pt(width), pt(height)]);
      })();
      return await withDeadline(renderWork, RENDER_TIMEOUT_MS, "PDF-Rendering").catch((error) => {
        if (error instanceof Error && error.message.includes("Zeitlimit")) timedOut = true;
        else if (browserGone(browser, browserPromise, error)) throw new BrowserLost(error);
        throw error;
      });
    } finally {
      await closeContextSafely(browserPromise, browser, context, timedOut);
    }
  } finally {
    release();
  }
}

/**
 * Führt `primary` (Chromium) aus und fällt bei fehlendem Chromium auf den
 * bisherigen pdf-lib-Generator zurück. Inhaltliche Fehler werden nicht
 * verschluckt.
 */
export async function withPdfFallback<T>(primary: () => Promise<T>, fallback: () => Promise<T>, label: string): Promise<T> {
  if (process.env.PDF_RENDERER === "legacy") return fallback();
  try {
    return await primary();
  } catch (error) {
    if (!isRendererUnavailable(error)) throw error;
    console.warn(`[pdf] ${label}: ${error.message} — verwende pdf-lib-Fallback.`);
    return fallback();
  }
}
