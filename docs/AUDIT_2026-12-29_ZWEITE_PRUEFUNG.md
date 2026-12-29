# Zweite Sicherheits- und Fehlerprüfung ab 29.12.2026

Zweite vollständige Prüfung auf dem Stand nach der [ersten Prüfung](AUDIT_2026-12-29.md) (Commit
`3b9b3a4`). Ablauf und Schweregrade wie dort: alles durchsehen, Befunde mit Datum festhalten,
beheben, erneut prüfen, höchstens zehn Durchgänge. In der letzten Spalte steht der
Regressionstest, sofern es einen gibt; alles andere wurde im Code nachgelesen und in der gebauten
App kontrolliert.

## Durchgang 1

Gefunden und behoben am 29.12.2026.

### Zugriff und Datenabfluss

| Nr. | Schwere | Befund | Behoben (Prüfung) |
| --- | --- | --- | --- |
| A1 | mittel | „Neue Karte“ auf dem Leihboard eines Inventars legte eine Karte ohne Leihvorgang an, die niemand mehr löschen konnte. | Schaltfläche und Server Action sperren das · `tests/audit-second-access-db.test.ts` |
| A2 | mittel | Kontolisten übertrugen IBAN und Finanzzuordnung an jeden Browser, der ein Konto auswählen darf. | Listen enthalten nur ID und Name · `tests/audit-second-access-db.test.ts` |
| A3 | niedrig | Die Antragsübersicht übertrug die Beschlussreferenz, obwohl sie dort bewusst fehlt. | entfernt |
| A4 | niedrig | Vergleichsangebote unterhalb der Schwelle wurden ungeprüft in den Antrag übernommen, z. B. mit unzulässigen Links. | werden beim Einreichen entfernt · `tests/audit-second-access-db.test.ts` |
| A5 | niedrig | Öffentliche API: Die Wiederholung einer erfolgreichen Einreichung scheiterte, sobald Standort oder Umfragebereich inzwischen abgeschaltet war. | die ursprüngliche Antwort kommt wieder · `tests/audit-second-access-db.test.ts` |
| A6 | niedrig | „Original ersetzen“ an einem unterschriebenen Leihvertrag machte ihn zu einer internen Datei; das Einsenden war danach gesperrt. | die Herkunft bleibt erhalten |
| A7 | niedrig | Das öffentliche Inventar zeigte die Gruppe eines Gegenstands auch bei ausgeblendetem Feld. | `tests/audit-second-access-db.test.ts` |

### Kassenbuch, Finanzen und Exporte

| Nr. | Schwere | Befund | Behoben (Prüfung) |
| --- | --- | --- | --- |
| B1 | mittel | Der Buchungsbeleg einer Einnahme sah aus wie eine Auszahlung („Auszahlungsbetrag“, leere IBAN, fehlende Unterschriften). | eigener Aufbau, vorhandene Belege werden einmalig neu erzeugt (Migration 0148) · `tests/audit-second-cashbook-db.test.ts` |
| B2 | mittel | Konto und Jahr eines Kassenbuchs ließen sich ändern, obwohl es zu einem Haushaltsjahr gehört. Das Jahr war danach unvollständig und ließ sich trotzdem abschließen. | gesperrt; Abschluss und Archivierung prüfen die Vollständigkeit · `tests/audit-second-cashbook-db.test.ts` |
| B3 | mittel | Fiel die zweite unterschreibende Person aus, blieb ein vorgelegter Vorgang für immer liegen. Dasselbe galt für Entwürfe ausgeschiedener Personen. | Zurückholen und Übernehmen, beides mit Begründung · `tests/audit-second-cashbook-db.test.ts` |
| B4 | niedrig | Eine doppelt gebuchte Einnahme ließ sich nicht auf 0 € korrigieren. | `tests/audit-second-cashbook-db.test.ts` |
| B5 | niedrig | Excel-Exporte verloren Warnungen und Untertitel, die im PDF stehen. | Blatt „Hinweise“ · `tests/audit-second-cashbook-db.test.ts` |
| B6 | niedrig | „Berechnet nur aus Konto …“ stand auch dort, wo ein Kassenbuch die Ausgaben bestimmt. | Hinweis und Einstellung entfallen dann · `tests/audit-second-cashbook-db.test.ts` |
| B7 | niedrig | Datumsangaben in PDF-Tabellen waren uneinheitlich. | `tests/audit-second-cashbook-db.test.ts` |
| B8 | niedrig | Ein Dateiname mit Semikolon erschien im Beleg als zwei Unterlagen. | `tests/audit-second-cashbook-db.test.ts` |
| B9 | niedrig | Die Sperre eines Kassenbuchs nannte nicht, dass die Archivierung ausgeschaltet ist und deshalb nie fertig wird. | `tests/audit-second-cashbook-db.test.ts` |

### Ausleihe und Betrieb

