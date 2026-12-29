// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

/**
 * Überträgt eine Korrektur aus React 19.3 (facebook/react#35494) auf das in Next.js 15.5
 * enthaltene React: Trifft ein Teil der Seite genau in dem Moment ein, in dem React beim
 * Hydrieren darauf wartet, beginnt es das umgebende Element noch einmal, ohne die Position
 * im HTML zurückzusetzen. Es vergleicht das Element dann mit seinem eigenen ersten Kind,
 * meldet Fehler 418 und baut die ganze Seite sichtbar neu auf (Flackern, verlorene Eingaben).
 *
 * Der eingesetzte Text entspricht `replaySuspendedUnitOfWork` in react-dom 19.3.1. Enthält das
 * React einer neueren Next.js-Version die Korrektur, entfällt dieser Schritt samt Eintrag in
 * next.config.mjs. Prüfung: tests/react-hydration-patch.test.ts.
 */
const BROKEN = /(case 5:\s*resetHooksOnUnwind\(next\);)(\s*default:\s*unwindInterruptedWork\(current, next\))/;
const FIX = `
      var fiber = next;
      fiber === hydrationParentFiber &&
        (isHydrating
          ? (popToNextHostParent(fiber),
            5 === fiber.tag &&
              null != fiber.stateNode &&
              (nextHydratableInstance = fiber.stateNode))
          : (popToNextHostParent(fiber), (isHydrating = !0)));`;

module.exports = function (source) {
  if (!BROKEN.test(source)) {
    console.warn("react-hydration-replay-loader: Stelle in react-dom nicht gefunden. Bitte prüfen, ob dieses Next.js die Korrektur schon enthält, und den Schritt dann entfernen.");
    return source;
  }
  return source.replace(BROKEN, (_match, before, after) => before + FIX + after);
};
