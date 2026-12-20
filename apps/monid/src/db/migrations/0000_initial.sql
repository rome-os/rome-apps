CREATE TABLE `monid__calls` (
	`id` text PRIMARY KEY NOT NULL,
	`created_at` integer NOT NULL,
	`source` text NOT NULL,
	`endpoint` text NOT NULL,
	`status` text NOT NULL,
	`remote_id` text,
	`max_cost_usd` real NOT NULL,
	`cost_usd` real,
	`http_status` integer,
	`provider_status` integer
);
--> statement-breakpoint
CREATE INDEX `monid__calls_created` ON `monid__calls` (`created_at`);--> statement-breakpoint
CREATE INDEX `monid__calls_remote` ON `monid__calls` (`remote_id`);--> statement-breakpoint
CREATE TABLE `monid__settings` (
	`id` integer PRIMARY KEY NOT NULL,
	`credential` text NOT NULL
);
