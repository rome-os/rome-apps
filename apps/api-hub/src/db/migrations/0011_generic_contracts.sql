-- Cached listings were marked runnable from a fixed list. The live contract now decides
-- on every call, so make them available and refresh the whole catalog on the next start.
UPDATE `api_hub__endpoints`
SET `entry` = json_remove(json_set(`entry`, '$.supported', json('true'), '$.detailed', json('false'), '$.effect', 'unknown', '$.fields', json('[]')), '$.identity')
WHERE `entry` NOT LIKE '%Listing unavailable at last check.%';--> statement-breakpoint
UPDATE `api_hub__sync` SET `updated` = NULL, `cursor` = NULL, `checkpoint` = NULL;
