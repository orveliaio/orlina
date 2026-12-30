-- Live-Meldungen nennen zusätzlich einen groben Bereich, damit offene Seiten nur bei
-- Änderungen neu laden, die sie betreffen. Weiterhin keine IDs, Namen oder Inhalte.
-- Nicht zugeordnete Tabellen (Freigaben, Gruppen, Boards, neue Tabellen …) melden „all“.
CREATE OR REPLACE FUNCTION notify_app_change() RETURNS trigger AS $$
DECLARE topic text := CASE
    WHEN TG_TABLE_NAME IN ('cards','card_activity','card_assignees','card_budget_positions','card_comments','card_meeting_links','attachments','attachment_folders','attachment_items','application_items','application_versions','feedback_submissions','board_numbering','user_task_prefs') THEN 'cards'
    WHEN TG_TABLE_NAME IN ('file_audit_log') THEN 'files'
    WHEN TG_TABLE_NAME IN ('cashbook_entries','cashbook_activity','cashbook_supplements','cashbook_working_files','cashbook_archive_jobs','cashbook_archive') THEN 'cashbooks'
    WHEN TG_TABLE_NAME IN ('finance_plan_items') THEN 'finance'
    WHEN TG_TABLE_NAME IN ('inventory_items','inventory_item_categories','inventory_options','inventory_loans','inventory_loan_items','inventory_defects','inventory_attachments','inventory_numbering') THEN 'inventory'
    WHEN TG_TABLE_NAME IN ('meetings','meeting_topics','meeting_topic_cards','meeting_topic_activity','meeting_documents','meeting_boards','meeting_result_protocols') THEN 'meetings'
    WHEN TG_TABLE_NAME IN ('resolutions') THEN 'resolutions'
    WHEN TG_TABLE_NAME IN ('roadmap_sections','roadmap_goals','roadmap_goal_assignees','roadmap_goal_steps','roadmap_goal_comments','roadmap_activity') THEN 'roadmaps'
    WHEN TG_TABLE_NAME IN ('email_outbox') THEN 'mail'
    ELSE 'all' END;
BEGIN
  IF TG_OP = 'UPDATE' AND TG_TABLE_NAME IN ('api_tokens','mcp_grants') THEN
    IF EXISTS (SELECT 1 FROM changed_rows n JOIN previous_rows o USING (id) WHERE (to_jsonb(n) - 'last_used_at') IS DISTINCT FROM (to_jsonb(o) - 'last_used_at')) THEN PERFORM pg_notify('app_change', topic); END IF;
  ELSIF EXISTS (SELECT 1 FROM changed_rows) THEN PERFORM pg_notify('app_change', topic);
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;
