// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

/**
 * Bereinigung freier Nutzertexte an der EINGANGSGRENZE.
 *
 * Zweck ist, dass nichts in die Datenbank gelangt, was später Ausgabewege
 * sprengt. Konkret sind das zwei Klassen von Zeichen:
 *
 *  - **NUL (U+0000)** — PostgreSQL lehnt es in `text` ab. Es ist kein
 *    Whitespace, überlebt also `trim()` und eine `min(1)`-Prüfung; der Insert
 *    wirft erst ganz am Ende.
 *  - **TAB, CR und übrige C0-Steuerzeichen** — der WinAnsi-Encoder von
 *    `pdf-lib` kann sie nicht darstellen und wirft beim Zeichnen. Ein
 *    Tabulator aus einer kopierten Tabelle reichte, um die
 *    Eingangsbestätigung dauerhaft auf HTTP 500 zu legen.
 *
 * Die PDF-Erzeugung entschärft dieselben Zeichen zwar inzwischen ebenfalls
 * (`winAnsiSafe`), aber Reparatur an der Ausgabe ersetzt keine saubere
 * Eingabe: Der Titel einer Karte soll auch in der Weboberfläche und im Export
 * keinen Tabulator enthalten.
 *
 * Alle Zeichenklassen stehen bewusst als Escape-Sequenz statt als literales
 * Steuerzeichen im Quelltext — literale Steuerzeichen sind unsichtbar und
 * gehen bei Copy&Paste oder durch einen Formatter verloren.
 */

/** Zero-Width-Zeichen, die optisch leer sind, aber `trim()` überleben. */
const ZERO_WIDTH = /[\u200B-\u200D\u2060\uFEFF]/g;

/** In XML unzulässig (U+FFFE/U+FFFF, halbe Surrogatpaare): Excel und Word melden sonst eine beschädigte Datei. */
const NOT_XML = /[\uFFFE\uFFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/**
 * Ob PostgreSQL den Text speichern kann: NUL lehnt es überall ab, halbe Surrogatpaare in `jsonb`. Für Eingaben,
 * die unverändert in eine JSON-Spalte wandern (Einstellungen), statt sie erst beim Speichern scheitern zu lassen.
 */
export function isStorableText(raw: string): boolean {
  return !/\u0000|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(raw);
}

/**
 * Einzeiliger Text (Titel, Namen): Alle Whitespace-Folgen — auch Umbrüche und
 * Tabulatoren — werden zu einem einfachen Leerzeichen zusammengezogen, danach
 * getrimmt. Zero-Width-Zeichen fallen weg, damit ein Name, der nur aus ihnen
 * besteht, als leer gilt.
 */
export function sanitizeSingleLine(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return (
    raw
      .replace(ZERO_WIDTH, "")
      .replace(NOT_XML, "")
      // C0 ohne TAB/LF/CR — die drei erledigt die \s-Zusammenfassung darunter.
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
      .replace(/\s+/g, " ")
      .trim()
  );
}

/**
 * Mehrzeiliger Freitext (Feedback): Zeilenenden werden auf `\n` vereinheitlicht
 * und außen getrimmt. INNERE Umbrüche und Leerzeichen bleiben erhalten — sie
 * sind Inhalt (Listen, Absätze), und ein geänderter Absatz muss zu einem
 * anderen Idempotenz-Fingerprint führen.
 *
 * Tabulatoren werden zu einem Leerzeichen, übrige Steuerzeichen entfallen.
 */
export function sanitizeMultiLine(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return (
    raw
      .replace(/\r\n?/g, "\n")
      .replace(/\t/g, " ")
      .replace(ZERO_WIDTH, "")
      .replace(NOT_XML, "")
      // C0 ohne LF — TAB und CR sind oben bereits ersetzt.
      .replace(/[\u0000-\u0009\u000B-\u001F\u007F]/g, "")
      .trim()
  );
}

/**
 * Begrenzt die Umbrüche öffentlicher Freitexte für erzeugte PDFs: Jeder Umbruch belegt dort eine
 * ganze Zeile, wenige Kilobyte ergäben sonst hunderte Seiten. Mehr als eine Leerzeile am Stück
 * entfällt; ab `max` Umbrüchen läuft der Text als Fließtext weiter. Es geht kein Text verloren.
 */
export function limitLineBreaks(text: string, max: number): string {
  let breaks = -1; // vor der ersten Zeile steht kein Umbruch
  return text
    .split(/\r\n|[\n\r\u0085\u2028\u2029]/)
    .filter((line, index, lines) => line.trim() || (index > 0 && lines[index - 1].trim()))
    .reduce((result, line) => result + (++breaks <= max ? "\n" : " ") + line, "")
    .slice(1);
}
