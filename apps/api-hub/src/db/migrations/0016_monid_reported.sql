ALTER TABLE `api_hub__runs` ADD `monid_reported_max` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
UPDATE `api_hub__runs` SET `monid_reported_max` = max(
  CASE WHEN `monid_gateway_max` <= 1000000000000 THEN `monid_gateway_max` ELSE 0 END,
  CASE WHEN `monid_vendor_max` <= 1000000000000 THEN `monid_vendor_max` ELSE 0 END
);
