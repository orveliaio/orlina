-- Audit-Härtung: fehlende closed_parent-Trigger für E-Mail-Regeln und -Bestätigungen
-- sowie Lookup-Indizes für die öffentliche Siegel- und Dokumentprüfung.

CREATE OR REPLACE FUNCTION closed_resource(kind text, resource_id integer) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT CASE kind
    WHEN 'board' THEN EXISTS (SELECT 1 FROM boards WHERE id = resource_id AND closed_at IS NOT NULL)
    WHEN 'status' THEN EXISTS (SELECT 1 FROM board_statuses s JOIN boards b ON b.id = s.board_id WHERE s.id = resource_id AND b.closed_at IS NOT NULL)
    WHEN 'card' THEN EXISTS (SELECT 1 FROM cards c JOIN boards b ON b.id = c.board_id WHERE c.id = resource_id AND b.closed_at IS NOT NULL)
    WHEN 'cashbook' THEN EXISTS (SELECT 1 FROM cashbooks WHERE id = resource_id AND closed_at IS NOT NULL)
    WHEN 'entry' THEN EXISTS (SELECT 1 FROM cashbook_entries e JOIN cashbooks b ON b.id = e.cashbook_id WHERE e.id = resource_id AND b.closed_at IS NOT NULL)
    WHEN 'finance' THEN EXISTS (SELECT 1 FROM finance_boards WHERE id = resource_id AND closed_at IS NOT NULL)
    ELSE false
  END
$$;
--> statement-breakpoint
CREATE TRIGGER closed_parent BEFORE INSERT OR UPDATE OR DELETE ON email_confirmation_settings FOR EACH ROW EXECUTE FUNCTION enforce_closed_parent('board', 'board_id');
--> statement-breakpoint
CREATE TRIGGER closed_parent BEFORE INSERT OR UPDATE OR DELETE ON board_email_rules FOR EACH ROW EXECUTE FUNCTION enforce_closed_parent('status', 'status_id');
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS application_versions_pdf_length_idx ON application_versions (pdf_length) WHERE pdf_length IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS decision_hashes_attachment_latest_idx ON decision_hashes (attachment_id, id DESC);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS decision_hashes_length_idx ON decision_hashes (length);
