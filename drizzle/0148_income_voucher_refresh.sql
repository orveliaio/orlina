-- Buchungsbelege von Einnahmen erhielten bisher das Layout einer Auszahlung mit
-- leerer Bankverbindung und Unterschriften. Der Dokument-Worker erzeugt sie neu;
-- frühere Belege bleiben als frühere Stände erhalten. Keine Buchungswerte und
-- keine gespeicherten Dateien werden geändert, gesperrte Kassenbücher ruhen.
SELECT queue_cashbook_documents(e.id)
FROM cashbook_entries e
JOIN cashbooks b ON b.id = e.cashbook_id
WHERE e.kind = 'income' AND e.state = 'posted' AND e.booking_date IS NOT NULL AND b.deleted_at IS NULL AND b.closed_at IS NULL;
