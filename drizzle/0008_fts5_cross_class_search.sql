CREATE VIRTUAL TABLE IF NOT EXISTS `classroom_search_fts` USING fts5(
	owner UNINDEXED,
	classroom_id UNINDEXED,
	source_type UNINDEXED,
	source_id UNINDEXED,
	offset_ms UNINDEXED,
	content,
	tokenize='trigram'
);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `classroom_search_fts_keys` (
	`doc_id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`owner` text NOT NULL,
	`classroom_id` text NOT NULL,
	`source_type` text NOT NULL,
	`source_id` text NOT NULL
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `idx_classroom_search_fts_keys_lookup` ON `classroom_search_fts_keys` (`owner`,`classroom_id`,`source_id`,`source_type`);--> statement-breakpoint
DELETE FROM `classroom_search_fts`;--> statement-breakpoint
DELETE FROM `classroom_search_fts_keys`;--> statement-breakpoint
INSERT INTO `classroom_search_fts_keys` (`owner`, `classroom_id`, `source_type`, `source_id`)
SELECT `owner`, `id`, 'title', `id`
FROM `classrooms`
WHERE length(trim(`title`)) > 0;--> statement-breakpoint
INSERT INTO `classroom_search_fts_keys` (`owner`, `classroom_id`, `source_type`, `source_id`)
SELECT `owner`, `id`, 'notes', `id`
FROM `classrooms`
WHERE length(trim(`notes`)) > 0;--> statement-breakpoint
INSERT INTO `classroom_search_fts_keys` (`owner`, `classroom_id`, `source_type`, `source_id`)
SELECT `owner`, `classroom_id`, 'english', `id`
FROM `segments`
WHERE length(trim(`english`)) > 0;--> statement-breakpoint
INSERT INTO `classroom_search_fts_keys` (`owner`, `classroom_id`, `source_type`, `source_id`)
SELECT `owner`, `classroom_id`, 'chinese', `id`
FROM `segments`
WHERE length(trim(`chinese`)) > 0;--> statement-breakpoint
INSERT INTO `classroom_search_fts_keys` (`owner`, `classroom_id`, `source_type`, `source_id`)
SELECT `owner`, `classroom_id`, 'summary', `id`
FROM `analyses`
WHERE length(trim(`content`)) > 0 OR length(trim(`title`)) > 0;--> statement-breakpoint
INSERT INTO `classroom_search_fts` (`rowid`, `owner`, `classroom_id`, `source_type`, `source_id`, `offset_ms`, `content`)
SELECT k.`doc_id`, c.`owner`, c.`id`, 'title', c.`id`, NULL, c.`title`
FROM `classrooms` AS c
JOIN `classroom_search_fts_keys` AS k
	ON k.`owner` = c.`owner` AND k.`classroom_id` = c.`id` AND k.`source_id` = c.`id` AND k.`source_type` = 'title'
WHERE length(trim(c.`title`)) > 0;--> statement-breakpoint
INSERT INTO `classroom_search_fts` (`rowid`, `owner`, `classroom_id`, `source_type`, `source_id`, `offset_ms`, `content`)
SELECT k.`doc_id`, c.`owner`, c.`id`, 'notes', c.`id`, NULL, c.`notes`
FROM `classrooms` AS c
JOIN `classroom_search_fts_keys` AS k
	ON k.`owner` = c.`owner` AND k.`classroom_id` = c.`id` AND k.`source_id` = c.`id` AND k.`source_type` = 'notes'
WHERE length(trim(c.`notes`)) > 0;--> statement-breakpoint
INSERT INTO `classroom_search_fts` (`rowid`, `owner`, `classroom_id`, `source_type`, `source_id`, `offset_ms`, `content`)
SELECT k.`doc_id`, s.`owner`, s.`classroom_id`, 'english', s.`id`, s.`offset_ms`, s.`english`
FROM `segments` AS s
JOIN `classroom_search_fts_keys` AS k
	ON k.`owner` = s.`owner` AND k.`classroom_id` = s.`classroom_id` AND k.`source_id` = s.`id` AND k.`source_type` = 'english'
WHERE length(trim(s.`english`)) > 0;--> statement-breakpoint
INSERT INTO `classroom_search_fts` (`rowid`, `owner`, `classroom_id`, `source_type`, `source_id`, `offset_ms`, `content`)
SELECT k.`doc_id`, s.`owner`, s.`classroom_id`, 'chinese', s.`id`, s.`offset_ms`, s.`chinese`
FROM `segments` AS s
JOIN `classroom_search_fts_keys` AS k
	ON k.`owner` = s.`owner` AND k.`classroom_id` = s.`classroom_id` AND k.`source_id` = s.`id` AND k.`source_type` = 'chinese'
WHERE length(trim(s.`chinese`)) > 0;--> statement-breakpoint
INSERT INTO `classroom_search_fts` (`rowid`, `owner`, `classroom_id`, `source_type`, `source_id`, `offset_ms`, `content`)
SELECT k.`doc_id`, a.`owner`, a.`classroom_id`, 'summary', a.`id`, NULL,
	CASE
		WHEN length(trim(a.`title`)) > 0 AND length(trim(a.`content`)) > 0 THEN a.`title` || char(10) || a.`content`
		WHEN length(trim(a.`content`)) > 0 THEN a.`content`
		ELSE a.`title`
	END
FROM `analyses` AS a
JOIN `classroom_search_fts_keys` AS k
	ON k.`owner` = a.`owner` AND k.`classroom_id` = a.`classroom_id` AND k.`source_id` = a.`id` AND k.`source_type` = 'summary'
WHERE length(trim(a.`content`)) > 0 OR length(trim(a.`title`)) > 0;
