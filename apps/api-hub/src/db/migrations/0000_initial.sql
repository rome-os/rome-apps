CREATE TABLE `api_hub__accounts` (
	`gateway` text PRIMARY KEY NOT NULL,
	`encrypted` text,
	`revision` text NOT NULL,
	`enabled` integer DEFAULT true NOT NULL
);
--> statement-breakpoint
CREATE TABLE `api_hub__endpoints` (
	`rowid` integer PRIMARY KEY NOT NULL,
	`route_id` text NOT NULL,
	`gateway` text NOT NULL,
	`entry` text NOT NULL,
	`updated` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `api_hub__endpoints_route_id_unique` ON `api_hub__endpoints` (`route_id`);--> statement-breakpoint
CREATE INDEX `api_hub__by_gateway` ON `api_hub__endpoints` (`gateway`,`updated`);--> statement-breakpoint
CREATE TABLE `api_hub__runs` (
	`id` text PRIMARY KEY NOT NULL,
	`request_id` text NOT NULL,
	`digest` text NOT NULL,
	`route_id` text NOT NULL,
	`operation` text NOT NULL,
	`gateway` text NOT NULL,
	`provider` text NOT NULL,
	`biller` text NOT NULL,
	`revision` text NOT NULL,
	`created` integer NOT NULL,
	`submitted` integer,
	`completed` integer,
	`status` text NOT NULL,
	`source` text NOT NULL,
	`reserved` integer NOT NULL,
	`actual` integer,
	`remote_id` text,
	`approval` text,
	`output` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX `api_hub__runs_request_id_unique` ON `api_hub__runs` (`request_id`);--> statement-breakpoint
CREATE INDEX `api_hub__frequency` ON `api_hub__runs` (`route_id`,`status`,`completed`);--> statement-breakpoint
CREATE INDEX `api_hub__budget` ON `api_hub__runs` (`submitted`);--> statement-breakpoint
CREATE INDEX `api_hub__recent` ON `api_hub__runs` (`created`);--> statement-breakpoint
CREATE TABLE `api_hub__settings` (
	`id` integer PRIMARY KEY NOT NULL,
	`policy` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `api_hub__sync` (
	`gateway` text PRIMARY KEY NOT NULL,
	`updated` integer,
	`cursor` text,
	`checkpoint` integer,
	`error` text,
	`lease` integer DEFAULT 0 NOT NULL
);

--> statement-breakpoint
CREATE VIRTUAL TABLE api_hub__search USING fts5(terms, tokenize='unicode61');
