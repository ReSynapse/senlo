CREATE TABLE `notion_connection` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`state` text NOT NULL,
	`revision` integer DEFAULT 0 NOT NULL,
	`workspace_id` text,
	`workspace_name` text,
	`bot_id` text,
	`access_ciphertext` text,
	`refresh_ciphertext` text,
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
CREATE UNIQUE INDEX `notion_connection_org` ON `notion_connection` (`organization_id`);--> statement-breakpoint
CREATE INDEX `notion_connection_refresh` ON `notion_connection` (`refresh_state`,`refresh_lease_until`);--> statement-breakpoint
CREATE TABLE `notion_mapping` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`connection_id` text NOT NULL,
	`workspace_id` text NOT NULL,
	`data_source_id` text NOT NULL,
	`data_source_name` text NOT NULL,
	`project_data_source_id` text,
	`fields` text NOT NULL,
	`schema_hash` text NOT NULL,
	`enabled` integer DEFAULT false NOT NULL,
	`revision` integer DEFAULT 0 NOT NULL,
	`created_by` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`connection_id`) REFERENCES `notion_connection`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`created_by`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `notion_mapping_org` ON `notion_mapping` (`organization_id`);--> statement-breakpoint
CREATE TABLE `notion_oauth_state` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`user_id` text NOT NULL,
	`connection_id` text NOT NULL,
	`connection_revision` integer NOT NULL,
	`state_hash` text NOT NULL,
	`state` text NOT NULL,
	`revision` integer DEFAULT 0 NOT NULL,
	`claim_token` text,
	`lease_until` integer DEFAULT 0 NOT NULL,
	`expires_at` integer NOT NULL,
	`grant_hash` text,
	`reason` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`completed_at` integer,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`connection_id`) REFERENCES `notion_connection`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `notion_oauth_state_hash` ON `notion_oauth_state` (`state_hash`);--> statement-breakpoint
CREATE INDEX `notion_oauth_owner` ON `notion_oauth_state` (`organization_id`,`user_id`,`id`);--> statement-breakpoint
CREATE INDEX `notion_oauth_expiry` ON `notion_oauth_state` (`state`,`expires_at`);--> statement-breakpoint
CREATE TABLE `notion_task` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`mail_id` text,
	`source_mail_id` text NOT NULL,
	`source_identity` text NOT NULL,
	`workspace_id` text NOT NULL,
	`data_source_id` text NOT NULL,
	`connection_id` text,
	`reference` text NOT NULL,
	`state` text DEFAULT 'open' NOT NULL,
	`revision` integer DEFAULT 0 NOT NULL,
	`active_attempt_id` text,
	`page_id` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`mail_id`) REFERENCES `mail`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`connection_id`) REFERENCES `notion_connection`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `notion_task_source` ON `notion_task` (`organization_id`,`data_source_id`,`source_identity`);--> statement-breakpoint
CREATE UNIQUE INDEX `notion_task_reference` ON `notion_task` (`reference`);--> statement-breakpoint
CREATE INDEX `notion_task_mail` ON `notion_task` (`organization_id`,`mail_id`,`data_source_id`);--> statement-breakpoint
CREATE TABLE `notion_task_attempt` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`task_id` text NOT NULL,
	`connection_id` text,
	`mapping_id` text,
	`mapping_revision` integer NOT NULL,
	`token_generation` integer NOT NULL,
	`initiated_by` text,
	`state` text NOT NULL,
	`revision` integer DEFAULT 0 NOT NULL,
	`input_hash` text NOT NULL,
	`payload` text NOT NULL,
	`attempt_token` text,
	`lease_until` integer DEFAULT 0 NOT NULL,
	`page_id` text,
	`evidence_page_ids` text NOT NULL,
	`reason` text,
	`created_at` integer NOT NULL,
	`started_at` integer,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`task_id`) REFERENCES `notion_task`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`connection_id`) REFERENCES `notion_connection`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`mapping_id`) REFERENCES `notion_mapping`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`initiated_by`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `notion_attempt_task` ON `notion_task_attempt` (`organization_id`,`task_id`,`id`);--> statement-breakpoint
CREATE INDEX `notion_attempt_due` ON `notion_task_attempt` (`state`,`lease_until`);