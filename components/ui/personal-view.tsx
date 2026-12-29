// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
"use client";

import { useLayoutEffect, useSyncExternalStore } from "react";

const HIDDEN_STYLE = "personal-view-hidden";
const never = () => () => {};

/**
 * Läuft beim Laden einer ganzen Seite, bevor React startet. Der Server kennt nur die Standardansicht; weicht die im
 * Browser gespeicherte davon ab, bleibt der Bereich bis zum Einlesen unsichtbar, statt sichtbar umzuspringen.
 */
const hideBeforePaint = (stored: [key: string, standard: string][]) =>
  `try{if(${JSON.stringify(stored).replace(/</g, "\\u003c")}.some(function(e){var v=localStorage.getItem(e[0]);return v!==null&&v!==e[1]})){var s=document.createElement("style");s.id="${HIDDEN_STYLE}";s.textContent="[data-personal-view]{visibility:hidden}";document.head.append(s)}}catch(e){}`;

/**
 * Für Tabellen und Listen, deren persönliche Ansicht nur im Browser liegt. Der betroffene Bereich trägt
 * `data-personal-view`, das zurückgegebene Element steht davor. Die gespeicherte Ansicht selbst liest die
 * Komponente in einem eigenen `useLayoutEffect` ein, also ebenfalls vor dem ersten Zeichnen.
 */
export function usePersonalViewGuard(stored: [key: string, standard: string][]) {
  useLayoutEffect(() => document.getElementById(HIDDEN_STYLE)?.remove(), []);
  // Nur im ausgelieferten HTML; im Browser erzeugte Skripte führt React nicht aus.
  const hydrating = useSyncExternalStore(never, () => false, () => true);
  return hydrating ? <script hidden dangerouslySetInnerHTML={{ __html: hideBeforePaint(stored) }} /> : null;
}
