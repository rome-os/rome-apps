-- Earlier pending jobs may have lost their acceptance price before 0005.
UPDATE `api_hub__runs` SET `monid_ceiling_lost` = 1
WHERE `gateway` = 'monid' AND `status` = 'pending' AND `actual` IS NULL;
