ALTER TABLE `api_hub__runs` ADD `monid_dispatch_possible` integer DEFAULT false NOT NULL;
--> statement-breakpoint
-- Earlier versions did not retain dispatch history for pending jobs.
UPDATE `api_hub__runs` SET `monid_dispatch_possible` = 1 WHERE `gateway` = 'monid' AND `status` = 'pending';
