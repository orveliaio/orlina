CREATE OR REPLACE FUNCTION trash_purge_allows(relation_name text, old_row jsonb) RETURNS boolean LANGUAGE plpgsql STABLE AS $$
DECLARE entry trash_entries; parameter text;
BEGIN
 parameter:=current_setting('orlina.trash_purge',true);
 IF parameter IS NULL OR parameter !~ '^[0-9]+$' THEN RETURN false; END IF;
 SELECT * INTO entry FROM trash_entries WHERE id=parameter::integer AND state='trashed';
 IF NOT FOUND THEN RETURN false; END IF;
 -- Only numeric IDs can be root entities. UUID budget positions belong to the
 -- purge scope through card_id, just like rows without a separate primary key.
 IF jsonb_typeof(old_row->'id') = 'number' THEN
  IF trash_scope_contains(entry,relation_name,(old_row->>'id')::integer) THEN RETURN true; END IF;
 END IF;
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
