// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

import {subscribeAppChanges} from "@/lib/app-realtime";
import type { LiveChange } from "@/lib/live-topics";
import { processState } from "@/lib/process-state";
import {
  subscribeCardChanges,
  subscribeInventoryChanges,
  type CardChange,
  type InventoryChange,
} from "@/lib/realtime";

// Globale Obergrenze gleichzeitiger SSE-Streams je App-Instanz — Backstop,
// damit ein einzelner Client nicht beliebig viele Dauerverbindungen
// (je Heartbeat-Interval + Listener) offenhalten und Ressourcen erschöpfen kann.
// Öffentliche und angemeldete Streams zählen getrennt: Anonyme Besucher dürfen die
// Live-Aktualisierung des internen Bereichs nicht abschalten können. Der Anteil je
// Client ist großzügig, weil sich viele Personen eine Adresse teilen (Campus-NAT).
const MAX_SSE_CONNECTIONS = 500;
const MAX_PUBLIC_SSE_PER_CLIENT = 100;
const MAX_INTERNAL_SSE_PER_USER = 20;
const { active, publicClients, internalClients } = processState("sse", () => ({
  active: { public: 0, internal: 0 },
  publicClients: new Map<string, number>(),
  internalClients: new Map<string, number>(),
}));

/**
 * Baut eine Server-Sent-Events-Response, die bei jeder passenden Karten-
 * Änderung ein `data: change` sendet. `match` filtert die Notifications
 * (z. B. auf eine Board-ID oder ein Token). Heartbeats halten die Verbindung
 * durch Proxies offen; `X-Accel-Buffering: no` deaktiviert nginx-Pufferung.
 */
