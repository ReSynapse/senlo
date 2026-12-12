CREATE TABLE `calendar_event_attendee` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`event_id` text NOT NULL,
	`email` text NOT NULL,
	`name` text DEFAULT '' NOT NULL,
	`role` text DEFAULT 'required' NOT NULL,
	`status` text DEFAULT 'needs-action' NOT NULL,
	`responded_at` integer,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`event_id`) REFERENCES `calendar_event`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `calendar_event_attendee_email` ON `calendar_event_attendee` (`event_id`,`email`);--> statement-breakpoint
CREATE TABLE `calendar_event_meeting` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`event_id` text,
	`uid` text NOT NULL,
	`sequence` integer DEFAULT 0 NOT NULL,
	`role` text NOT NULL,
	`organizer_email` text DEFAULT '' NOT NULL,
	`organizer_name` text DEFAULT '' NOT NULL,
	`self_email` text DEFAULT '' NOT NULL,
	`self_status` text DEFAULT 'needs-action' NOT NULL,
	`cancelled` integer DEFAULT false NOT NULL,
	`sent_sequence` integer,
	`declined_mail_id` text,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`event_id`) REFERENCES `calendar_event`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`declined_mail_id`) REFERENCES `mail`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `calendar_event_meeting_uid` ON `calendar_event_meeting` (`organization_id`,`uid`);--> statement-breakpoint
CREATE INDEX `calendar_event_meeting_event` ON `calendar_event_meeting` (`event_id`);