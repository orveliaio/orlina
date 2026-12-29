// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
"use client";
import { useState } from "react";

/**
 * Formularstand, der neuen Serverständen folgt, solange nichts Eigenes eingetragen ist. Mehrere Formulare
 * einer Einstellungsseite teilen sich die Kassenbuchrevision: Speichert man eines, behalten die anderen
 * ihren Entwurf und erhalten nur die neue Revision. Hat sich dabei der eigene Bereich geändert, bleibt die
 * alte Revision am Entwurf, damit das Speichern den fremden Stand nicht überschreibt.
 */
export function useServerDraft<T>(server: T, revision: number) {
  const key = JSON.stringify(server);
  const [draft, setDraft] = useState({ value: server, base: key, revision, saved: "" });
  const current = JSON.stringify(draft.value);
  if (draft.base !== key || draft.revision !== revision) {
    if (current === draft.base || current === draft.saved) setDraft({ value: server, base: key, revision, saved: "" });
    // Direkt nach dem Speichern weitergetippt: Der neue Serverstand ist der eigene, der Entwurf baut darauf auf.
    else if (draft.saved && (key === draft.saved || revision === draft.revision + 1)) setDraft({ ...draft, base: key, revision, saved: "" });
    else if (draft.base === key) setDraft({ ...draft, revision });
  }
  return {
    value: draft.value,
    revision: draft.revision,
    dirty: current !== key && current !== draft.saved,
    update: (values: Partial<T>) => setDraft((all) => ({ ...all, value: { ...all.value, ...values } })),
    /** Nach erfolgreichem Speichern: Der nächste Serverstand ersetzt den Entwurf (z. B. bereinigte Werte). */
    markSaved: () => setDraft((all) => ({ ...all, saved: current })),
  };
}