| Nr. | Schwere | Befund | Behoben (Prüfung) |
| --- | --- | --- | --- |
| C1 | mittel | Eine zurückgezogene oder abgelehnte Leihanfrage ließ sich in „in Ausleihe“ ziehen, ohne dass etwas als verliehen galt. | wird mit Begründung abgewiesen; der Rückzug steht im Kartenverlauf · `tests/audit-second-access-db.test.ts` |
| C2 | mittel | Technische Fehler beim öffentlichen Einreichen hinterließen keine Zeile im Protokoll. | Protokoll ohne Inhalte; beim Start wird geprüft, ob der Uploadordner beschreibbar ist · `tests/audit-second-access-db.test.ts` |
| C3 | mittel | Nach Anleitung installiert, gehörte der Uploadordner `root`: Jeder Upload scheiterte. | README „Erststart“ |
| C4 | niedrig | Ein sehr langer Dateiname des Studierendenausweises führte zu einem Serverfehler. | `tests/audit-second-access-db.test.ts` |
| C5 | niedrig | Bei voller Platte blieben halb geschriebene Dateien liegen. | `tests/audit-second-access-db.test.ts` |
| C6 | niedrig | Nach einem Abbruch blieben Uploads ohne Datenbankeintrag dauerhaft auf der Platte, auch Studierendenausweise. | täglicher Aufräumlauf nach 30 Tagen · `tests/audit-second-access-db.test.ts` |
| C7 | niedrig | Zwei zurückgegebene Vorgänge gleichzeitig wieder aufzunehmen, konnte einen Gegenstand doppelt verleihen. | `tests/audit-second-access-db.test.ts` |
| C8 | niedrig | Das PDF eines Antrags im Papierkorb wurde alle zwei Minuten vergeblich neu erzeugt. | ruht bis zur Wiederherstellung · `tests/application-portal-robustness-db.test.ts` |
| C9 | mittel | Es fehlte eine Anleitung für Backup und Wiederherstellung, und der Startbestand ließ sich im ausgelieferten Image gar nicht anlegen. | README; `node seed.cjs` im Image. Seed und Wiederherstellung an Wegwerf-Datenbanken erprobt |

### Sitzungen, Karten und Papierkorb

| Nr. | Schwere | Befund | Behoben (Prüfung) |
| --- | --- | --- | --- |
| D1 | mittel | Der Aktivitätsverlauf zeigte mehrere Ereignisse ohne Inhalt, z. B. Sitzungswechsel, neue Fassung oder Bescheid. | `tests/audit-second-agenda-db.test.ts` |
| D2 | mittel | Wurde ein Sitzungstermin verschoben, behielten die eingeplanten Anträge das alte Datum. | `tests/audit-second-agenda-db.test.ts` |
| D3 | mittel | Die Sitzungsauswahl an der Karte ließ einen vorgeschlagenen oder vertagten Antrag nur verknüpft, aber nicht eingeplant. | `tests/audit-second-agenda-db.test.ts` |
| D4 | mittel | Einplanen scheiterte, wenn der Antrag nicht auf dem Finanzboard des Sitzungsbereichs lag. | `tests/audit-second-agenda-db.test.ts` |
| D5 | niedrig | Wurde ein übernommener TOP gelöscht, blieb sein Ursprung dauerhaft als „weitergegeben“ gesperrt. | `tests/audit-second-agenda-db.test.ts` |
| D6 | niedrig | Ein Finanzantrag konnte in zwei offenen Sitzungen zugleich eingeplant sein. | `tests/audit-second-agenda-db.test.ts` |
| D7 | niedrig | Eine gelöschte Quellspalte legte die Auswahl der Finanzanträge still. | Migration 0147 · `tests/audit-second-agenda-db.test.ts` |
| D8 | niedrig | Ein wiederhergestellter Standort war aktiv, obwohl dem Zielboard Pflichtfelder fehlten. | kommt deaktiviert zurück · `tests/audit-second-agenda-db.test.ts` |
| D9 | niedrig | Eine Spalte ließ sich mit Fehler 500 nicht löschen, wenn ein Eintrag im Papierkorb auf sie verwies. | Migration 0147 · `tests/audit-second-agenda-db.test.ts` |
| D10, D11 | niedrig | Beschlussnummern waren nach ID sortiert, und Namen mit Umlaut standen überall hinter „Z“. | deutsche Sortierung (`lib/db/sort.ts`, Migration 0147) · `tests/audit-second-agenda-db.test.ts` |
| D12 | niedrig | Boards und Vorlagen ließen sich mit einem leeren Namen speichern. | `tests/audit-second-agenda-db.test.ts` |
| D13 | niedrig | Eine über REST zurückgeholte Karte in der Done-Spalte wurde nie wieder archiviert. | `tests/audit-second-agenda-db.test.ts` |
| D14 | niedrig | Nach dem Wiederherstellen einer Sitzung waren Themen oder Finanzanträge doppelt aktiv. | `tests/audit-second-agenda-db.test.ts` |

### Darstellung und Bedienung

| Nr. | Schwere | Befund | Behoben (Prüfung) |
| --- | --- | --- | --- |
| E1 | mittel | Rund 50 kleinere Formulare ersetzten bei einem Verbindungsabbruch die ganze Seite durch die Fehlerseite, auch „Abmelden“. | `components/ActionForm.tsx`: Die Seite bleibt stehen und zeigt eine Meldung |
| E2 | mittel | Board-Einstellungen: Wer eine offene Seite speicherte, setzte Änderungen anderer am selben Abschnitt unbemerkt zurück. | unveränderte Felder folgen dem gespeicherten Stand (`components/useServerValue.ts`) |
| E3 | mittel | „ändern“ am Feld „Ersteller“ entfernte die Person sofort, auch wenn man danach abbrach. | öffnet nur noch die Suche; Entfernen ist eine eigene Schaltfläche |
| E4 | mittel | Der PDF-Editor verwarf ungespeicherte Änderungen beim Neuladen und bei „Zurück“ ohne Rückfrage. | `components/useUnsavedGuard.ts` |
| E5 | mittel | Das Notizfeld schnitt nach dem Drehen des Geräts Text ab und ließ die Seite beim Laden springen. | `components/AutoTextarea.tsx` |
| E6 | mittel | Haushaltspositionen: Die letzte Eingabe ging verloren, wenn man die Karte sofort verließ. | wird beim Verlassen gespeichert |
| E7 | niedrig | Kassenbuch-Einstellungen meldeten Erfolg und Fehler außerhalb des sichtbaren Bereichs. | Meldung wird ins Bild geholt |
| E8 | niedrig | Vorhaben: Vor dem Zeitstrahl blitzte beim Laden kurz die Liste auf. | der Server kennt die Ansicht (Cookie) · `tests/client-state.test.ts` |
| E9 | niedrig | Ein mit Escape verworfener Korrekturentwurf blieb im Hintergrund bestehen und hielt die Live-Aktualisierung an. | wird verworfen wie bei „Abbrechen“ |
| E10 | niedrig | Der PDF-Editor nahm während des Speicherns Eingaben an, die danach fehlten. | gesperrt, solange gespeichert wird |
| E11 | niedrig | Der PDF-Viewer zeichnete alle Seiten auf einmal; lange PDFs überschritten auf Telefonen den Speicher und blieben leer. | nur Seiten in der Nähe des sichtbaren Bereichs |
| E12 | niedrig | Vorleseprogramme erfuhren in 24 Formularen nichts von Fehlermeldungen. | `role="alert"` |
| E13 | niedrig | Antragsassistent: Nach einem Schrittwechsel ging der Tastaturfokus verloren, und die Seite scrollte trotz „Bewegung reduzieren“ animiert. | Fokus im neuen Schritt, kein animiertes Scrollen |

