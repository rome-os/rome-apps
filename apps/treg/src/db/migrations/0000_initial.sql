CREATE TABLE `treg__calls` (
	`id` text PRIMARY KEY NOT NULL,
	`created_at` integer NOT NULL,
	`source` text NOT NULL,
	`endpoint` text NOT NULL,
	`status` text NOT NULL,
	`remote_id` text,
	`max_cost_usd` real NOT NULL,
	`cost_usd` real,
	`http_status` integer,
	`served_by` text,
	`served_via` text
);
--> statement-breakpoint
CREATE INDEX `treg__calls_created` ON `treg__calls` (`created_at`);--> statement-breakpoint
CREATE INDEX `treg__calls_remote` ON `treg__calls` (`remote_id`);--> statement-breakpoint
CREATE TABLE `treg__settings` (
	`id` integer PRIMARY KEY NOT NULL,
	`credential` text NOT NULL
);
