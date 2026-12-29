// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { processState } from "@/lib/process-state";

const MAX_PARALLEL = 2, TIMEOUT_MS = 15_000, IDLE_MS = 5_000;
/**
 * Unbenutzte Worker bleiben kurz bestehen: Ein Report prüft Hunderte Dateien nacheinander, und jeder
 * neue Worker lädt pdf-lib erneut (rund 40 ms je Datei).
 */
const slots = processState("pdf-guard", () => ({ active: 0, waiting: [] as (() => void)[], idle: new Map<Worker, NodeJS.Timeout>() }));
const { idle } = slots;

function takeWorker(): Worker {
  for (const [worker, timer] of idle) {
    clearTimeout(timer);
    idle.delete(worker);
    worker.ref();
    return worker;
  }
  const worker = new Worker(join(process.cwd(), "scripts/e-invoice-worker.mjs"), { workerData: { mode: "check" }, execArgv: [], env: {}, stdout: true, stderr: true, resourceLimits: { maxOldGenerationSizeMb: 512, maxYoungGenerationSizeMb: 32 } });
  worker.stdout.resume();
  worker.stderr.resume();
  worker.on("error", () => undefined); // ohne Listener beendete ein Fehler im Leerlauf den Serverprozess
  worker.on("exit", () => { clearTimeout(idle.get(worker)); idle.delete(worker); });
  return worker;
}
function parkWorker(worker: Worker) {
  worker.unref();
  const timer = setTimeout(() => { idle.delete(worker); void worker.terminate(); }, IDLE_MS);
  timer.unref();
  idle.set(worker, timer);
}

export class PdfLimitError extends Error {
  constructor() {
    super("Die PDF-Datei ist zu umfangreich und kann hier nicht verarbeitet werden. Bitte lade sie herunter und öffne sie in einem PDF-Programm.");
    this.name = "PdfLimitError";
  }
}

/**
 * Vor `PDFDocument.load` für jede fremde Datei aufrufen: Wenige hundert Kilobyte können sich dort auf
 * Gigabytes aufblähen oder über verschachtelte Seiten- und Feldlisten minutenlang rechnen lassen und so den
 * Serverprozess blockieren. Der Worker lädt jede Datei probeweise mit Zeit-, Entpack- und Baumgrenze.
 * Beschädigte Dateien gelten hier als zulässig und scheitern erst beim Laden.
 */
export async function assertPdfWithinLimits(bytes: Uint8Array): Promise<void> {
  // Ein frei werdender Platz geht direkt an den nächsten Wartenden über (der Zähler bleibt dann gleich).
  if (slots.active >= MAX_PARALLEL) await new Promise<void>((resolve) => slots.waiting.push(resolve));
  else slots.active++;
  let within = false;
  try {
    const worker = takeWorker();
    within = await new Promise<boolean>((resolve) => {
      const settle = (ok: boolean) => {
        clearTimeout(timer);
        worker.off("message", answered).off("error", failed).off("exit", failed);
        resolve(ok);
      };
      const answered = (message: boolean | null) => settle(message === true), failed = () => settle(false);
      const timer = setTimeout(failed, TIMEOUT_MS);
      worker.on("message", answered).on("error", failed).on("exit", failed);
      worker.postMessage(bytes);
    });
    // Nach einer Grenzüberschreitung ist der Speicher des Workers belegt oder er arbeitet noch: verwerfen.
    if (within) parkWorker(worker); else await worker.terminate().catch(() => undefined);
  } finally {
    const next = slots.waiting.shift();
    if (next) next(); else slots.active--;
  }
  if (!within) throw new PdfLimitError();
}
