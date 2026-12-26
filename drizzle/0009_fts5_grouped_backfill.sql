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
WITH RECURSIVE
`grouped_members` AS (
	SELECT
		a.`owner`,
		a.`classroom_id`,
		a.`id` AS `anchor_id`,
		a.`offset_ms`,
		m.`english` AS `part`,
		row_number() OVER (
			PARTITION BY a.`owner`, a.`classroom_id`, a.`id`
			ORDER BY m.`seq`, m.`id`
		) AS `rn`
	FROM `segments` AS a
	JOIN `segments` AS m
		ON m.`owner` = a.`owner`
		AND m.`classroom_id` = a.`classroom_id`
		AND m.`translation_anchor_id` = a.`id`
	WHERE a.`translation_anchor_id` = a.`id`
		AND length(m.`english`) > 0
),
`group_counts` AS (
	SELECT `owner`, `classroom_id`, `anchor_id`, max(`rn`) AS `total_parts`
	FROM `grouped_members`
	GROUP BY `owner`, `classroom_id`, `anchor_id`
),
`joined` AS (
	SELECT
		`owner`,
		`classroom_id`,
		`anchor_id`,
		`offset_ms`,
		`rn`,
		`part` AS `content`,
		(length(`part`) - length(replace(`part`, char(34), ''))) % 2 AS `quote_open`
	FROM `grouped_members`
	WHERE `rn` = 1
	UNION ALL
	SELECT
		j.`owner`,
		j.`classroom_id`,
		j.`anchor_id`,
		j.`offset_ms`,
		m.`rn`,
		CASE
			WHEN
				instr('-([ ' || char(8220, 8216, 9, 10, 11, 12, 13, 160, 12288), substr(j.`content`, -1, 1)) > 0
				OR instr(',' || char(59) || ':?!)]% ' || char(8221, 8217, 9, 10, 11, 12, 13, 160, 12288), substr(m.`part`, 1, 1)) > 0
				OR (substr(m.`part`, 1, 1) = '.' AND NOT (substr(m.`part`, 2, 1) GLOB '[0-9]'))
				OR (substr(m.`part`, 1, 1) = '-' AND substr(m.`part`, 2, 1) GLOB '[A-Za-z]')
				OR (
					substr(m.`part`, 1, 1) IN (char(39), char(8217))
					AND (
						(lower(substr(m.`part`, 2, 1)) IN ('s', 't', 'd', 'm') AND NOT (substr(m.`part`, 3, 1) GLOB '[A-Za-z0-9_]'))
						OR (lower(substr(m.`part`, 2, 2)) IN ('re', 've', 'll') AND NOT (substr(m.`part`, 4, 1) GLOB '[A-Za-z0-9_]'))
					)
				)
				OR (
					lower(substr(m.`part`, 1, 1)) = 'n'
					AND substr(m.`part`, 2, 1) IN (char(39), char(8217))
					AND lower(substr(m.`part`, 3, 1)) = 't'
					AND NOT (substr(m.`part`, 4, 1) GLOB '[A-Za-z0-9_]')
				)
				OR (j.`quote_open` = 1 AND substr(j.`content`, -1, 1) = char(34))
				OR (j.`quote_open` = 1 AND substr(m.`part`, 1, 1) = char(34))
				OR (substr(j.`content`, -1, 1) GLOB '[0-9]' AND substr(m.`part`, 1, 1) = '.' AND substr(m.`part`, 2, 1) GLOB '[0-9]')
				OR (
					substr(j.`content`, -2, 1) GLOB '[A-Za-z0-9_]'
					AND substr(j.`content`, -1, 1) IN (char(39), char(8217))
					AND (
						(lower(substr(m.`part`, 1, 1)) IN ('t', 's', 'd', 'm') AND NOT (substr(m.`part`, 2, 1) GLOB '[A-Za-z0-9_]'))
						OR (lower(substr(m.`part`, 1, 2)) IN ('re', 've', 'll') AND NOT (substr(m.`part`, 3, 1) GLOB '[A-Za-z0-9_]'))
					)
				)
			THEN j.`content` || m.`part`
			ELSE j.`content` || ' ' || m.`part`
		END AS `content`,
		(j.`quote_open` + length(m.`part`) - length(replace(m.`part`, char(34), ''))) % 2 AS `quote_open`
	FROM `joined` AS j
	JOIN `grouped_members` AS m
		ON m.`owner` = j.`owner`
		AND m.`classroom_id` = j.`classroom_id`
		AND m.`anchor_id` = j.`anchor_id`
		AND m.`rn` = j.`rn` + 1
)
INSERT INTO `classroom_search_fts` (`rowid`, `owner`, `classroom_id`, `source_type`, `source_id`, `offset_ms`, `content`)
SELECT
	k.`doc_id`,
	j.`owner`,
	j.`classroom_id`,
	'english',
	j.`anchor_id`,
	j.`offset_ms`,
	j.`content`
FROM `joined` AS j
JOIN `group_counts` AS gc
	ON gc.`owner` = j.`owner`
	AND gc.`classroom_id` = j.`classroom_id`
	AND gc.`anchor_id` = j.`anchor_id`
	AND gc.`total_parts` = j.`rn`
JOIN `classroom_search_fts_keys` AS k
	ON k.`owner` = j.`owner`
	AND k.`classroom_id` = j.`classroom_id`
	AND k.`source_id` = j.`anchor_id`
	AND k.`source_type` = 'english'
WHERE length(trim(j.`content`)) > 0;--> statement-breakpoint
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
