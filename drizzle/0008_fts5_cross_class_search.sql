CREATE VIRTUAL TABLE IF NOT EXISTS `classroom_search_fts` USING fts5(
	owner UNINDEXED,
	classroom_id UNINDEXED,
	source_type UNINDEXED,
	source_id UNINDEXED,
	offset_ms UNINDEXED,
	content,
	tokenize='trigram'
);--> statement-breakpoint
DELETE FROM `classroom_search_fts`;--> statement-breakpoint
INSERT INTO `classroom_search_fts` (`owner`, `classroom_id`, `source_type`, `source_id`, `offset_ms`, `content`)
SELECT `owner`, `id`, 'title', `id`, NULL, `title`
FROM `classrooms`
WHERE length(trim(`title`)) > 0;--> statement-breakpoint
INSERT INTO `classroom_search_fts` (`owner`, `classroom_id`, `source_type`, `source_id`, `offset_ms`, `content`)
SELECT `owner`, `id`, 'notes', `id`, NULL, `notes`
FROM `classrooms`
WHERE length(trim(`notes`)) > 0;--> statement-breakpoint
INSERT INTO `classroom_search_fts` (`owner`, `classroom_id`, `source_type`, `source_id`, `offset_ms`, `content`)
SELECT `owner`, `classroom_id`, 'english', `id`, `offset_ms`, `english`
FROM `segments`
WHERE length(trim(`english`)) > 0;--> statement-breakpoint
INSERT INTO `classroom_search_fts` (`owner`, `classroom_id`, `source_type`, `source_id`, `offset_ms`, `content`)
SELECT `owner`, `classroom_id`, 'chinese', `id`, `offset_ms`, `chinese`
FROM `segments`
WHERE length(trim(`chinese`)) > 0;--> statement-breakpoint
INSERT INTO `classroom_search_fts` (`owner`, `classroom_id`, `source_type`, `source_id`, `offset_ms`, `content`)
SELECT `owner`, `classroom_id`, 'summary', `id`, NULL,
	CASE
		WHEN length(trim(`title`)) > 0 AND length(trim(`content`)) > 0 THEN `title` || char(10) || `content`
		WHEN length(trim(`content`)) > 0 THEN `content`
		ELSE `title`
	END
FROM `analyses`
WHERE length(trim(`content`)) > 0 OR length(trim(`title`)) > 0;
