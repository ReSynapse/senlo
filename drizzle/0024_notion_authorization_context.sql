ALTER TABLE `notion_oauth_state` ADD `session_id` text;--> statement-breakpoint
ALTER TABLE `notion_oauth_state` ADD `channel` text DEFAULT 'web' NOT NULL;