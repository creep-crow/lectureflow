ALTER TABLE `segments` ADD `translation_anchor_id` text;--> statement-breakpoint
UPDATE `segments`
SET `translation_anchor_id` = `member_anchors`.`anchor_id`
FROM (
	SELECT
		`anchor`.`classroom_id`,
		`anchor`.`owner`,
		`source`.`value` AS `segment_id`,
		MIN(`anchor`.`id`) AS `anchor_id`
	FROM `segments` AS `anchor`, json_each(`anchor`.`translation_group`) AS `source`
	WHERE `anchor`.`translation_group` <> '[]'
	GROUP BY `anchor`.`classroom_id`, `anchor`.`owner`, `source`.`value`
) AS `member_anchors`
WHERE `segments`.`translation_anchor_id` IS NULL
	AND `segments`.`id` = `member_anchors`.`segment_id`
	AND `segments`.`classroom_id` = `member_anchors`.`classroom_id`
	AND `segments`.`owner` = `member_anchors`.`owner`;--> statement-breakpoint
CREATE INDEX `idx_segments_classroom_anchor` ON `segments` (`classroom_id`,`translation_anchor_id`);