### Aus der eigenen Nachprüfung der ersten Prüfung

| Nr. | Schwere | Befund | Behoben (Prüfung) |
| --- | --- | --- | --- |
| N1 | niedrig | Die Tastenkürzel-Anzeige der Suche sprang bei jedem Laden zwischen „Strg K“ und „⌘K“. | der Server kennt die Plattform |
| N2 | niedrig | REST antwortete mit 500 statt 409, wenn eine Karte während einer Buchung in eine Abschlussspalte verschoben wurde. | `tests/concurrency-regressions-db.test.ts` |
| N3 | niedrig | Beendete sich der Server direkt nach dem Einreichen, blieb eine Ausweiskopie des Entwurfs liegen. | täglicher Aufräumlauf · `tests/application-portal-db.test.ts` |
| N4 | niedrig | An den Tagen der Zeitumstellung lief die Done-Archivierung eine Stunde daneben. | `tests/done-archive.test.ts` |

## Durchgang 2

Gefunden und behoben am 29.12.2026. Geprüft wurden die eigenen Korrekturen aus Durchgang 1, bisher
ungelesener Verarbeitungscode (PDF, Signatur, Word, E-Rechnung, Vorhaben, Portal) und die
Schnittstellen im laufenden Betrieb.

### Dokumente und Verarbeitung

| Nr. | Schwere | Befund | Behoben (Prüfung) |
| --- | --- | --- | --- |
| F1 | mittel | PDF-Editor: Ein neuer Freitext auf einer gedrehten Seite, z. B. einem quer eingescannten Blatt, landete an der falschen Stelle und war abgeschnitten. | `tests/pdf-edit-text.test.ts` |
| F2 | mittel | Ein Platzhalter in einem Textfeld der Wordvorlage ließ jeden Wordexport des Bereichs scheitern, obwohl das Hochladen gelang. | `tests/word-template.test.ts` |
| F3 | mittel | Finanz-TOPs neuer Antragsboards nannten Konto und Haushaltstitel immer „Nicht freigegeben“, auch in PDF und Word. | Angaben aus der Einplanung · `tests/audit-second-agenda-db.test.ts` |
| F4 | niedrig | Die Kopie eines Vorhabens begann an manchen Monatsenden einen Tag neben dem gewählten Datum. | `tests/roadmaps.test.ts` |
| F5 | niedrig | E-Rechnungen mit Zahlungsart 31 (Belastung durch den Rechnungssteller) boten trotzdem eine Überweisung an. | `tests/e-invoice.test.ts` |
| F6 | niedrig | Das Antragsdeckblatt nannte „genehmigt 0,00 €“, solange noch nichts entschieden war. | „Genehmigung noch offen“ · `tests/application-portal-review-db.test.ts` |
| F7 | niedrig | Ein von Hand geschriebenes „{{DATUM}}“ im Text eines TOPs wurde im Wordexport ersetzt. | `tests/word-template.test.ts` |

### Folgefehler, Einstellungen und Sitzungen

| Nr. | Schwere | Befund | Behoben (Prüfung) |
| --- | --- | --- | --- |
| G1 | niedrig | Die Tagesordnung sprang nach dem Laden um 20 Pixel nach oben. | Messung vor/nach dem Laden, 1400 und 390 Pixel |
| G2 | niedrig | Mehrere Einstellungsfelder zeigten nach dem Speichern durch eine andere Person weiter den alten Wert (Archiv-Trigger, Auswahl mit Speichern-Knopf, Umbenennen, Auswahl- und Datumsfelder). | `useServerValue` |
| G3 | mittel | Zwei Personen mit offenen Board-Einstellungen überschrieben sich gegenseitig unbemerkt, weil jedes Formular seinen Bereich vollständig speichert. | Kennung je Bereich; der zweite Speicherversuch meldet den Konflikt, übernimmt den neuen Stand und behält die eigene Eingabe · `tests/audit-second-settings-db.test.ts` |
| G4 | mittel | Ein Häkchen außerhalb eines Formulars, z. B. „Gruppen auswählen“ in der Listenansicht, hielt die Live-Aktualisierung bis zum Neuladen an. | `tests/client-state.test.ts` |
| G5 | mittel | Aus dem Papierkorb geholte Sitzungen setzten nur vorgeschlagene Finanzanträge fälschlich auf „Zurückgezogen“; ein inzwischen erneut übernommener TOP war dagegen doppelt aktiv. | `tests/audit-second-agenda-db.test.ts` |
| G6 | niedrig | Die Sitzungsauswahl an der Karte ließ den Antrag in einer anderen offenen Sitzung aktiv, wenn dabei keine Spalte wechselte. | `tests/audit-second-agenda-db.test.ts` |
| G7 | niedrig | Wer einen Kassenbuchentwurf übernahm, unterschrieb in der Rolle der ausgeschiedenen Person. | `tests/audit-second-cashbook-db.test.ts` |
| G8 | mittel | Wurde die letzte Quellspalte eines Sitzungsbereichs gelöscht, wechselten danach Anträge aus **allen** Spalten in die Zielspalte. | die Zielspalte entfällt mit (Migration 0147) · `tests/audit-second-agenda-db.test.ts` |
| G9 | niedrig | In Safari ließ sich „Ersteller“ nicht mehr mit der Maus ändern (Folge einer Korrektur aus Durchgang 1). | in WebKit und Chrome geprüft |

