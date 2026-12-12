CREATE TABLE `mail_domain` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`name` text NOT NULL,
	`verification_token` text NOT NULL,
	`state` text DEFAULT 'pending' NOT NULL,
	`zone_id` text,
	`nameservers` text DEFAULT '[]' NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `domain_org_name` ON `mail_domain` (`organization_id`,`name`);--> statement-breakpoint
CREATE TABLE `domain_claim` (
	`name` text PRIMARY KEY NOT NULL,
	`domain_id` text NOT NULL,
	FOREIGN KEY (`domain_id`) REFERENCES `mail_domain`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `domain_order` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`domain_id` text NOT NULL,
	`amount` integer NOT NULL,
	`renewal_amount` integer NOT NULL,
	`currency` text DEFAULT 'usd' NOT NULL,
	`state` text DEFAULT 'awaiting_payment' NOT NULL,
	`checkout_id` text,
	`polar_order_id` text,
	`registrant_contact` text NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`domain_id`) REFERENCES `mail_domain`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `domain_order_polar_order_id_unique` ON `domain_order` (`polar_order_id`);--> statement-breakpoint
CREATE INDEX `order_org` ON `domain_order` (`organization_id`);