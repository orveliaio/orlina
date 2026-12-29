// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
"use client";
import { KeyboardSensor, PointerSensor, useSensor, useSensors, type Announcements } from "@dnd-kit/core";
import { sortableKeyboardCoordinates } from "@dnd-kit/sortable";

/** Sortieren am Griff: Zeiger ab 6 px Weg, Tastatur mit Leertaste und Pfeiltasten. */
export function useSortSensors() {
  return useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
}

export const SORT_INSTRUCTIONS = {
  draggable: "Drücke die Leertaste zum Aufnehmen, die Pfeiltasten zum Verschieben und erneut die Leertaste zum Ablegen. Mit Escape abbrechen.",
};

const announcements: Announcements = {
  onDragStart: () => "Eintrag aufgenommen.",
  onDragOver: ({ over }) => (over ? "Eintrag verschoben." : "Eintrag außerhalb der Liste."),
  onDragEnd: () => "Eintrag abgelegt.",
  onDragCancel: () => "Verschieben abgebrochen.",
};

/** Deutsche Ansagen für Bildschirmleser statt der englischen Vorgaben von dnd-kit. */
export const SORT_ACCESSIBILITY = { announcements, screenReaderInstructions: SORT_INSTRUCTIONS };
