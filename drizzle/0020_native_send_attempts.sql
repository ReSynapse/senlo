CREATE TABLE `mail_send_attempt` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`mail_id` text,
	`mailbox_id` text,
	`origin` text NOT NULL,
	`state` text NOT NULL,
	`revision` integer DEFAULT 0 NOT NULL,
	`attempt_token` text,
	`lease_until` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL,
	`started_at` integer,
	`updated_at` integer NOT NULL,
	`initiated_by` text,
	`reason` text,
	`provider_message_id` text,
	`rfc_message_id` text,
	`acceptance_source` text,
	`review_outcome` text,
	`reviewed_by` text,
	`reviewed_at` integer,
	`snapshot` text NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`mail_id`) REFERENCES `mail`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`mailbox_id`) REFERENCES `mailbox`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`initiated_by`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`reviewed_by`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `send_attempt_due` ON `mail_send_attempt` (`state`,`lease_until`);--> statement-breakpoint
CREATE INDEX `send_attempt_mail` ON `mail_send_attempt` (`organization_id`,`mail_id`,`id`);--> statement-breakpoint
ALTER TABLE `mail` ADD `active_send_attempt_id` text;--> statement-breakpoint
ALTER TABLE `mail` ADD `send_revision` integer DEFAULT 0 NOT NULL;