### Oberfläche und Schnittstellen

| Nr. | Schwere | Befund | Behoben (Prüfung) |
| --- | --- | --- | --- |
| H1 | mittel | Das Formular der Sitzungseinstellungen behielt einen inzwischen geänderten Termin und schrieb ihn beim Speichern ohne Warnung zurück. | `useServerValue` |
| H2 | mittel | Beschluss: Nach dem Wechsel der Sitzung blieb das automatisch eingetragene Beschlussdatum der vorherigen Sitzung stehen. | folgt der Auswahl, ein selbst eingetragenes Datum bleibt |
| H3 | niedrig | Escape oder ein Klick neben einen Dialog verwarf lange Eingaben ohne Rückfrage. | „Eingaben verwerfen?“ · `tests/browser/app-live-production.cjs` |
| H4 | niedrig | Nach der Anmeldung landete man immer auf der Startseite statt auf der aufgerufenen Seite. | `tests/audit-second-settings-db.test.ts`, `tests/sso-login.test.ts` |
| H5 | niedrig | Zwei Tabs mit gleichzeitig begonnener Anmeldung machten sich gegenseitig ungültig. | `tests/sso-login.test.ts` |
| H6 | niedrig | Ein NUL-Zeichen in Clientname, Weiterleitungsadresse oder Kennung führte an den MCP-Endpunkten zu Fehler 500. | `tests/audit-second-settings-db.test.ts` |
| H7 | niedrig | Dasselbe bei der Kartensuche der REST-API. | `tests/audit-second-settings-db.test.ts` |
| H8 | niedrig | Die MCP-Freigabeseite wies Anfragen mit zusätzlichen Parametern wie `prompt` ab, statt sie zu ignorieren. | `tests/audit-second-settings-db.test.ts` |
| H9 | niedrig | Beim Ablehnen einer MCP-Verbindung fehlte die Herkunftsangabe `iss`. | ergänzt |
| H10 | niedrig | Jeder Filterklick im Beschlussregister lud die Seite neu, sprang nach oben und verlor den Fokus. | in WebKit und Chrome geprüft |
| H11 | niedrig | Eine als „davon Miete“ eingetragene Position erschien als „davon davon Miete“. | `tests/audit-second-settings-db.test.ts` |
| H12 | niedrig | Am Handy lagen Datumsfeld und „Speichern“ der offenen Buchungstage außerhalb des Bildschirms; die Einnahmentabelle war unnötig breit. | bei 390 Pixeln geprüft |
| H13 | niedrig | Lange Dateinamen im Antragsformular der Verwaltung wurden abgeschnitten. | bei 390 Pixeln geprüft |
| H14 | niedrig | Die öffentliche API antwortete bei ungültigem Standort oder zu langen Angaben auf Englisch. | deutsche Meldungen |
| H15 | niedrig | Wurde eine Spaltenvorlage geändert, während „Antragsboard erstellen“ offen war, landeten die Pflichtrollen auf falschen Spalten. | wird erkannt und abgewiesen |
| H16 | niedrig | Kacheln übernahmen neue Einträge nicht, wenn sie während des Ziehens eintrafen. | werden nach dem Ablegen nachgeholt |

**Kontrolle nach Durchgang 2 (29.12.2026):** 168 Testdateien ohne Fehler, Produktionsbuild ohne
Warnungen, 25 Browser-Testreihen, alle 174 Seiten in Chrome und WebKit bei 1400 und 390 Pixeln ohne
Konsolenfehler, Messung auf springende Inhalte ohne Befund.

## Durchgang 3

Gefunden und behoben am 29.12.2026. Geprüft wurden die Korrekturen aus Durchgang 2, alle 338 Server
Actions und 89 Routen-Handler einzeln auf Zugriffsrechte (anonym, deaktiviert, ohne Freigabe, lesend,
schreibend, mit fremden IDs) sowie vollständige Abläufe im Browser vom Antrag bis zur Buchung. Kein
Weg führte ohne Recht zu Dateien, Inhalten oder Änderungen.

### Folgefehler aus Durchgang 2

| Nr. | Schwere | Befund | Behoben (Prüfung) |
| --- | --- | --- | --- |
| I1 | mittel | Änderten zwei Personen dieselbe Auswahl in den Board-Einstellungen (Pflichtspalten, Konten, Bürokraft, Trigger-Zuweisungen), ging eine Änderung verloren, teils ohne Hinweis. | Auswahlen werden Eintrag für Eintrag abgeglichen (`useServerSelection`) · `tests/client-state.test.ts` |
| I2 | niedrig | „Eingaben verwerfen?“ erschien auch nach erfolgreichem Speichern. | im Browser geprüft |
| I3 | niedrig | Beschlussregister: Nach „Zurück“ oder einem Klick auf das Logo passten Suchfeld und Filter nicht zur Liste. | im Browser geprüft |
| I4 | niedrig | Feedback und Leihanfrage verloren die Auswahl, wenn auf eine Fehlermeldung ein Verbindungsabbruch folgte. | im Browser geprüft |
| I5 | niedrig | „Verwerfen“ behielt den Entwurf einer Korrekturbuchung. | im Browser geprüft |
| I6 | niedrig | Pflichtspalten ließen sich nicht speichern, wenn inzwischen eine Spalte gelöscht worden war. | jeder Fehler holt den neuen Stand |
| I7 | niedrig | Ein Rücksprungziel mit Umlauten führte nach der Anmeldung zu Fehler 500. | `tests/audit-second-settings-db.test.ts` |

