ALTER TABLE `api_hub__runs` ADD `poll_until` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `api_hub__settings` ADD `revision` integer DEFAULT 0 NOT NULL;