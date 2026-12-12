CREATE TABLE `mail_domain_routing` (
	`domain_id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`catch_all_mailbox_id` text,
	`revision` integer DEFAULT 0 NOT NULL,
	FOREIGN KEY (`domain_id`) REFERENCES `mail_domain`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`catch_all_mailbox_id`) REFERENCES `mailbox`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
DROP INDEX `mail_inbound_id`;--> statement-breakpoint
CREATE UNIQUE INDEX `mail_inbound_id` ON `mail` (`mailbox_id`,`message_id`,`recipient`);