### Zugriff und Datenabfluss

| Nr. | Schwere | Befund | Behoben (Prüfung) |
| --- | --- | --- | --- |
| J1 | niedrig | Über den Status-Link ließ sich eine als PDF gemeldete „Rechnung.exe“ hochladen; im Karten-ZIP und in der Nextcloud behielt sie ihren Namen. | Endung muss zum Typ passen · `tests/audit-second-access-db.test.ts` |
| J2 | niedrig | Der Kartenverlauf nannte den Titel der verknüpften Sitzung auch Personen ohne Zugriff auf die Sitzung (Web, REST, MCP). | `tests/audit-second-agenda-db.test.ts` |
| J3 | niedrig | Inventarseiten übertrugen Speicherpfad und hochladende Person der Dateien an den Browser. | `tests/audit-second-access-db.test.ts` |
| J4 | niedrig | Ohne `X-Real-IP` vom Proxy ließ sich das Anfragelimit der MCP-Anmeldung umgehen. | dieselbe Herleitung wie überall · `tests/audit-second-access-db.test.ts` |
| J5 | niedrig | Bisherige Finanzübersichten nannten Lesenden die Namen von Boards ohne Zugriff. | nur noch die Anzahl |
| J6 | niedrig | Dateirouten, die Kartenseite von Leihvorgängen und der Kassenbuch-Report verrieten, ob eine Nummer vergeben ist. | einheitlich „nicht gefunden“ |

### Abläufe und Darstellung

| Nr. | Schwere | Befund | Behoben (Prüfung) |
| --- | --- | --- | --- |
| K1 | mittel | Der „Gesamtwert“ im Anlagenverzeichnis zählte jeden Gegenstand nur einmal, auch bei mehreren Stück. | Stückzahl und Gesamtpreis in Tabelle und CSV · `tests/audit-second-access-db.test.ts` |
| K2 | mittel | Im öffentlichen Inventar lag „Anfragen“ auf Handy und Tablet außerhalb des sichtbaren Bereichs. | bei 360 bis 1280 Pixeln geprüft |
| K3 | niedrig | „Speichern“ der offenen Buchungstage war auf dem Tablet nicht sichtbar. | bei 390 bis 1400 Pixeln geprüft |
| K4 | niedrig | Ein eingesendeter Leihvertrag fiel nicht auf, wenn die Karte noch vor „Vertrag bereitgestellt“ stand. | Kennzeichnung, Verlauf und Hinweis in der Inventarliste · `tests/audit-second-access-db.test.ts` |
| K5 | niedrig | Bei langen Benutzernamen überlappten sich die Schritte im Kassenbuchvorgang. | bei 640, 768 und 1280 Pixeln geprüft |
| K6 | niedrig | Sehr lange Wörter in Auswahlgruppen machten Seiten breiter als den Bildschirm. | alle Seiten mit Extremnamen geprüft |
| K7 | niedrig | Beträge brachen vor dem „€“ um. | alle Seiten geprüft |
| K8 | niedrig | Nach dem Entfernen einer Kostenposition per Tastatur sprang der Fokus an den Seitenanfang. | er geht an die folgende Position |
| K9 | niedrig | „Er wird nicht per E-Mail verschickt“ stimmte bei aktiven Empfangsbestätigungen nicht. | neutraler Text |

**Kontrolle nach Durchgang 3 (29.12.2026):** 168 Testdateien ohne Fehler, Produktionsbuild ohne
Warnungen, 27 Browser-Testreihen, alle 174 Seiten bei 390 und 768 Pixeln zusätzlich mit 76 Zeichen
langen Wörtern als Namen in Chrome und WebKit, Messung auf springende Inhalte ohne neuen Befund.

## Durchgang 4 (29.12.2026)

Neuer Zuschnitt: angezeigte Zahlen gegen unabhängige Rechnungen, Verbindungen nach außen, vollständige
Abläufe je Modul, dazu große Datenmengen (1.500 Karten, 3.000 Buchungen), Dauerlast und Aufnahmen der
Bildschirminhalte während des Seitenwechsels.

### Zahlen und Fristen

