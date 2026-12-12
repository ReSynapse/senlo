ALTER TABLE `google_calendar_connection` ADD `publishing_authorized` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `google_calendar_connection` ADD `publishing_generation` integer;--> statement-breakpoint
ALTER TABLE `google_calendar_oauth` ADD `purpose` text DEFAULT 'connect' NOT NULL;--> statement-breakpoint
ALTER TABLE `google_calendar_oauth` ADD `expected_subject` text;--> statement-breakpoint
ALTER TABLE `google_calendar_oauth` ADD `expected_token_generation` integer;