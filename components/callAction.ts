// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
import { unstable_rethrow } from "next/navigation";
import { isSessionExpired } from "@/lib/auth/session-expired";

export const ACTION_FAILED =
  "Die Aktion konnte nicht ausgeführt werden. Bitte prüfe deine Verbindung und versuche es erneut. Bleibt der Fehler bestehen, lade die Seite neu.";

export const SESSION_EXPIRED_MESSAGE =
  "Deine Anmeldung ist abgelaufen oder konnte gerade nicht bestätigt werden. Deine Eingaben sind noch da: Melde dich in einem neuen Tab wieder an und speichere danach hier erneut.";

/** Meldung zu einer abgebrochenen Server Action, für Aufrufe mit eigener Fehlerbehandlung. */
export const actionErrorText = (error: unknown, fallback = ACTION_FAILED) => isSessionExpired(error) ? SESSION_EXPIRED_MESSAGE : fallback;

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
    return { error: actionErrorText(error) };
  }
}
