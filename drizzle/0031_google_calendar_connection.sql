CREATE TABLE `google_calendar_connection` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`state` text NOT NULL,
	`revision` integer DEFAULT 0 NOT NULL,
	`account_subject` text,
	`account_email` text,
	`scopes` text DEFAULT '[]' NOT NULL,
	`selection` text,
	`access_ciphertext` text,
	`refresh_ciphertext` text,
	`access_expires_at` integer,
	`refresh_expires_at` integer,
	`token_generation` integer DEFAULT 0 NOT NULL,
	`refresh_state` text DEFAULT 'idle' NOT NULL,
	`refresh_attempt_token` text,
	`refresh_lease_until` integer DEFAULT 0 NOT NULL,
	`active_connect_intent_id` text,
	`connected_by` text,
	`connected_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`connected_by`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `google_calendar_connection_org` ON `google_calendar_connection` (`organization_id`);--> statement-breakpoint
CREATE TABLE `google_calendar_oauth` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`user_id` text NOT NULL,
	`session_id` text NOT NULL,
	`channel` text NOT NULL,
	`connection_id` text NOT NULL,
	`connection_revision` integer NOT NULL,
	`state_hash` text NOT NULL,
	`verifier_ciphertext` text,
	`state` text NOT NULL,
	`claim_token` text,
	`lease_until` integer DEFAULT 0 NOT NULL,
	`expires_at` integer NOT NULL,
	`reason` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`connection_id`) REFERENCES `google_calendar_connection`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `google_calendar_oauth_state` ON `google_calendar_oauth` (`state_hash`);--> statement-breakpoint
CREATE INDEX `google_calendar_oauth_owner` ON `google_calendar_oauth` (`organization_id`,`user_id`,`id`);