ALTER TABLE `api_hub__runs` ADD `monid_gateway_max` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `api_hub__runs` ADD `monid_vendor_max` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `api_hub__runs` ADD `monid_workspace_may_charge` integer DEFAULT false NOT NULL;
--> statement-breakpoint
-- Older pending rows cannot distinguish a workspace refusal from a successful call.
UPDATE `api_hub__runs` SET `monid_workspace_may_charge` = 1
WHERE `gateway` = 'monid' AND `status` = 'pending' AND `monid_dispatch_possible` = 1 AND `biller` != 'Monid';
