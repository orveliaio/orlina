// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

import localFont from "next/font/local";

/**
 * Selbst gehostete Hausschrift: IBM Plex Sans (SIL OFL 1.1, app/fonts/).
 *
 * Über next/font, damit die vier Grundschnitte schon mit dem HTML angefordert
 * werden. Als gewöhnliches @font-face erschien jede Seite zuerst in der
 * Systemschrift und brach beim Wechsel neu um. Die Ersatzschrift für langsame
 * erste Besuche steht in app/globals.css: next/font passt nur den Normalschnitt
 * an, fette Texte wären dort weiterhin anders breit.
 */
const plex = localFont({
  src: [
    { path: "./fonts/ibm-plex-sans-latin-400-normal.woff2", weight: "400", style: "normal" },
    { path: "./fonts/ibm-plex-sans-latin-500-normal.woff2", weight: "500", style: "normal" },
    { path: "./fonts/ibm-plex-sans-latin-600-normal.woff2", weight: "600", style: "normal" },
    { path: "./fonts/ibm-plex-sans-latin-700-normal.woff2", weight: "700", style: "normal" },
  ],
  display: "swap",
  variable: "--font-plex",
  adjustFontFallback: false,
  declarations: [{ prop: "unicode-range", value: "U+0000-00FF, U+0131, U+0152-0153, U+02BB-02BC, U+02C6, U+02DA, U+02DC, U+0304, U+0308, U+0329, U+2000-206F, U+20AC, U+2122, U+2191, U+2193, U+2212, U+2215, U+FEFF, U+FFFD" }],
});

/** Erweiterte lateinische Zeichen (z. B. polnische Namen); nur bei Bedarf geladen. */
const plexExtended = localFont({
  src: [
    { path: "./fonts/ibm-plex-sans-latin-ext-400-normal.woff2", weight: "400", style: "normal" },
    { path: "./fonts/ibm-plex-sans-latin-ext-500-normal.woff2", weight: "500", style: "normal" },
    { path: "./fonts/ibm-plex-sans-latin-ext-600-normal.woff2", weight: "600", style: "normal" },
    { path: "./fonts/ibm-plex-sans-latin-ext-700-normal.woff2", weight: "700", style: "normal" },
  ],
  display: "swap",
  variable: "--font-plex-ext",
  preload: false,
  adjustFontFallback: false,
  declarations: [{ prop: "unicode-range", value: "U+0100-02BA, U+02BD-02C5, U+02C7-02CC, U+02CE-02D7, U+02DD-02FF, U+0304, U+0308, U+0329, U+1D00-1DBF, U+1E00-1E9F, U+1EF2-1EFF, U+2020, U+20A0-20AB, U+20AD-20C0, U+2113, U+2C60-2C7F, U+A720-A7FF" }],
});

/** CSS-Variablen `--font-plex` und `--font-plex-ext` für `--font-sans` (app/globals.css). */
export const fontVariables = `${plex.variable} ${plexExtended.variable}`;
