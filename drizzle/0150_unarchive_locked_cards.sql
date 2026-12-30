-- Alt-archivierte Karten (Done-Sweep vor Umwandlung eines Bestandsboards), die bereits
-- gesperrt wurden, ließen sich wegen enforce_card_freeze() weder zurückholen noch ins
-- Folgejahr übertragen. Das Aufheben einer Alt-Archivierung (archived_at -> NULL) bleibt
-- zulässig, während ein erneutes Archivieren gesperrter Karten weiterhin blockiert wird.
CREATE OR REPLACE FUNCTION public.enforce_card_freeze()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE transferable text[] := ARRAY['status_id','position','updated_at','done_since','public_status_id','nextcloud_link','archive_pending','archive_first_failed_at','archive_last_attempt_at','archive_last_error','amendment_seen_at'];
BEGIN
 IF TG_OP='DELETE' AND trash_purge_allows(TG_TABLE_NAME,to_jsonb(OLD)) THEN RETURN OLD; END IF;
 IF TG_OP='UPDATE' AND trash_fk_cleanup_allows(TG_TABLE_NAME,to_jsonb(OLD),to_jsonb(NEW)) THEN RETURN NEW; END IF;
 IF TG_OP='DELETE' THEN
  IF OLD.locked_at IS NOT NULL THEN RAISE EXCEPTION 'Diese Karte ist dauerhaft gesperrt.' USING ERRCODE='23514'; END IF;
  RETURN OLD;
 END IF;
 IF TG_OP='UPDATE' AND current_setting('orlina.year_transfer', true) = OLD.id::text THEN transferable := array_append(transferable, 'board_id'); END IF;
 IF TG_OP='UPDATE' AND OLD.archived_at IS NOT NULL AND NEW.archived_at IS NULL THEN transferable := array_append(transferable, 'archived_at'); END IF;
 IF TG_OP='UPDATE' AND OLD.locked_at IS NOT NULL THEN
  IF (to_jsonb(NEW)-transferable) IS DISTINCT FROM (to_jsonb(OLD)-transferable) THEN
   RAISE EXCEPTION 'Diese Karte ist dauerhaft gesperrt.' USING ERRCODE='23514';
  END IF;
  IF OLD.nextcloud_link IS NOT NULL AND NEW.nextcloud_link IS DISTINCT FROM OLD.nextcloud_link THEN
   RAISE EXCEPTION 'Der Archivverweis einer gesperrten Karte ist unveränderlich.' USING ERRCODE='23514';
  END IF;
 END IF;
 IF NEW.locked_at IS NOT NULL THEN
  NEW.public_status_id:=NEW.status_id;
 ELSIF EXISTS(SELECT 1 FROM board_statuses s JOIN boards b ON b.id=s.board_id WHERE s.id=NEW.status_id AND s.is_lock_column AND b.is_application_board) THEN
  IF TG_OP='INSERT' THEN NEW.public_status_id:=NULL;
  ELSE NEW.public_status_id:=OLD.public_status_id; END IF;
 ELSE NEW.public_status_id:=NEW.status_id;
 END IF;
 RETURN NEW;
END $function$
;
--> statement-breakpoint
UPDATE cards c
SET archived_at = NULL, done_since = NULL
FROM boards b
WHERE c.board_id = b.id
  AND c.locked_at IS NOT NULL
  AND c.archived_at IS NOT NULL
  AND c.deleted_at IS NULL
  AND b.closed_at IS NULL
  AND trash_live_board(c.board_id);
