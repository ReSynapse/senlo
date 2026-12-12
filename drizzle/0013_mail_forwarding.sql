CREATE TABLE `forward_delivery` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`mail_id` text,
	`mailbox_id` text,
	`destination_id` text,
	`destination_revision` integer NOT NULL,
	`address_snapshot` text NOT NULL,
	`envelope_from` text NOT NULL,
	`matching_rules` text NOT NULL,
	`state` text DEFAULT 'pending' NOT NULL,
	`phase` text DEFAULT 'idle' NOT NULL,
	`revision` integer DEFAULT 0 NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`next_attempt_at` integer NOT NULL,
	`lease_until` integer DEFAULT 0 NOT NULL,
	`attempt_token` text,
	`provider_message_id` text,
	`reason` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`mail_id`) REFERENCES `mail`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`mailbox_id`) REFERENCES `mailbox`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`destination_id`) REFERENCES `forward_destination`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `forward_delivery_once` ON `forward_delivery` (`mail_id`,`destination_id`);--> statement-breakpoint
CREATE INDEX `forward_delivery_due` ON `forward_delivery` (`state`,`next_attempt_at`);--> statement-breakpoint
CREATE INDEX `forward_delivery_org` ON `forward_delivery` (`organization_id`,`id`);--> statement-breakpoint
CREATE TABLE `forward_destination` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`address` text NOT NULL,
	`state` text DEFAULT 'pending' NOT NULL,
	`revision` integer DEFAULT 0 NOT NULL,
	`token_hash` text,
	`expires_at` integer NOT NULL,
	`sent_at` integer NOT NULL,
	`verified_at` integer,
	`verification_error` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `forward_destination_address` ON `forward_destination` (`organization_id`,`address`);--> statement-breakpoint
CREATE UNIQUE INDEX `forward_destination_token` ON `forward_destination` (`token_hash`);--> statement-breakpoint
CREATE INDEX `forward_destination_org` ON `forward_destination` (`organization_id`,`id`);--> statement-breakpoint
CREATE TABLE `forward_rule` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`mailbox_id` text NOT NULL,
	`destination_id` text NOT NULL,
	`name` text NOT NULL,
	`enabled` integer NOT NULL,
	`revision` integer DEFAULT 0 NOT NULL,
	`conditions` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`mailbox_id`) REFERENCES `mailbox`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`destination_id`) REFERENCES `forward_destination`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `forward_rule_org` ON `forward_rule` (`organization_id`,`id`);--> statement-breakpoint
CREATE INDEX `forward_rule_mailbox` ON `forward_rule` (`mailbox_id`,`enabled`);