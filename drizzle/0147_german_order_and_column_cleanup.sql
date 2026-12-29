-- Sortierung nach deutschen Regeln (Umlaute bei ihrem Grundbuchstaben, Zahlen nach Wert). Das
-- PostgreSQL-Image sortiert sonst byteweise: „Änderung“ stünde hinter „Zebra“. Bewusst nur für
-- ORDER BY und nie als Spaltenkollation, damit kein Index von der ICU-Version abhängt.
DO $$ BEGIN
  CREATE COLLATION orlina_de (provider = icu, locale = 'de-u-kn-true');
EXCEPTION WHEN OTHERS THEN
  -- PostgreSQL ohne ICU: Die Anwendung bleibt nutzbar, sortiert dort aber wie bisher.
  CREATE COLLATION orlina_de FROM "C";
END $$;
--> statement-breakpoint
-- Wird eine Spalte gelöscht, dürfen Einträge im Papierkorb genau ihren Verweis auf diese Spalte
-- verlieren. Sonst ließe sich die Spalte bis zu 30 Tage lang nicht löschen.
CREATE FUNCTION trash_column_cleanup_allows(relation_name text, old_row jsonb, new_row jsonb) RETURNS boolean LANGUAGE plpgsql STABLE AS $$
BEGIN
  IF relation_name = 'meeting_areas' THEN
    RETURN old_row - ARRAY['finance_target_status_id','finance_source_status_ids'] = new_row - ARRAY['finance_target_status_id','finance_source_status_ids']
      AND (new_row->'finance_target_status_id' = old_row->'finance_target_status_id'
        OR (new_row->'finance_target_status_id' = 'null'::jsonb AND (new_row->'finance_source_status_ids' = '[]'::jsonb AND old_row->'finance_source_status_ids' <> '[]'::jsonb
          OR NOT EXISTS (SELECT 1 FROM board_statuses WHERE id = (old_row->>'finance_target_status_id')::integer))))
      AND new_row->'finance_source_status_ids' <@ (old_row->'finance_source_status_ids')
      AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(old_row->'finance_source_status_ids') removed(id)
        JOIN board_statuses s ON to_jsonb(s.id) = removed.id
        WHERE NOT (new_row->'finance_source_status_ids') @> removed.id);
  ELSIF relation_name = 'finance_board_sources' THEN
    RETURN old_row - 'expired_status_id' = new_row - 'expired_status_id' AND new_row->'expired_status_id' = 'null'::jsonb
      AND NOT EXISTS (SELECT 1 FROM board_statuses WHERE id = (old_row->>'expired_status_id')::integer);
  END IF;
  RETURN false;
END $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION enforce_trash_root() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE entry trash_entries; parameter text; matching boolean;
BEGIN
 IF TG_OP='DELETE' THEN
  IF OLD.deleted_at IS NOT NULL AND NOT trash_purge_allows(TG_TABLE_NAME,to_jsonb(OLD)) THEN RAISE EXCEPTION 'Dieser Eintrag liegt im Papierkorb. Bitte endgültig über den Papierkorb löschen.'; END IF;
  RETURN OLD;
 END IF;
 IF trash_fk_cleanup_allows(TG_TABLE_NAME,to_jsonb(OLD),to_jsonb(NEW)) THEN RETURN NEW; END IF;
 IF OLD.deleted_at IS NULL AND NEW.deleted_at IS NULL THEN RETURN NEW; END IF;
 IF trash_column_cleanup_allows(TG_TABLE_NAME,to_jsonb(OLD),to_jsonb(NEW)) AND OLD.deleted_at IS NOT DISTINCT FROM NEW.deleted_at THEN RETURN NEW; END IF;
 IF (to_jsonb(OLD)-'deleted_at') IS DISTINCT FROM (to_jsonb(NEW)-'deleted_at') THEN RAISE EXCEPTION 'Einträge im Papierkorb dürfen nicht verändert werden.'; END IF;
 parameter:=current_setting(CASE WHEN NEW.deleted_at IS NULL THEN 'orlina.trash_restore' ELSE 'orlina.trash_move' END,true);
 IF parameter IS NULL OR parameter !~ '^[0-9]+$' THEN RAISE EXCEPTION 'Papierkorb-Aktion erforderlich.'; END IF;
 SELECT * INTO entry FROM trash_entries WHERE id=parameter::integer AND state='trashed';
 matching:=FOUND AND ((trash_kind_table(entry.kind)=TG_TABLE_NAME AND entry.entity_id=OLD.id) OR (entry.kind='inventory' AND TG_TABLE_NAME='boards' AND (entry.context->'boards') @> jsonb_build_array(OLD.id)));
 IF NOT matching OR (NEW.deleted_at IS NOT NULL AND NEW.deleted_at IS DISTINCT FROM entry.deleted_at) THEN RAISE EXCEPTION 'Ungültige Papierkorb-Aktion.'; END IF;
 RETURN NEW;