| Nr. | Schwere | Befund | Behoben (Prüfung) |
| --- | --- | --- | --- |
| L1 | mittel | Die Antragsübersicht der Finanzen zählte unter „noch offen“ auch Anträge in „Zahlungen abgeschlossen“, „Verfallen“, „Abgelehnt“ und „Zurückgezogen“ mit, dazu Beträge, die zur Übersicht eines anderen Jahres gehören. Live- und Antragsreiter widersprachen sich. | Live minus Tatsächlich ergibt jetzt den offenen Betrag · `tests/finance-account-model-db.test.ts`, `tests/budget-plan-corrections-db.test.ts` |
| L2 | mittel | Der CSV-Export eines Inventars nannte den Einzelpreis, aber keine Stückzahl. | Spalten „Obergruppe“ und „Stückzahl“, Verfügbarkeit als „1 von 4“ |
| L3 | mittel | Startseite, „Meine Aufgaben“, Board-Ansichten und Statistik führten erledigte Karten als überfällig, bei gesperrten Anträgen dauerhaft. | Done- und Abschlussspalten zählen nicht mehr · `tests/audit-second-numbers-db.test.ts` |
| L4 | mittel | Die Board-Statistik zählte Feedback und öffentliche Leihanfragen als „Manuell angelegt“. | `lib/card-origin.ts` · `tests/audit-second-numbers-db.test.ts` |
| L5 | niedrig | Vertagte und zurückgezogene TOPs verschoben die Uhrzeiten der folgenden TOPs und das voraussichtliche Ende. | sie zählen 0 Minuten, ihre Dauer bleibt sichtbar · `tests/audit-second-numbers-db.test.ts` |
| L6 | niedrig | „Aktuell bei“ nannte bei mehreren Ausleihen desselben Gegenstands nur die jüngste. | alle mit Menge · `tests/audit-second-numbers-db.test.ts` |
| L7 | niedrig | Die Kartenansicht nannte bei Korrekturen eine interne Nummer statt der Buchungsnummer und kennzeichnete ersetzte Beträge nicht. | Buchungsnummer und „durch Korrektur ersetzt“ |
| L8 | niedrig | Der Statistik-Abschnitt „Erledigt“ stand auf Antragsboards immer auf 0. | entfällt dort |
| L9 | niedrig | Die Frist eines Antragsentwurfs erschien kurz nach Mitternacht einen Tag zu früh. | `tests/audit-second-numbers-db.test.ts` |
| L10 | niedrig | „Meine Aufgaben“ zeigte Daten als 2026-12-01; die Admin-Übersicht zählte das Systemkonto und Boards im Papierkorb mit. | Datum deutsch, Zahlen wie in den Listen |
| L11 | niedrig | Die Buchungstabelle im Kassenbuch und die Board-Tabelle blieben beim Neuladen kurz leer, auch ohne persönliche Ansicht. | nur noch bei abweichender persönlicher Ansicht · im Browser geprüft |

### Verbindungen nach außen und Anmeldung

Geprüft gegen lokale Gegenstellen: SMTP- und WebDAV-Server mit nachgestellten Störungen, ein eigenes SSO
und ein echter MCP-Client mit allen 25 Werkzeugen.

| Nr. | Schwere | Befund | Behoben (Prüfung) |
| --- | --- | --- | --- |
| M1 | mittel | Lief die Anmeldung ab oder war das SSO nicht erreichbar, führte Speichern sofort zur Anmeldeseite; der eingetippte Text war verloren. | Meldung statt Weiterleitung, die Eingabe bleibt stehen · `tests/client-state.test.ts`, im Browser geprüft |
| M2 | niedrig | Lange Dateinamen verloren im Karten-ZIP und in der Nextcloud ihre Endung. | `tests/attachment-organization.test.ts` |
| M3 | niedrig | Zwei gleichzeitige Archivierungen in denselben neuen Ordner meldeten fälschlich einen Fehler (nach zehn Minuten erledigt). | `tests/attachment-organization.test.ts` |
| M4 | niedrig | Boards gesperrter Haushaltsjahre ließen sich als Ziel eines Standorts oder Umfragebereichs wählen und aktivieren, öffentlich erschien dann nichts. | nicht mehr wählbar, Aktivieren nennt den Grund · `tests/audit-second-settings-db.test.ts` |
| M5 | niedrig | Nextcloud-Passwörter mit Umlaut oder „€“ wurden abgelehnt. | `tests/attachment-organization.test.ts` |
| M6 | niedrig | Zu lange Namen und Beschreibungen führten zu englischen Meldungen. | deutsche Texte, Felder begrenzen die Länge |
| M7 | niedrig | Gehörte eine Kennung schon zu einem anderen SSO-Konto, hieß es nur „Anmeldung fehlgeschlagen“. | Text nennt den Grund |
| M8 | niedrig | Warum E-Mails nicht ankamen, war nirgends zu sehen. | Admin → E-Mail zeigt Fehlerart und Anzahl |
| M9 | niedrig | Ungewöhnlich große Tokens des SSO endeten in Fehler 500. | `tests/sso-login.test.ts` |
| M10 | niedrig | Ein im SSO entferntes Profilbild blieb in Orlina stehen. | „Profil neu abgleichen“ entfernt es · `tests/audit-second-settings-db.test.ts` |

### Übrige Abläufe

Sitzungen, Themenspeicher, Vorhaben, Beschlussregister, Feedback, der Leihvertrag und die Verwaltung
wurden vollständig im Browser durchgespielt und mit der Datenbank verglichen. Die Korrekturen aus
Durchgang 3 haben sich dabei bestätigt.

| Nr. | Schwere | Befund | Behoben (Prüfung) |
| --- | --- | --- | --- |
| P1 | niedrig | Beschlussregister: Nach einer Suche mit Leerzeichen am Ende blieb der Suchtext stehen, obwohl die Liste wieder alles zeigte. | im Browser geprüft |
| P2 | niedrig | Dialoge zum Außer-Kraft-Setzen, Zurückziehen und Übernehmen eines TOPs zeigten nach dem erneuten Öffnen die alte Fehlermeldung. | im Browser geprüft |
| P3 | niedrig | Vorhaben: Enter für den nächsten Unterpunkt blieb wirkungslos, solange der vorige noch gespeichert wurde. | wird vorgemerkt · im Browser geprüft |
| P4 | niedrig | Beschlussregister: Auf dem Tablet lag die Spalte „Gültigkeit“ außerhalb des sichtbaren Bereichs. | bis 1023 Pixel Listendarstellung |
| P5 | niedrig | Vierzehn Verwaltungsaktionen zeigten bei Datenbankfehlern den technischen Text samt Abfrage. | allgemeine Meldung, Fehlerart im Serverprotokoll |
| P6 | niedrig | Dateinamen, die auf ein Datum enden („Vertrag 12.01.2027“), wurden als falscher Dateityp abgewiesen. | `tests/audit-second-access-db.test.ts` |
| P7 | niedrig | Private Themen trugen auf ihrer Seite den Status „Vorgeschlagen“. | „Nur für dich sichtbar“ bzw. „Erledigt“ |

