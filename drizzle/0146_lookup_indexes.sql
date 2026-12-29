-- Fehlende Indizes auf den am häufigsten abgefragten Verweisen. Ohne sie liest jede
-- Kartenansicht und jedes endgültige Löschen die ganze Tabelle.
CREATE INDEX IF NOT EXISTS attachments_card_id_idx ON attachments (card_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS attachments_path_idx ON attachments (path);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS attachments_original_path_idx ON attachments (original_path) WHERE original_path IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS card_activity_card_id_idx ON card_activity (card_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS card_comments_card_id_idx ON card_comments (card_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS card_assignees_user_id_idx ON card_assignees (user_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS cards_board_id_idx ON cards (board_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS cards_status_id_idx ON cards (status_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS cashbook_activity_entry_id_idx ON cashbook_activity (entry_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS cashbook_activity_cashbook_id_idx ON cashbook_activity (cashbook_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS finance_plan_items_finance_board_id_idx ON finance_plan_items (finance_board_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS inventory_items_board_id_idx ON inventory_items (board_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS inventory_loans_item_id_idx ON inventory_loans (item_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS inventory_loans_card_id_idx ON inventory_loans (card_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS inventory_loan_items_item_id_idx ON inventory_loan_items (item_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS inventory_attachments_item_id_idx ON inventory_attachments (item_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS meeting_documents_topic_id_idx ON meeting_documents (topic_id);
