CREATE TABLE `address_grant` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`domain_id` text NOT NULL,
	`address` text NOT NULL,
	`name` text NOT NULL,
	`email` text NOT NULL,
	`state` text DEFAULT 'pending' NOT NULL,
	`inviter_id` text,
	`user_id` text,
	`mailbox_id` text,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`decided_at` integer,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`domain_id`) REFERENCES `mail_domain`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`inviter_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`mailbox_id`) REFERENCES `mailbox`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `address_grant_org` ON `address_grant` (`organization_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `address_grant_mailbox` ON `address_grant` (`mailbox_id`);--> statement-breakpoint
CREATE INDEX `address_grant_email` ON `address_grant` (`email`,`state`);--> statement-breakpoint
CREATE UNIQUE INDEX `address_grant_pending_address` ON `address_grant` (`address`) WHERE "address_grant"."state" = 'pending';