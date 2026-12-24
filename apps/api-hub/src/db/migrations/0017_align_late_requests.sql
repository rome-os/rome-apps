-- An early build of 0.3.0 was installed without 0011, which is dated before its own migrations.
-- This brings it to the same schema and changes nothing elsewhere, except that every connection
-- gets a new last change. A request that was sent before the upgrade then no longer matches it.
CREATE TABLE IF NOT EXISTS `api_hub__refusals` (
	`request_id` text PRIMARY KEY NOT NULL,
	`created` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `api_hub__accounts_next` (
	`gateway` text PRIMARY KEY NOT NULL,
	`encrypted` text,
	`revision` text NOT NULL,
	`enabled` integer DEFAULT true NOT NULL,
	`change` text
);
--> statement-breakpoint
INSERT INTO `api_hub__accounts_next` (`gateway`, `encrypted`, `revision`, `enabled`, `change`)
SELECT `gateway`, `encrypted`, `revision`, `enabled`, lower(hex(randomblob(16))) FROM `api_hub__accounts`;
--> statement-breakpoint
DROP TABLE `api_hub__accounts`;
--> statement-breakpoint
ALTER TABLE `api_hub__accounts_next` RENAME TO `api_hub__accounts`;
