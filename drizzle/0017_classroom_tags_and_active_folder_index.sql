CREATE INDEX IF NOT EXISTS `idx_classrooms_owner_active_folder_created` ON `classrooms` (`owner`,`folder_id`,`created_at` DESC,`id` DESC) WHERE `deleted_at` IS NULL;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `classroom_tags` (
	`owner` text NOT NULL,
	`classroom_id` text NOT NULL,
	`tag_lower` text NOT NULL,
	`display_tag` text NOT NULL,
	`is_active` integer DEFAULT 1 NOT NULL,
	PRIMARY KEY(`owner`,`tag_lower`,`classroom_id`),
	FOREIGN KEY (`classroom_id`) REFERENCES `classrooms`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `idx_classroom_tags_owner_active_tag` ON `classroom_tags` (`owner`,`tag_lower`,`display_tag`) WHERE `is_active` = 1;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `idx_classroom_tags_owner_classroom` ON `classroom_tags` (`owner`,`classroom_id`);
--> statement-breakpoint
INSERT OR IGNORE INTO `classroom_tags` (`owner`,`classroom_id`,`tag_lower`,`display_tag`,`is_active`)
SELECT
	c.`owner`,
	c.`id`,
	LOWER(TRIM(je.`value`)),
	TRIM(je.`value`),
	CASE WHEN c.`deleted_at` IS NULL THEN 1 ELSE 0 END
FROM `classrooms` AS c,
	json_each(CASE WHEN json_valid(c.`tags`) AND json_type(c.`tags`) = 'array' THEN c.`tags` ELSE '[]' END) AS je
WHERE c.`tags` <> '[]'
	AND je.`type` = 'text'
	AND LENGTH(TRIM(je.`value`)) > 0;
