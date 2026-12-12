CREATE TABLE `booking_event_type` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`public_id` text NOT NULL,
	`authority_id` text,
	`authority_revision` integer NOT NULL,
	`revision` integer DEFAULT 0 NOT NULL,
	`state` text NOT NULL,
	`config` text NOT NULL,
	`created_by` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`authority_id`) REFERENCES `booking_service_authority`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`created_by`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `booking_event_type_public_id` ON `booking_event_type` (`public_id`);--> statement-breakpoint
CREATE INDEX `booking_event_type_owned_id` ON `booking_event_type` (`organization_id`,`id`);--> statement-breakpoint
CREATE INDEX `booking_event_type_owned_updated` ON `booking_event_type` (`organization_id`,`updated_at`,`id`);--> statement-breakpoint
CREATE TABLE `booking_service_authority` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`revision` integer DEFAULT 0 NOT NULL,
	`state` text NOT NULL,
	`approved_by` text,
	`approved_at` integer NOT NULL,
	`revoked_at` integer,
	`connection_id` text,
	`connection_revision` integer NOT NULL,
	`token_generation` integer NOT NULL,
	`account_subject` text NOT NULL,
	`account_email` text NOT NULL,
	`selection` text NOT NULL,
	`allow_invitations` integer NOT NULL,
	`allow_guest_email` integer NOT NULL,
	`input_hash` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`approved_by`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`connection_id`) REFERENCES `google_calendar_connection`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `booking_service_authority_org` ON `booking_service_authority` (`organization_id`);