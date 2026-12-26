DELETE FROM `classroom_search_fts`
WHERE `source_type` IN ('english', 'chinese');--> statement-breakpoint
DELETE FROM `classroom_search_fts_keys`
WHERE `source_type` IN ('english', 'chinese');--> statement-breakpoint
INSERT INTO `classroom_search_fts_keys` (`owner`, `classroom_id`, `source_type`, `source_id`)
SELECT `owner`, `classroom_id`, 'english', `id`
FROM `segments`
WHERE `translation_anchor_id` IS NULL
	AND length(trim(`english`)) > 0;--> statement-breakpoint
INSERT INTO `classroom_search_fts_keys` (`owner`, `classroom_id`, `source_type`, `source_id`)
SELECT a.`owner`, a.`classroom_id`, 'english', a.`id`
FROM `segments` AS a
JOIN `segments` AS m
	ON m.`owner` = a.`owner`
	AND m.`classroom_id` = a.`classroom_id`
	AND m.`translation_anchor_id` = a.`id`
WHERE a.`translation_anchor_id` = a.`id`
	AND length(trim(m.`english`)) > 0
GROUP BY a.`owner`, a.`classroom_id`, a.`id`;--> statement-breakpoint
INSERT INTO `classroom_search_fts_keys` (`owner`, `classroom_id`, `source_type`, `source_id`)
SELECT `owner`, `classroom_id`, 'chinese', `id`
FROM `segments`
WHERE (`translation_anchor_id` IS NULL OR `translation_anchor_id` = `id`)
	AND length(trim(`chinese`)) > 0;--> statement-breakpoint
INSERT INTO `classroom_search_fts` (`rowid`, `owner`, `classroom_id`, `source_type`, `source_id`, `offset_ms`, `content`)
SELECT k.`doc_id`, s.`owner`, s.`classroom_id`, 'english', s.`id`, s.`offset_ms`, s.`english`
FROM `segments` AS s
JOIN `classroom_search_fts_keys` AS k
	ON k.`owner` = s.`owner`
	AND k.`classroom_id` = s.`classroom_id`
	AND k.`source_id` = s.`id`
	AND k.`source_type` = 'english'
WHERE s.`translation_anchor_id` IS NULL
	AND length(trim(s.`english`)) > 0;--> statement-breakpoint
INSERT INTO `classroom_search_fts` (`rowid`, `owner`, `classroom_id`, `source_type`, `source_id`, `offset_ms`, `content`)
SELECT
	k.`doc_id`,
	a.`owner`,
	a.`classroom_id`,
	'english',
	a.`id`,
	a.`offset_ms`,
	group_concat(trim(m.`english`), ' ' ORDER BY m.`seq`)
FROM `segments` AS a
JOIN `segments` AS m
	ON m.`owner` = a.`owner`
	AND m.`classroom_id` = a.`classroom_id`
	AND m.`translation_anchor_id` = a.`id`
JOIN `classroom_search_fts_keys` AS k
	ON k.`owner` = a.`owner`
	AND k.`classroom_id` = a.`classroom_id`
	AND k.`source_id` = a.`id`
	AND k.`source_type` = 'english'
WHERE a.`translation_anchor_id` = a.`id`
	AND length(trim(m.`english`)) > 0
GROUP BY k.`doc_id`, a.`owner`, a.`classroom_id`, a.`id`, a.`offset_ms`;--> statement-breakpoint
INSERT INTO `classroom_search_fts` (`rowid`, `owner`, `classroom_id`, `source_type`, `source_id`, `offset_ms`, `content`)
SELECT k.`doc_id`, s.`owner`, s.`classroom_id`, 'chinese', s.`id`, s.`offset_ms`, s.`chinese`
FROM `segments` AS s
JOIN `classroom_search_fts_keys` AS k
	ON k.`owner` = s.`owner`
	AND k.`classroom_id` = s.`classroom_id`
	AND k.`source_id` = s.`id`
	AND k.`source_type` = 'chinese'
WHERE (s.`translation_anchor_id` IS NULL OR s.`translation_anchor_id` = s.`id`)
	AND length(trim(s.`chinese`)) > 0;
