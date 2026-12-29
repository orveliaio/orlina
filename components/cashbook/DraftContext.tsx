// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
"use client";
import { createContext, useContext, useState, useSyncExternalStore } from "react";
const DraftContext = createContext({ dirty: false, setDirty: (_dirty: boolean) => { } });
export function CashbookDraftProvider({ children }: {
    children: React.ReactNode;
}) { const [dirty, setDirty] = useState(false); return <DraftContext.Provider value={{ dirty, setDirty }}>{children}</DraftContext.Provider>; }
export function useCashbookDraft() { return useContext(DraftContext); }

// Fehler der Formularerstellung je Vorgang. Der Entwurf ist dann schon gespeichert: Die Meldung muss den
// Wechsel zum neuen Vorgang bzw. dessen Neuaufbau überstehen und gilt nur für genau diesen Stand.
const formErrors = new Map<number, { revision: number; message: string }>(), listeners = new Set<() => void>();
export function setCashbookFormError(entryId: number, revision: number, message: string) { formErrors.set(entryId, { revision, message }); listeners.forEach(notify => notify()); }
export function useCashbookFormError(entryId: number | null, revision: number) {
    const stored = useSyncExternalStore(notify => { listeners.add(notify); return () => { listeners.delete(notify); }; }, () => entryId == null ? undefined : formErrors.get(entryId), () => undefined);
    return stored?.revision === revision ? stored.message : "";
}
