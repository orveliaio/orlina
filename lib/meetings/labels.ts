// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
// Bewusst ohne zod: Dieses Modul landet auch im Browser. Die Prüfschemas stehen in validation.ts.
export const meetingStates = { planning: "In Planung", invited: "Eingeladen", held: "Durchgeführt", closed: "Abgeschlossen (Protokoll veröffentlicht)" };
export const topicStates = { proposed: "Vorgeschlagen", scheduled: "Eingeplant", treated: "Behandelt", deferred: "Vertagt", withdrawn: "Zurückgezogen" };
export const topicKinds = { information: "Information", discussion: "Beratung", decision: "Entscheidung" };
