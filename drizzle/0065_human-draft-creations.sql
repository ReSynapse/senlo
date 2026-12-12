CREATE TABLE `mail_draft_creation` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`user_id` text NOT NULL,
	`request_id` text NOT NULL,
	`mail_id` text,
	`state` text NOT NULL,
	`input_hash` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `mail_draft_creation_request` ON `mail_draft_creation` (`user_id`,`organization_id`,`request_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `mail_draft_creation_target` ON `mail_draft_creation` (`mail_id`);