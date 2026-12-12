CREATE TABLE `public_address_reservation` (
	`address` text PRIMARY KEY NOT NULL,
	`user_id` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `public_address_reservation_user_id_unique` ON `public_address_reservation` (`user_id`);--> statement-breakpoint
CREATE TABLE `public_send_usage` (
	`attempt_id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `public_send_usage_user` ON `public_send_usage` (`user_id`,`created_at`);--> statement-breakpoint
DROP INDEX `order_domain_open`;--> statement-breakpoint
ALTER TABLE `domain_order` ADD `review_reason` text;--> statement-breakpoint
CREATE UNIQUE INDEX `order_domain_open` ON `domain_order` (`domain_id`) WHERE "domain_order"."state" IN ('awaiting_payment', 'paid', 'registering');