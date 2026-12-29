-- Endgültiges Löschen aus dem Papierkorb scheiterte dauerhaft, sobald ein gesperrtes
-- Haushaltsjahr noch auf den Eintrag verwies (Sitzung, Priorität, Standort, …). Die
-- reine Verweisbereinigung (ON DELETE SET NULL) eines laufenden Papierkorb-Purge ist
-- jetzt auch dort erlaubt. Konto- und Kassenbuchzuordnungen gesperrter Inhalte bleiben
-- geschützt, weil sie in deren Beträge eingehen.
CREATE OR REPLACE FUNCTION enforce_closed_parent() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE row_data jsonb; old_data jsonb;
BEGIN
  IF TG_OP = 'DELETE' THEN row_data := to_jsonb(OLD); ELSE row_data := to_jsonb(NEW); END IF;
  IF TG_OP = 'DELETE' AND TG_TABLE_NAME NOT IN ('finance_board_accounts','finance_board_expense_accounts')
     AND trash_purge_allows(TG_TABLE_NAME, row_data) THEN RETURN OLD; END IF;
  IF TG_OP = 'UPDATE' THEN
    old_data := to_jsonb(OLD);
    IF old_data->'account_id' IS NOT DISTINCT FROM row_data->'account_id'
       AND trash_fk_cleanup_allows(TG_TABLE_NAME, old_data, row_data) THEN RETURN NEW; END IF;
  END IF;
  IF closed_resource(TG_ARGV[0], (row_data->>TG_ARGV[1])::integer)
     OR (old_data IS NOT NULL AND closed_resource(TG_ARGV[0], (old_data->>TG_ARGV[1])::integer)) THEN
    RAISE EXCEPTION 'Dieser Bereich ist für das Haushaltsjahr gesperrt und kann nicht mehr geändert werden.' USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION enforce_closed_root() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.closed_at IS NOT NULL THEN
    IF TG_OP = 'UPDATE' AND to_jsonb(OLD)->'account_id' IS NOT DISTINCT FROM to_jsonb(NEW)->'account_id'
       AND to_jsonb(OLD)->'cashbook_id' IS NOT DISTINCT FROM to_jsonb(NEW)->'cashbook_id'
       AND trash_fk_cleanup_allows(TG_TABLE_NAME, to_jsonb(OLD), to_jsonb(NEW)) THEN RETURN NEW; END IF;
    RAISE EXCEPTION 'Dieser Bereich ist für das Haushaltsjahr gesperrt und kann nicht mehr geändert werden.' USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
-- Zusätzlich: Konten bisheriger Finanzübersichten und der Verlauf persönlicher Themen,
-- deren Gegenstück selbst noch im Papierkorb liegt.
CREATE OR REPLACE FUNCTION trash_purge_allows(relation_name text, old_row jsonb) RETURNS boolean LANGUAGE plpgsql STABLE AS $$
DECLARE entry trash_entries; parameter text;
BEGIN
 parameter:=current_setting('orlina.trash_purge',true);
 IF parameter IS NULL OR parameter !~ '^[0-9]+$' THEN RETURN false; END IF;
 SELECT * INTO entry FROM trash_entries WHERE id=parameter::integer AND state='trashed';
 IF NOT FOUND THEN RETURN false; END IF;
 IF old_row ? 'id' AND trash_scope_contains(entry,relation_name,(old_row->>'id')::integer) THEN RETURN true; END IF;
 IF old_row ? 'card_id' AND trash_scope_contains(entry,'cards',(old_row->>'card_id')::integer) THEN RETURN true; END IF;
 IF old_row ? 'cashbook_id' AND trash_scope_contains(entry,'cashbooks',(old_row->>'cashbook_id')::integer) THEN RETURN true; END IF;
 IF old_row ? 'board_id' AND (trash_scope_contains(entry,'boards',(old_row->>'board_id')::integer) OR relation_name LIKE 'inventory_%' AND trash_scope_contains(entry,'inventory_boards',(old_row->>'board_id')::integer)) THEN RETURN true; END IF;
 IF old_row ? 'item_id' AND trash_scope_contains(entry,'inventory_items',(old_row->>'item_id')::integer) THEN RETURN true; END IF;
 IF old_row ? 'group_id' AND trash_scope_contains(entry,'groups',(old_row->>'group_id')::integer) THEN RETURN true; END IF;
 IF old_row ? 'topic_id' AND trash_scope_contains(entry,'meeting_topics',(old_row->>'topic_id')::integer) THEN RETURN true; END IF;
 IF relation_name='meeting_topic_activity' AND trash_scope_contains(entry,'meeting_topics',(old_row->>'origin_topic_id')::integer) THEN RETURN true; END IF;
 IF old_row ? 'area_id' AND trash_scope_contains(entry,'meeting_areas',(old_row->>'area_id')::integer) THEN RETURN true; END IF;
 IF old_row ? 'meeting_id' AND trash_scope_contains(entry,'meetings',(old_row->>'meeting_id')::integer) THEN RETURN true; END IF;
 IF relation_name IN ('finance_board_accounts','finance_board_expense_accounts') AND trash_scope_contains(entry,'accounts',(old_row->>'account_id')::integer) THEN RETURN true; END IF;
 RETURN false;
END $$;
