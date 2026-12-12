CREATE TABLE `booking_access_token` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`booking_id` text NOT NULL,
	`purpose` text NOT NULL,
	`token_hash` text NOT NULL,
	`token_ciphertext` text NOT NULL,
	`revision` integer DEFAULT 0 NOT NULL,
	`expires_at` integer NOT NULL,
	`consumed_at` integer,
	`revoked_at` integer,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`booking_id`) REFERENCES `booking_record`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `booking_access_token_hash` ON `booking_access_token` (`token_hash`);--> statement-breakpoint
CREATE UNIQUE INDEX `booking_access_token_purpose` ON `booking_access_token` (`booking_id`,`purpose`);--> statement-breakpoint
CREATE INDEX `booking_access_token_owned_booking` ON `booking_access_token` (`organization_id`,`booking_id`,`id`);--> statement-breakpoint
CREATE TABLE `booking_notification` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`booking_id` text NOT NULL,
	`token_id` text,
	`kind` text NOT NULL,
	`booking_revision` integer NOT NULL,
	`revision` integer DEFAULT 0 NOT NULL,
	`state` text NOT NULL,
	`due_at` integer NOT NULL,
	`input_hash` text NOT NULL,
	`to_email` text NOT NULL,
	`template_data` text NOT NULL,
	`claim_token` text,
	`lease_until` integer DEFAULT 0 NOT NULL,
	`accepted_at` integer,
	`provider_id` text,
	`provider` text,
	`error_reason` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`booking_id`) REFERENCES `booking_record`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`token_id`) REFERENCES `booking_access_token`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `booking_notification_owned_booking` ON `booking_notification` (`organization_id`,`booking_id`,`created_at`,`id`);--> statement-breakpoint
CREATE INDEX `booking_notification_due` ON `booking_notification` (`state`,`due_at`,`id`);--> statement-breakpoint
CREATE INDEX `booking_notification_lease` ON `booking_notification` (`state`,`lease_until`,`id`);--> statement-breakpoint
CREATE TABLE `booking_operation` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`booking_id` text NOT NULL,
	`sequence` integer NOT NULL,
	`kind` text NOT NULL,
	`revision` integer DEFAULT 0 NOT NULL,
	`state` text NOT NULL,
	`authority_revision` integer NOT NULL,
	`config_revision` integer NOT NULL,
	`booking_revision` integer NOT NULL,
	`input_hash` text NOT NULL,
	`payload` text NOT NULL,
	`provider_receipt` text,
	`claim_token` text,
	`lease_until` integer DEFAULT 0 NOT NULL,
	`expires_at` integer NOT NULL,
	`dispatch_started_at` integer,
	`completed_at` integer,
	`last_checked_at` integer,
	`error_reason` text,
	`source_etag` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`booking_id`) REFERENCES `booking_record`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `booking_operation_sequence` ON `booking_operation` (`organization_id`,`booking_id`,`sequence`);--> statement-breakpoint
CREATE INDEX `booking_operation_owned_id` ON `booking_operation` (`organization_id`,`id`);--> statement-breakpoint
CREATE INDEX `booking_operation_due` ON `booking_operation` (`state`,`lease_until`,`id`);--> statement-breakpoint
CREATE TABLE `booking_record` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`event_type_id` text,
	`public_type_id` text NOT NULL,
	`event_type_revision` integer NOT NULL,
	`authority_id` text,
	`authority_revision` integer NOT NULL,
	`config` text NOT NULL,
	`guest_email` text NOT NULL,
	`guest_name` text NOT NULL,
	`guest_time_zone` text NOT NULL,
	`start` text NOT NULL,
	`end` text NOT NULL,
	`input_hash` text NOT NULL,
	`allow_invitation` integer NOT NULL,
	`allow_guest_email` integer NOT NULL,
	`consented_at` integer NOT NULL,
	`revision` integer DEFAULT 0 NOT NULL,
	`state` text NOT NULL,
	`verified_at` integer,
	`request_expires_at` integer NOT NULL,
	`google_calendar_id` text NOT NULL,
	`google_event_id` text NOT NULL,
	`account_subject` text NOT NULL,
	`selection` text NOT NULL,
	`confirmed_receipt` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`event_type_id`) REFERENCES `booking_event_type`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`authority_id`) REFERENCES `booking_service_authority`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `booking_record_owned_id` ON `booking_record` (`organization_id`,`id`);--> statement-breakpoint
CREATE INDEX `booking_record_owned_created` ON `booking_record` (`organization_id`,`created_at`,`id`);--> statement-breakpoint
CREATE INDEX `booking_record_expiration` ON `booking_record` (`state`,`request_expires_at`,`id`);--> statement-breakpoint
CREATE TABLE `booking_reservation` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`booking_id` text NOT NULL,
	`intent_id` text NOT NULL,
	`calendar_id` text NOT NULL,
	`busy_calendar_ids` text NOT NULL,
	`buffered_start` integer NOT NULL,
	`buffered_end` integer NOT NULL,
	`state` text NOT NULL,
	`expires_at` integer NOT NULL,
	`dispatch_started_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`booking_id`) REFERENCES `booking_record`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `booking_reservation_intent` ON `booking_reservation` (`intent_id`);--> statement-breakpoint
CREATE INDEX `booking_reservation_owned_booking` ON `booking_reservation` (`organization_id`,`booking_id`,`id`);--> statement-breakpoint
CREATE INDEX `booking_reservation_overlap` ON `booking_reservation` (`state`,`buffered_end`,`buffered_start`,`calendar_id`);--> statement-breakpoint
CREATE INDEX `booking_reservation_expiration` ON `booking_reservation` (`state`,`expires_at`,`id`);