function changeSSE<T>(
  signal: AbortSignal,
  subscribe: (cb: (c: T) => void) => () => void,
  match: (c: T) => boolean,
  authorize?: () => Promise<boolean>,
  client = "",
  group: "public" | "internal" = authorize ? "internal" : "public",
  /** Grobe Bereiche statt des festen „change“; bis zum Senden gesammelt. */
  areas?: (c: T) => LiveChange[],
): Response {
  const clientMap = group === "public" ? publicClients : internalClients;
  const perClientLimit = group === "public" ? MAX_PUBLIC_SSE_PER_CLIENT : MAX_INTERNAL_SSE_PER_USER;
  const ofClient = client ? (clientMap.get(client) ?? 0) : 0;
  if (active[group] >= MAX_SSE_CONNECTIONS || (client && ofClient >= perClientLimit)) {
    return new Response("Zu viele gleichzeitige Live-Verbindungen.", {
      status: 503,
      headers: { "Retry-After": "30" },
    });
  }
  active[group]++;
  if (client) clientMap.set(client, ofClient + 1);

  const encoder = new TextEncoder();
  let released = false;
  let unsub: () => void = () => {};
  let heartbeat: ReturnType<typeof setInterval> | null = null;
  let flushTimer: ReturnType<typeof setTimeout> | null = null;

  // Genau einmal aufräumen (Counter, Heartbeat, Coalescing-Timer, Subscription).
  const release = () => {
    if (released) return;
    released = true;
    active[group]--;
    if (client) {
      const left = (clientMap.get(client) ?? 1) - 1;
      if (left > 0) clientMap.set(client, left);
      else clientMap.delete(client);
    }
    if (heartbeat) clearInterval(heartbeat);
    if (flushTimer) clearTimeout(flushTimer);
    unsub();
  };

  const stream = new ReadableStream({
    start(controller) {
      const send = (s: string) => {
        if (released) return;
        try {
          controller.enqueue(encoder.encode(s));
        } catch {
          release();
        }
      };
      const close = () => {
        release();
        try {
          controller.close();
        } catch {
          /* bereits geschlossen */
        }
      };

      send("retry: 5000\n\n");
      send(": connected\n\n");
      // FOR-EACH-ROW-Bursts (z. B. Spalten-Neusortierung mit 100 Karten) pro Stream
      // auf eine laufende authorize()-Prüfung bündeln, damit der DB-Pool nicht erschöpft wird.
      let inFlight = false;
      let pendingChange = false;
      let pendingPing = false;
      const pendingAreas = new Set<LiveChange>();
      const runChecked = async () => {
        if (released || inFlight) return;
        const payload = pendingChange ? `data: ${areas ? (pendingAreas.has("all") ? "all" : [...pendingAreas].join(",")) : "change"}\n\n` : pendingPing ? ": ping\n\n" : null;
        if (!payload) return;
        if (pendingChange) { pendingChange = false; pendingPing = false; pendingAreas.clear(); }
        else pendingPing = false;
        inFlight = true;
        try {
          if (authorize && !(await authorize())) { close(); return; }
          send(payload);
        } catch {
          close();
          return;
        } finally {
          inFlight = false;
        }
        if (!released && (pendingChange || pendingPing) && !flushTimer) {
          flushTimer = setTimeout(() => { flushTimer = null; void runChecked(); }, 75);
        }
      };
      unsub = subscribe((c) => {
        if ((c as { resync?: true } | undefined)?.resync || match(c)) {
          pendingChange = true;
          for (const area of areas?.(c) ?? []) pendingAreas.add(area);
          if (!flushTimer && !inFlight) {
            flushTimer = setTimeout(() => { flushTimer = null; void runChecked(); }, 75);
          }
        }
      });
      heartbeat = setInterval(() => {
        pendingPing = true;
        if (!flushTimer && !inFlight) void runChecked();
      }, 25000);
      signal.addEventListener("abort", close, {once:true});
      if(signal.aborted)close();
    },
    cancel() {
      release();
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "private, no-store, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}

/**
 * Von jeder Stream-Route zu exportieren: Ohne eigenes HEAD ruft Next.js GET auf und
 * bricht den nie gelesenen Stream nicht ab; sein Platz bliebe bis zum Neustart belegt.
 */
export function HEAD(): Response {
  return new Response(null, { status: 405, headers: { Allow: "GET" } });
}

/** SSE der Karten-Änderungen, gefiltert über `match` (Board-/Karten- bzw. Vorgangs-ID). */
export function cardChangeSSE(
  signal: AbortSignal,
  match: (c: CardChange) => boolean,
  authorize?: () => Promise<boolean>,
  client?: string,
  group?: "public" | "internal",
): Response {
  return changeSSE(signal, subscribeCardChanges, match, authorize, client, group);
}

/** SSE der Inventar-Änderungen, gefiltert über `match` (Board-/Karten- bzw. Vorgangs-ID). */
export function inventoryChangeSSE(
  signal: AbortSignal,
  match: (c: InventoryChange) => boolean,
  authorize?: () => Promise<boolean>,
  client?: string,
  group?: "public" | "internal",
): Response {
  return changeSSE(signal, subscribeInventoryChanges, match, authorize, client, group);
}

/** Kombiniertes SSE für die öffentliche Leih-Statusseite (Inventar-Events + Spaltenwechsel der Tracking-Karte). */
export function inventoryLoanChangeSSE(
  signal: AbortSignal,
  loanId: number,
  cardId: number | null,
  authorize: () => Promise<boolean>,
  client?: string,
): Response {
  return changeSSE<{ kind: "inventory"; value: InventoryChange } | { kind: "card"; value: CardChange }>(
    signal,
    (cb) => {
      const u1 = subscribeInventoryChanges((value) => cb({ kind: "inventory", value }));
      const u2 = cardId != null ? subscribeCardChanges((value) => cb({ kind: "card", value })) : () => {};
      return () => { u1(); u2(); };
    },
    (event) =>
      event.kind === "inventory"
        ? !!event.value.resync || event.value.loanId === loanId
        : !!event.value.resync || event.value.cardId === cardId,
    authorize,
    client,
    "public",
  );
}

/** Authenticated application-wide invalidation; names coarse areas only, never record data. */
export function appChangeSSE(signal:AbortSignal,authorize:()=>Promise<boolean>,client?:string):Response{return changeSSE<LiveChange[]>(signal,subscribeAppChanges,()=>true,authorize,client,"internal",changes=>changes);}
