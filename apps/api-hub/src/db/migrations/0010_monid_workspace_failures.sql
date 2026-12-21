-- Earlier pending runs cannot distinguish a billable workspace error from a refusal.
UPDATE `api_hub__runs` SET `monid_workspace_may_charge` = 1
WHERE `gateway` = 'monid' AND `status` = 'pending' AND `actual` IS NULL
  AND `biller` != 'Monid' AND `monid_dispatch_possible` = 1;
