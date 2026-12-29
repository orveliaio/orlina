// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

/** So lange gilt eine Seite nach `beforeunload` als im Wechsel; bei einem Download bleibt sie danach bestehen. */
export const PAGE_LEAVE_MS = 30_000;

/**
 * Safari bricht laufende Anfragen ab, sobald ein Seitenwechsel beginnt. Next.js hält das für einen Netzfehler, lädt
 * ersatzweise die alte Seite neu und verwirft damit den gewünschten Wechsel. Solche Abbrüche werden deshalb nicht
 * gemeldet, sondern später wiederholt: Beim Wechsel gibt es die Seite dann nicht mehr, bei einem Download geht es weiter.
 */
export async function retryWhileLeaving<T>(run: (attempt: number) => Promise<T>, leaving: () => boolean, wait: () => Promise<void> = () => new Promise((resolve) => setTimeout(resolve, 3000))): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try { return await run(attempt); }
    catch (error) {
      if (!leaving()) throw error;
      await wait();
    }
  }
}
