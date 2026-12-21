ALTER TABLE `api_hub__runs` ADD `monid_poll_state` text;--> statement-breakpoint
ALTER TABLE `api_hub__runs` ADD `pause_revision` integer;--> statement-breakpoint
CREATE INDEX `api_hub__pause` ON `api_hub__runs` (`pause_revision`) WHERE "api_hub__runs"."pause_revision" is not null;
--> statement-breakpoint
-- Older versions could release the lease even after both receipt writes failed.
UPDATE `api_hub__runs` SET `monid_poll_state` = 'interrupted'
WHERE `gateway` = 'monid' AND `status` = 'pending' AND `actual` IS NULL;
