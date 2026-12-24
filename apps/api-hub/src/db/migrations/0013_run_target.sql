ALTER TABLE `api_hub__runs` ADD `target` text;--> statement-breakpoint
ALTER TABLE `api_hub__runs` ADD `metered` integer DEFAULT false NOT NULL;