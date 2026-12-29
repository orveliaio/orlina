// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

import { startTrashScheduler } from "@/lib/trash";
import { startApplicationPortalScheduler } from "@/lib/application-portal/scheduler";
import { startMcpCredentialSweeper } from "@/lib/mcp-oauth";
import { mkdir, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { env } from "@/lib/env";
import {
  ensureCardChangeTrigger,
  ensureInventoryChangeTrigger,
} from "@/lib/realtime";
import { startEmailWorker } from "@/lib/email";
import { startDoneArchiveScheduler } from "@/lib/done-archive";
import { startArchiveRetryScheduler } from "@/lib/archive";
import { startIdempotencySweeper } from "@/lib/public-api-idempotency";
import { isPublicHost } from "@/lib/url-guard";

let done = false;

/**
 * Verhindert, dass die Build-Platzhalter-Secrets versehentlich produktiv
 * verwendet werden (läuft nur beim Serverstart, nicht beim Build).
 */
function assertNoPlaceholderSecrets(): void {
  if (/^0+$/.test(env.ENCRYPTION_KEY)) {
    throw new Error(
      "ENCRYPTION_KEY ist nur Nullen (Build-Platzhalter). Bitte echten Schlüssel in .env setzen: openssl rand -hex 32",
    );
  }
  if (env.AUTH_SECRET.startsWith("build-time-placeholder")) {
    throw new Error(
      "AUTH_SECRET ist noch der Build-Platzhalter. Bitte echten Wert in .env setzen: openssl rand -base64 48",
    );
  }
  if (env.AUTH_SECRET.includes("bitte-aendern")) {
    throw new Error(
      "AUTH_SECRET ist noch der .env.example-Platzhalter. Bitte echten Wert setzen: openssl rand -base64 48",
    );
  }
}

/**
 * In Produktion müssen die SSO-Endpunkte über TLS laufen: Über sie gehen
 * Auth-Code, `client_secret` und Access-/ID-Tokens. http zu einem ÖFFENTLICHEN
 * Host würde diese im Klartext über das Internet schicken. http zu lokalen/
 * privaten Hosts (localhost, host.docker.internal, interne Service-Namen,
 * private IPs) bleibt erlaubt — vertrauenswürdiges Netz, analog DB ohne TLS.
 */
function assertSecureSsoInProduction(): void {
  if (process.env.NODE_ENV !== "production") return;
  const isLocalOrPrivate = (hostname: string): boolean =>
    hostname === "host.docker.internal" || !isPublicHost(hostname);
  const check = (label: string, raw: string | undefined): void => {
    if (!raw) return;
    let u: URL;
    try {
      u = new URL(raw);
    } catch {
      return; // ungültige URL fängt die env-Validierung separat ab
    }
    if (u.protocol === "http:" && !isLocalOrPrivate(u.hostname)) {
      throw new Error(
        `${label} nutzt http zu einem öffentlichen Host (${u.hostname}). In Produktion müssen SSO-Endpunkte https sein — sonst gehen Auth-Code, client_secret und Tokens im Klartext über das Internet.`,
      );
    }
  };
  check("OIDC_ISSUER", env.OIDC_ISSUER);
  check("OIDC_INTERNAL_ISSUER", env.OIDC_INTERNAL_ISSUER);
}

/**
 * Ohne Schreibrecht auf den Uploadordner scheitert jeder Upload, während sonst alles läuft. Das passiert
 * leicht, wenn Docker den Ordner beim ersten Start selbst (als root) anlegt. Kein Abbruch: Lesen geht weiter.
 */
export async function checkUploadsWritable(folder = env.UPLOAD_DIR): Promise<boolean> {
  const probe = join(folder, `.schreibtest-${process.pid}`);
  try {
    await mkdir(folder, { recursive: true });
    await writeFile(probe, "");
    await unlink(probe);
    return true;
  } catch (error) {
    console.error(`[bootstrap] Der Uploadordner ist nicht beschreibbar (${(error as NodeJS.ErrnoException).code ?? "Fehler"}). Hochladen ist so nicht möglich. Bitte die Ordnerrechte prüfen (README, „Erststart“).`);
    return false;
  }
}

const DB_WAIT_MS = 120_000, DB_RETRY_MS = 2_000;
const UNREACHABLE = new Set(["ECONNREFUSED", "ECONNRESET", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH", "ETIMEDOUT", "EPIPE",
  "57P03" /* cannot_connect_now: PostgreSQL startet noch */, "57P01", "08001", "08006"]);
function databaseUnreachable(error: unknown): boolean {
  for (let cause = error; cause instanceof Error; cause = cause.cause) {
    if (UNREACHABLE.has(String((cause as { code?: unknown }).code)) || /timeout|terminated unexpectedly/i.test(cause.message)) return true;
    if (cause instanceof AggregateError && cause.errors.some(databaseUnreachable)) return true;
  }
  return false;
}

/**
 * Nach einem Neustart des Rechners oder von Docker starten App und Datenbank gleichzeitig
 * (`depends_on` gilt nur für `docker compose up`). Die App wartet deshalb auf die Datenbank.
 */
export async function waitForDatabase(limitMs = DB_WAIT_MS, retryMs = DB_RETRY_MS): Promise<void> {
  const deadline = Date.now() + limitMs;
  for (let attempt = 1; ; attempt++) {
    try { await db.execute(sql`select 1`); return; }
    catch (error) {
      if (!databaseUnreachable(error) || Date.now() + retryMs > deadline) throw error;
      if (attempt === 1) console.warn("[bootstrap] Datenbank noch nicht erreichbar, warte …");
      await new Promise((resolve) => setTimeout(resolve, retryMs));
    }
  }
}

/**
 * Next.js merkt sich einen gescheiterten Start und beantwortete danach jede Anfrage dauerhaft mit
 * Fehler 500. Der Prozess endet deshalb, damit ihn die Neustartregel des Containers neu startet.
 */
export async function runStartupBootstrapOrExit(): Promise<void> {
  try { await runStartupBootstrap(); }
  catch (error) {
    console.error("[bootstrap] Start fehlgeschlagen, der Prozess wird beendet:", error);
    process.exit(1);
  }
}

/**
 * Beim Produktions-Start werden NUR die Drizzle-Migrationen angewendet (Schema).
 * Es werden bewusst KEINE Stammdaten automatisch angelegt — eine neue Instanz
 * startet mit leerer Datenbank: keine Standorte, keine Prioritäten, keine
 * Templates, keine Konten.
 *
 * Startwerte sind optional und werden nur auf ausdrückliche Anweisung erzeugt:
 *   npm run db:seed     (4 Standorte, Prioritäten, Board-Template „Antragsboard")
 *   npm run db:setup    (= db:migrate + db:seed)
 *
 * Nutzerkonten kommen via SSO (JIT-Provisioning beim Login); der in ADMIN_USER
 * konfigurierte Benutzer wird beim ersten Login automatisch Admin.
 */
export async function runStartupBootstrap(): Promise<void> {
  if (done) return;
  done = true;

  assertNoPlaceholderSecrets();
  assertSecureSsoInProduction();
  await checkUploadsWritable();
  await waitForDatabase();
  await migrate(db, { migrationsFolder: join(process.cwd(), "drizzle") });
  // Realtime: NOTIFY-Trigger auf `cards` + Inventar sicherstellen (idempotent).
  await ensureCardChangeTrigger();
  await ensureInventoryChangeTrigger();
  // Done-Spalten-Archivierung: Minuten-Scheduler starten.
  startDoneArchiveScheduler();
  startEmailWorker();
  // Durable Nextcloud outbox: recover interrupted/skipped calls and failed uploads.
  startArchiveRetryScheduler();
  // Idempotenz-Schlüssel der öffentlichen API nach Ablauf der Frist entfernen.
  startIdempotencySweeper();
  startMcpCredentialSweeper();
  startTrashScheduler();
  startApplicationPortalScheduler();
  console.log("[bootstrap] Migrationen angewendet (kein Auto-Seed).");
}