**Kontrolle nach Durchgang 4 (29.12.2026):** 169 Testdateien ohne Fehler, Produktionsbuild ohne
Warnungen, 27 Browser-Testreihen. Fünf davon brachen im ersten Lauf ab, weil der Rechner stark
überlastet war (Zeitlimits) oder sich zwei Läufe überschnitten; einzeln wiederholt bestanden alle.
Zwei dieser Reihen warten jetzt auf das Ergebnis statt auf eine feste Zeit.

## Durchgang 5 (29.12.2026)

Zwei unabhängige Prüfungen spielten den vollständigen Jahreswechsel samt Papierkorb mit eigenen
Sollwerten durch und prüften die Korrekturen aus Durchgang 4 und die Verwaltung im Browser. Dazu kam
eine Durchsicht aller Seiten als Bild. Kein Befund betraf Zugriffsrechte.

### Haushaltsjahre und Papierkorb

| Nr. | Schwere | Befund | Behoben (Prüfung) |
| --- | --- | --- | --- |
| R1 | mittel | Eine gesperrte oder archivierte Finanzübersicht änderte sich, wenn auf einem Antragsboard ohne Haushaltsjahr nachträglich ein Antrag aus diesem Jahr eingeplant wurde. | Einplanung wird mit Begründung abgewiesen, gesperrte Übersichten rechnen keine Einplanungen mehr ein · `tests/audit-second-years-db.test.ts` |
| R2 | niedrig | In der archivierten Antragsübersicht wuchs „Gezahlt“ mit Zahlungen des Folgejahres, bei übertragenen Anträgen auch die Titelliste. | gesperrte Übersichten zeigen nur Zahlungen ihres Jahres · derselbe Test |
| R3 | niedrig | Ein Board im Papierkorb ließ sich nie endgültig löschen, wenn sein Standort oder Umfragebereich zuvor wiederhergestellt worden war; Karten und Ausweise blieben über 30 Tage hinaus gespeichert. | Verweis wird gelöst · derselbe Test |

### Folgefehler aus Durchgang 4

| Nr. | Schwere | Befund | Behoben (Prüfung) |
| --- | --- | --- | --- |
| S1 | niedrig | Vorhaben: Schnell eingegebene Unterpunkte wurden bei langsamer Verbindung zusammengezogen und mitten im Wort getrennt (Folge von P3). | jeder Unterpunkt wird einzeln vorgemerkt; nach einem Fehler bleiben sie zum Wiederholen stehen · im Browser geprüft |
| S2 | niedrig | Karten-Speicherung, Datei-Upload und Sitzungsauswahl meldeten bei abgelaufener Anmeldung „Netzwerkfehler“ (M1 unvollständig). | nennen die abgelaufene Anmeldung · im Browser geprüft |

### Darstellung

Alle 110 Seiten bei 1400 Pixeln und 101 Seiten bei 390 Pixeln wurden als Bild angesehen, nicht nur gemessen.

| Nr. | Schwere | Befund | Behoben (Prüfung) |
| --- | --- | --- | --- |
| Q1 | niedrig | Dialoge ließen je nach Seite oben einen rund 20 Pixel hohen Streifen frei, weil sie den Abstand ihres Umfelds erbten. | im Dialogbaustein und im PDF-Viewer · im Browser geprüft |
| Q2 | niedrig | Gesamtinventar: Die in Durchgang 3 ergänzte Spalte „Gesamtpreis“ samt Summe lag bei 1400 Pixeln außerhalb des sichtbaren Bereichs. | Nummern stehen unter der Bezeichnung, Händler unter dem Kaufdatum |
| Q3 | niedrig | Admin Panel: Der offene Bereich war in der Seitennavigation nicht zu sehen, wenn er unterhalb des Fensterrands lag. | Liste zeigt ihn beim Laden |
| Q4 | niedrig | Öffentliche Startseite: Lange Dateinamen ragten auf dem Handy aus der Kachel; in der Inventarliste war „entliehen bis …“ angeschnitten. | brechen um bzw. passen |
| Q5 | niedrig | Vier Admin-Seiten begannen eingerückt, auf dem Handy war „LÖSCHEN eingeben“ abgeschnitten, die Belegauswahl bei Einnahmen sah anders aus als überall sonst, „Genehmigt“ stand in Anträgen versetzt. | vereinheitlicht |
| Q6 | niedrig | Zählangaben wie „1 Antragsboard(s)“ und „1 Position(en)“. | „1 Antragsboard“, „2 Antragsboards“ |

**Kontrolle nach Durchgang 5 (29.12.2026):** Produktionsbuild ohne Warnungen; S1, S2 und Q1–Q5 in Chromium
und WebKit geprüft. In der Testsuite (170 Dateien) schlugen zwei Tests fehl: Einer erwartete noch den alten
Text „1 Position(en)“ (Q6) und ist angepasst, der andere zog zufällig ein schon belegtes Testjahr; die Tests
verwenden jetzt getrennte Jahresbereiche. Sieben der 27 Browserreihen brachen ab, siehe Kontrolle nach
Durchgang 6.

## Durchgang 6 (29.12.2026)

Alle Änderungen dieser Prüfung am Stück gegen den letzten Commit gelesen, alle 111 Seiten in Tablet-Breite
angesehen und Abläufe ausgeführt, die bisher in keinem Durchgang vorkamen: Portal-Anträge über den
Jahreswechsel, Siegel und Bescheide, Einreichen während einer Umstellung, Ausleihketten samt Papierkorb.

