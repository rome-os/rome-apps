-- A lost submission response used to leave no interruption marker.
UPDATE `api_hub__runs` SET `monid_poll_state` = 'interrupted'
WHERE `gateway` = 'monid' AND `status` = 'unknown' AND `submitted` IS NOT NULL
  AND `actual` IS NULL AND `remote_id` IS NULL;
--> statement-breakpoint
-- Earlier pending workspace runs did not retain billed units separately from dispatch.
UPDATE `api_hub__runs` SET `monid_workspace_may_charge` = 1
WHERE `gateway` = 'monid' AND `status` = 'pending' AND `actual` IS NULL
  AND `biller` != 'Monid' AND `monid_dispatch_possible` = 1;
