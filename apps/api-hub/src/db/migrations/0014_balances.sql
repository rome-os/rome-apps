CREATE TABLE `api_hub__adjustments` (
	`id` integer PRIMARY KEY NOT NULL,
	`gateway` text NOT NULL,
	`revision` text NOT NULL,
	`created` integer NOT NULL,
	`amount` integer NOT NULL,
	`counted` integer NOT NULL,
	`balance` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `api_hub__adjusted` ON `api_hub__adjustments` (`created`);--> statement-breakpoint
CREATE TABLE `api_hub__balances` (
	`gateway` text PRIMARY KEY NOT NULL,
	`revision` text NOT NULL,
	`balance` integer,
	`ledger` integer DEFAULT 0 NOT NULL,
	`checked` integer,
	`attempted` integer NOT NULL,
	`error` text
);
--> statement-breakpoint
ALTER TABLE `api_hub__runs` ADD `reconciled` integer;