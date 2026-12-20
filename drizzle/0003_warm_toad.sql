ALTER TABLE `segments` ADD `translation_anchor_id` text;--> statement-breakpoint
UPDATE `segments`
SET `translation_anchor_id` = (
	SELECT `anchor`.`id`
	FROM `segments` AS `anchor`, json_each(`anchor`.`translation_group`) AS `source`
	WHERE `anchor`.`classroom_id` = `segments`.`classroom_id`
		AND `anchor`.`owner` = `segments`.`owner`
		AND `anchor`.`translation_group` <> '[]'
		AND `source`.`value` = `segments`.`id`
	LIMIT 1
)
WHERE `translation_anchor_id` IS NULL;--> statement-breakpoint
CREATE INDEX `idx_segments_classroom_anchor` ON `segments` (`classroom_id`,`translation_anchor_id`);