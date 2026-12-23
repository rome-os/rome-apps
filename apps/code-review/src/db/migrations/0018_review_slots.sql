-- slot_seen_at: when the process running this review last reported in. NULL means the review holds no slot.
-- The other two carry the request to a review that starts after waiting.
ALTER TABLE `repo_guardian__pr_reviews` ADD COLUMN `slot_seen_at` text;
--> statement-breakpoint
ALTER TABLE `repo_guardian__pr_reviews` ADD COLUMN `trigger_comment_id` integer;
--> statement-breakpoint
ALTER TABLE `repo_guardian__pr_reviews` ADD COLUMN `request_note` text;
--> statement-breakpoint
-- The previous version already dispatched these, so they take a slot now and do
-- not start twice. It never gives a slot back, so reviews it already runs get none.
UPDATE `repo_guardian__pr_reviews` SET `slot_seen_at` = `started_at` WHERE `status` = 'queued';
