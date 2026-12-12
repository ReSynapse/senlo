CREATE TABLE `agent_draft_operation` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`organization_id` text NOT NULL,
	`client_key` text NOT NULL,
	`request_id` text NOT NULL,
	`kind` text NOT NULL,
	`intent` text NOT NULL,
	`mail_id` text NOT NULL,
	`applied_revision` integer NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `agent_draft_operation_request` ON `agent_draft_operation` (`user_id`,`organization_id`,`client_key`,`request_id`);