END $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION enforce_trash_parent() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE row_data jsonb; active boolean:=true;
BEGIN
 IF TG_OP='DELETE' THEN row_data:=to_jsonb(OLD); ELSE row_data:=to_jsonb(NEW); END IF;
 IF TG_OP='DELETE' AND trash_purge_allows(TG_TABLE_NAME,row_data) THEN RETURN OLD; END IF;
 IF TG_OP='UPDATE' AND (trash_fk_cleanup_allows(TG_TABLE_NAME,to_jsonb(OLD),row_data) OR trash_column_cleanup_allows(TG_TABLE_NAME,to_jsonb(OLD),row_data)) THEN RETURN NEW; END IF;
 CASE TG_ARGV[0]
 WHEN 'board' THEN active:=trash_live_board((row_data->>'board_id')::integer);
 WHEN 'card' THEN active:=trash_live_card((row_data->>'card_id')::integer);
 WHEN 'inventory' THEN SELECT deleted_at IS NULL INTO active FROM inventory_boards WHERE id=(row_data->>'board_id')::integer;
 WHEN 'item' THEN active:=trash_live_item((row_data->>'item_id')::integer);
 WHEN 'cashbook' THEN SELECT deleted_at IS NULL INTO active FROM cashbooks WHERE id=(row_data->>'cashbook_id')::integer;
 WHEN 'finance' THEN SELECT deleted_at IS NULL INTO active FROM finance_boards WHERE id=(row_data->>'finance_board_id')::integer;
 WHEN 'meeting_area' THEN SELECT deleted_at IS NULL INTO active FROM meeting_areas WHERE id=(row_data->>'area_id')::integer FOR SHARE;
 WHEN 'meeting' THEN IF row_data->>'meeting_id' IS NOT NULL THEN active:=trash_live_meeting((row_data->>'meeting_id')::integer); END IF;
 WHEN 'topic' THEN active:=trash_live_topic((row_data->>'topic_id')::integer);
 WHEN 'group' THEN SELECT deleted_at IS NULL INTO active FROM groups WHERE id=(row_data->>'group_id')::integer;
 WHEN 'board_template' THEN SELECT deleted_at IS NULL INTO active FROM board_templates WHERE id=(row_data->>'template_id')::integer;
 WHEN 'finance_template' THEN SELECT deleted_at IS NULL INTO active FROM finance_templates WHERE id=(row_data->>'template_id')::integer;
 END CASE;
 IF TG_OP='DELETE' AND active IS NULL THEN RETURN OLD; END IF;
 IF active IS DISTINCT FROM true THEN RAISE EXCEPTION 'Die zugehörige Ressource liegt im Papierkorb oder ist nicht verfügbar.'; END IF;
 IF TG_OP='DELETE' THEN RETURN OLD; END IF; RETURN NEW;
END $$;
--> statement-breakpoint
-- Quellspalten der Finanzanträge stehen in einer Liste ohne Fremdschlüssel: Eine gelöschte Spalte
-- blieb darin stehen, und die Auswahl der Finanzanträge war dann dauerhaft leer. Eine leere Liste
-- bedeutet „alle Spalten“: Fällt die letzte Quellspalte weg, entfällt deshalb auch die Zielspalte, bis
-- die Verwaltung des Bereichs neu gewählt hat. Sonst würden plötzlich Karten aus jeder Spalte verschoben.
CREATE FUNCTION remove_deleted_finance_source() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE meeting_areas SET finance_source_status_ids = array_remove(finance_source_status_ids, OLD.id),
    finance_target_status_id = CASE WHEN cardinality(array_remove(finance_source_status_ids, OLD.id)) > 0 THEN finance_target_status_id END
    WHERE OLD.id = ANY (finance_source_status_ids);
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER remove_finance_source AFTER DELETE ON board_statuses FOR EACH ROW EXECUTE FUNCTION remove_deleted_finance_source();
--> statement-breakpoint
UPDATE meeting_areas a SET finance_source_status_ids = ARRAY(SELECT id FROM unnest(a.finance_source_status_ids) AS source(id) WHERE EXISTS (SELECT 1 FROM board_statuses s WHERE s.id = source.id)),
  finance_target_status_id = CASE WHEN EXISTS (SELECT 1 FROM board_statuses s WHERE s.id = ANY (a.finance_source_status_ids)) THEN a.finance_target_status_id END
  WHERE EXISTS (SELECT 1 FROM unnest(a.finance_source_status_ids) AS source(id) WHERE NOT EXISTS (SELECT 1 FROM board_statuses s WHERE s.id = source.id));
