// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
import { unstable_rethrow } from "next/navigation";

export const ACTION_FAILED =
  "Die Aktion konnte nicht ausgeführt werden. Bitte prüfe deine Verbindung und versuche es erneut. Bleibt der Fehler bestehen, lade die Seite neu.";

/**
 * Ruft eine Server Action auf und macht aus einem Abbruch (Verbindung weg, neue
 * App-Version, Serverfehler) eine normale Fehlermeldung. Ohne das ersetzt die
 * Fehlerseite den ganzen Inhalt samt ungespeicherter Eingaben.
 */
export async function callAction<T>(run: () => Promise<T>): Promise<T | { error: string }> {
  try {
    return await run();
  } catch (error) {
    // redirect()/notFound() laufen ebenfalls über Ausnahmen und müssen weiter wirken.
    unstable_rethrow(error);
    return { error: ACTION_FAILED };
  }
}
