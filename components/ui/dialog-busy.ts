// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
"use client";
import { createContext, useContext, useEffect } from "react";

/** Vom `Modal` bereitgestellt: +1 beim Start, −1 am Ende einer laufenden Aktion in seinem Inhalt. */
export const DialogBusyContext = createContext<((change: 1 | -1) => void) | null>(null);

/** Hält den umgebenden Dialog offen, solange `pending` gilt; sonst ginge die Fehlermeldung samt Eingabe verloren. */
export function useDialogBusy(pending: boolean) {
  const report = useContext(DialogBusyContext);
  useEffect(() => {
    if (!pending || !report) return;
    report(1);
    return () => report(-1);
  }, [pending, report]);
}
