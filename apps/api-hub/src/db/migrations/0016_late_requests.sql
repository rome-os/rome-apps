CREATE TABLE `api_hub__refusals` (
	`request_id` text PRIMARY KEY NOT NULL,
	`created` integer NOT NULL
);
--> statement-breakpoint
ALTER TABLE `api_hub__accounts` ADD `change` text;