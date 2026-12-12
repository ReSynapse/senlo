CREATE TABLE `domain_purchase_lock` (
	`name` text PRIMARY KEY NOT NULL,
	`order_id` text NOT NULL,
	FOREIGN KEY (`order_id`) REFERENCES `domain_order`(`id`) ON UPDATE no action ON DELETE cascade
);