| Nr. | Schwere | Befund | Behoben (Prüfung) |
| --- | --- | --- | --- |
| U1 | hoch | Signaturzertifikate mit Umlauten im Namen: Der Name erschien verstümmelt („JÃ¶rg“). Stand der Umlaut auch im Aussteller (selbst signiert), ließ sich die Signatur nicht prüfen (`openssl cms -verify`: „signer certificate not found“). | Namen werden richtig gelesen, gespeicherte Anzeigenamen berichtigt (Migration 0149) · `tests/cert.test.ts`, `tests/audit-second-restore-db.test.ts` |
| U2 | mittel | Der Status-Link bot „Änderung einreichen“ an, obwohl kein Standort mehr auf das Board leitet. Im Assistenten war die Standortliste dann leer, Einreichen unmöglich, ein Hinweis fehlte. | mit Begründung gesperrt, Hinweis im Assistenten · `tests/application-portal-review-db.test.ts` |
| U3 | mittel | Leihboard entfernt, Vorgänge geändert, Leihboard wiederhergestellt: Die Karten standen in den alten Spalten, der Bestand stimmte nicht, ein Stück ließ sich doppelt ausleihen. | Karten rücken in die Spalte des aktuellen Stands · `tests/audit-second-restore-db.test.ts` |
| U4 | niedrig | Lag eine verwendete Priorität im Papierkorb, fehlten ihre Karten in der Statistik „Nach Priorität“. | zählen als „ohne Priorität“ |
| V1 | mittel | Safari: Ein Seitenwechsel über Lesezeichen, Adresszeile oder gewöhnliche Links ging in den ersten Sekunden nach dem Laden manchmal verloren, die alte Seite lud stattdessen neu (im Belastungstest 13 von 36). | 0 von 36 · `tests/page-leave.test.ts`, WebKit |
| T1 | niedrig | Vorhaben: Vorgemerkte Unterpunkte waren während des Speicherns nicht zu sehen und gingen beim sofortigen Verlassen der Seite verloren. | Liste „wird gespeichert …“, Rückfrage beim Neuladen und Schließen |
| T2 | niedrig | Beschlussregister in Tablet-Breite: Die Filterfelder standen mit großer Lücke versetzt untereinander. | brechen gemeinsam um (390 bis 1400 Pixel geprüft) |
| T3 | niedrig | Kassenbuch-Einstellungen: Das Jahresfeld klebte an seiner Beschriftung. | steht darunter |

**Kontrolle nach Durchgang 6 (29.12.2026):** 172 Testdateien mit 514 Tests ohne Fehler (2 übersprungen), Produktionsbuild ohne Warnungen, Typprüfung und Lint
sauber. Alle 27 Browserreihen bestanden, zwei davon (`app-live-production`, `meeting-visibility`) erst in der
Einzelwiederholung. Für die Abbrüche nach Durchgang 5 fand sich eine
Ursache im Testablauf, nachgestellt an `app-live-production`: Direkt nach dem Start lädt Next.js alle Seiten vor
und blockiert dabei rund 4 Sekunden Rechenzeit, auf dem ausgelasteten Rechner fast 10. Die Reihen fragten genau dann
an. Im Betrieb wartet eine Anfrage in diesem Moment einmalig etwas länger. Warum die beiden Reihen danach unter Last
noch einmal scheiterten, ist nicht bewiesen. Gezielte Messungen fanden keinen Fehler der App: Live-Änderungen kamen
in Chromium und WebKit je 8 von 8 Mal an, der Kalender stand vom ersten Bild an richtig.

## Abschluss

Nach sechs von höchstens zehn Durchgängen auf Wunsch beendet. 155 Befunde, alle behoben: 1 hoch, 40 mittel,
114 niedrig. Durchgang 6 brachte noch einen schweren und drei mittlere Befunde, überwiegend in Abläufen, die vorher
nie ausgeführt worden waren. Ein weiterer Durchgang fände deshalb wahrscheinlich noch einzelne Fehler.

**Selbst zu tun:** Wer mit einem selbst signierten Zertifikat unterschrieben hat, dessen Name Umlaute enthält, sollte
wichtige Dokumente erneut unterschreiben (U1). Bereits unterschriebene PDFs werden nicht verändert.

**Verhalten geändert:**

- In ein gesperrtes Haushaltsjahr lässt sich nichts mehr einplanen, auch nicht über Boards ohne Haushaltsjahr (R1).
- Vertagte und zurückgezogene TOPs zählen nicht mehr in die geplante Sitzungsdauer (L5).

**Nicht geprüft:**

- echter E-Mail-Server, echte Nextcloud, andere SSO-Anbieter als die Testumgebung, fremde MCP-Programme
- Signaturen in Adobe Acrobat; geprüft ist mit OpenSSL
- Safari, Firefox und Touch-Bedienung auf echten Geräten; geprüft sind Chromium und die WebKit-Testversion
- altes Jahr nach dem Übertrag vollständig sperren und archivieren, wenn Portal-Anträge übertragen wurden
- Filter und Exporte bei gelöschten Prioritäten und Konten
- direkte Aufrufe der Aktionen in `app/intern/card/[id]/actions.ts` ohne Rechte (nur gelesen)

**Bewusst so belassen:**

- Kassenbuch-Entwürfe lassen sich nicht löschen.
- Ein zurückgezogener Antrag zählt in den Live-Ausgaben, bis ihn jemand in die Spalte „Zurückgezogen“ verschiebt.
- Ändern zwei Personen denselben Einzelwert, gilt der letzte Speichervorgang.
- Starten zwei App-Instanzen gleichzeitig mit derselben Datenbank, kann eine davon abbrechen und muss neu starten;
  vorgesehen ist eine Instanz.
- Die CI führt nur Lint und Typprüfung aus. Tests und Browserreihen laufen vor einem Release von Hand.
