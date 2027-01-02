import { db, HttpError } from "./server";
import {
  SPEAKER_ID_RE,
  UNFILED_FOLDER_ID,
  parseClassroomTagsJson,
  sanitizeClassroomTag,
  sanitizeClassroomTags,
  sanitizeFolderName,
  type Classroom,
  type ClassroomRecord,
  type Folder,
  type SearchMatchSnippet,
  type SearchMatchSource,
  type SearchScope,
  type Segment,
  type SegmentGroupResponse,
  type Analysis,
  type ChatMessage,
} from "./classroom-types";
import {
  joinEnglishFragments,
  validateGroups,
  type TranslationGroup,
} from "./semantic-translation";
import type { TranslationSnapshot } from "./fast-translation";

const MAX_SNIPPETS_PER_CLASSROOM = 3;
const MAX_SNIPPET_LENGTH = 140;
const MAX_SPEAKER_LABEL_LENGTH = 60;
const MAX_SPEAKER_LABELS_COUNT = 50;
const MAX_TAG_SCAN_CLASSROOMS = 2000;
const FOLDER_MIGRATION_REQUIRED_MESSAGE =
  "数据库尚未完成课程文件夹与标签迁移，请先执行最新数据库迁移后再使用该功能。";

function isUniqueConstraintError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error ?? "");
  return /UNIQUE constraint failed/i.test(msg);
}

function sanitizeSpeakerDisplayName(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_SPEAKER_LABEL_LENGTH);
}

function parseSpeakerLabelsJson(raw: unknown): Record<string, string> {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const out: Record<string, string> = {};
    let count = 0;
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (count >= MAX_SPEAKER_LABELS_COUNT) break;
      if (!SPEAKER_ID_RE.test(k)) continue;
      const clean = sanitizeSpeakerDisplayName(v);
      if (!clean) continue;
      out[k] = clean;
      count++;
    }
    return out;
  }
  if (typeof raw !== "string" || !raw.trim()) return {};
  try {
    return parseSpeakerLabelsJson(JSON.parse(raw));
  } catch {
    return {};
  }
}

type RawClassroom = Omit<Classroom, "speaker_labels" | "tags"> & {
  speaker_labels?: string | Record<string, string> | null;
  folder_id?: string | null;
  folder_name?: string | null;
  tags?: string | string[] | null;
};

type RawClassroomRecord = Omit<ClassroomRecord, "speaker_labels" | "tags"> & {
  speaker_labels?: string | Record<string, string> | null;
  folder_id?: string | null;
  folder_name?: string | null;
  tags?: string | string[] | null;
};

export type ClassroomFilterOptions = {
  folderId?: string;
  tag?: string;
};

type SchemaFeature =
  | "speakers"
  | "folders"
  | "classroomTags"
  | "bookmarked"
  | "speakerLabelsRevision";

type SchemaFallbackEntry = {
  readonly missing: WeakSet<object>;
  readonly isMissingError: (error: unknown) => boolean;
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error ?? "");
}

const SCHEMA_FALLBACKS: Record<SchemaFeature, SchemaFallbackEntry> = {
  speakers: {
    missing: new WeakSet<object>(),
    isMissingError(error) {
      const msg = errorMessage(error);
      return (
        /no such column:\s*(?:[a-z_]+\.)?(?:speaker_labels|speaker)\b/i.test(
          msg,
        ) ||
        /has no column named\s+(?:speaker_labels|speaker)\b/i.test(msg)
      );
    },
  },
  folders: {
    missing: new WeakSet<object>(),
    isMissingError(error) {
      const msg = errorMessage(error);
      return (
        /no such table:\s*(?:main\.)?folders\b/i.test(msg) ||
        /no such column:\s*(?:[a-z_]+\.)?(?:folder_id|tags)\b/i.test(msg) ||
        /has no column named\s+(?:folder_id|tags)\b/i.test(msg)
      );
    },
  },
  classroomTags: {
    missing: new WeakSet<object>(),
    isMissingError(error) {
      const msg = errorMessage(error);
      return (
        /no such table:\s*(?:main\.)?classroom_tags\b/i.test(msg) ||
        /no such index:\s*idx_classrooms_owner_active_folder_created\b/i.test(
          msg,
        )
      );
    },
  },
  bookmarked: {
    missing: new WeakSet<object>(),
    isMissingError(error) {
      return /no such column:\s*(?:[a-z_]+\.)?bookmarked\b/i.test(
        errorMessage(error),
      );
    },
  },
  speakerLabelsRevision: {
    missing: new WeakSet<object>(),
    isMissingError(error) {
      return /no such column:\s*(?:[a-z_]+\.)?speaker_labels_revision\b/i.test(
        errorMessage(error),
      );
    },
  },
};

function hasSchemaFeature(d1: D1Database, feature: SchemaFeature): boolean {
  return !SCHEMA_FALLBACKS[feature].missing.has(d1 as unknown as object);
}

function markSchemaFeatureMissing(
  d1: D1Database,
  feature: SchemaFeature,
): void {
  SCHEMA_FALLBACKS[feature].missing.add(d1 as unknown as object);
}

function isMissingSchemaFeatureError(
  feature: SchemaFeature,
  error: unknown,
): boolean {
  return SCHEMA_FALLBACKS[feature].isMissingError(error);
}

async function withSchemaFallback<T>(
  d1: D1Database,
  feature: SchemaFeature,
  fn: (enabled: boolean) => Promise<T>,
): Promise<T> {
  if (!hasSchemaFeature(d1, feature)) {
    return fn(false);
  }
  try {
    return await fn(true);
  } catch (error) {
    if (isMissingSchemaFeatureError(feature, error)) {
      markSchemaFeatureMissing(d1, feature);
      return fn(false);
    }
    throw error;
  }
}

async function withSchemaFallbacks<const F extends readonly SchemaFeature[], T>(
  d1: D1Database,
  features: F,
  fn: (flags: Record<F[number], boolean>) => Promise<T>,
): Promise<T> {
  while (true) {
    const flags = {} as Record<F[number], boolean>;
    let hasActiveFeature = false;
    for (const feature of features) {
      const enabled = hasSchemaFeature(d1, feature);
      flags[feature as F[number]] = enabled;
      if (enabled) {
        hasActiveFeature = true;
      }
    }
    if (!hasActiveFeature) {
      return fn(flags);
    }
    try {
      return await fn(flags);
    } catch (error) {
      const matched = features.find(
        (feature) =>
          flags[feature as F[number]] &&
          isMissingSchemaFeatureError(feature, error),
      );
      if (!matched) {
        throw error;
      }
      markSchemaFeatureMissing(d1, matched);
    }
  }
}

export type ClassroomSelectColumnsOptions = {
  withSpeakers: boolean;
  withSpeakerLabelsRevision?: boolean;
  withFolders?: boolean;
  alias?: string;
};

export function classroomSelectColumns({
  withSpeakers,
  withSpeakerLabelsRevision = false,
  withFolders = false,
  alias = "",
}: ClassroomSelectColumnsOptions): string {
  const p = alias ? `${alias}.` : "";
  const cols = [
    `${p}id`,
    `${p}title`,
    `${p}created_at`,
    `${p}notes`,
    ...(withSpeakers ? [`${p}speaker_labels`] : []),
    ...(withSpeakerLabelsRevision ? [`${p}speaker_labels_revision`] : []),
    ...(withFolders
      ? [`${p}folder_id`, "f.name AS folder_name", `${p}tags`]
      : []),
    `${p}revision`,
    `${p}segments_revision`,
  ];
  return cols.join(",");
}

function segmentSelectColumns(
  withSpeakers: boolean,
  includeManuallyEdited = false,
  withBookmarked = false,
): string {
  const cols = [
    "seq",
    "id",
    "offset_ms",
    "english",
    "chinese",
    "translation_group",
  ];
  if (withSpeakers) cols.push("speaker");
  if (includeManuallyEdited) cols.push("manually_edited");
  if (withBookmarked) cols.push("bookmarked");
  return cols.join(",");
}

function parseClassroomRow(row: RawClassroom): Classroom {
  return {
    id: row.id,
    title: row.title,
    created_at: row.created_at,
    notes: row.notes,
    speaker_labels: parseSpeakerLabelsJson(row.speaker_labels),
    ...(row.speaker_labels_revision !== undefined
      ? { speaker_labels_revision: row.speaker_labels_revision }
      : {}),
    folder_id: row.folder_id ?? null,
    folder_name: row.folder_name ?? null,
    tags: parseClassroomTagsJson(row.tags),
    revision: row.revision,
    ...(row.segments_revision !== undefined
      ? { segments_revision: row.segments_revision }
      : {}),
    ...(row.deleted_at !== undefined ? { deleted_at: row.deleted_at } : {}),
  };
}

function parseClassroomRecordRow(row: RawClassroomRecord): ClassroomRecord {
  const { speaker_labels: _sl, tags, folder_id, folder_name, ...rest } = row;
  void _sl;
  return {
    ...(rest as Omit<ClassroomRecord, "tags" | "folder_id" | "folder_name">),
    folder_id: folder_id ?? null,
    folder_name: folder_name ?? null,
    tags: parseClassroomTagsJson(tags),
  };
}

function buildClassroomFilterSql(
  alias: string,
  filters: ClassroomFilterOptions,
  options: { owner: string; withFolders: boolean; withTagsTable: boolean },
): { sql: string; params: string[] } {
  const folderId = (filters.folderId ?? "").trim();
  const cleanTag = sanitizeClassroomTag(filters.tag ?? "");
  if (!options.withFolders) {
    if ((folderId && folderId !== UNFILED_FOLDER_ID) || cleanTag) {
      return { sql: " AND 1=0", params: [] };
    }
    return { sql: "", params: [] };
  }
  let sql = "";
  const params: string[] = [];
  if (folderId === UNFILED_FOLDER_ID) {
    sql += ` AND ${alias}.folder_id IS NULL`;
  } else if (folderId) {
    sql += ` AND ${alias}.folder_id = ?`;
    params.push(folderId);
  }
  if (cleanTag) {
    if (options.withTagsTable) {
      sql += ` AND ${alias}.id IN (SELECT ct.classroom_id FROM classroom_tags AS ct WHERE ct.owner = ? AND ct.tag_lower = LOWER(?))`;
      params.push(options.owner, cleanTag);
    } else {
      sql += ` AND EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(${alias}.tags) AND json_type(${alias}.tags)='array' THEN ${alias}.tags ELSE '[]' END) WHERE LOWER(value) = LOWER(?))`;
      params.push(cleanTag);
    }
  }
  return { sql, params };
}

function extractSortedUniqueTags(
  rows: readonly { tags: string | null }[],
): string[] {
  const byLower = new Map<string, string>();
  for (const row of rows) {
    for (const tag of parseClassroomTagsJson(row.tags)) {
      const key = tag.toLowerCase();
      if (!byLower.has(key)) byLower.set(key, tag);
    }
  }
  return [...byLower.values()].sort((a, b) =>
    a.localeCompare(b, undefined, { sensitivity: "base" }),
  );
}

function normalizeSpeakerInput(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") {
    throw new HttpError(400, "发言人标识无效。");
  }
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (!SPEAKER_ID_RE.test(trimmed)) {
    throw new HttpError(400, "发言人标识无效。");
  }
  return trimmed;
}

function isMissingFtsTableError(error: unknown): boolean {
  const message =
    error instanceof Error ? error.message : String(error ?? "");
  return /no such table:\s*(?:main\.)?classroom_search_fts(?:_keys)?\b/i.test(
    message,
  );
}

function isMissingRetiredSegmentsTableError(error: unknown): boolean {
  const message =
    error instanceof Error ? error.message : String(error ?? "");
  return /no such table:\s*(?:main\.)?retired_segments\b/i.test(message);
}

function isMissingChatMessagesTableError(error: unknown): boolean {
  const message =
    error instanceof Error ? error.message : String(error ?? "");
  return /no such table:\s*(?:main\.)?chat_messages\b/i.test(message);
}

const CHAT_MESSAGES_TABLE_UNAVAILABLE_MESSAGE =
  "课堂 AI 问答记录表尚未初始化，请先完成数据库迁移后重试。";

async function withChatMessagesFallback<T>(
  run: () => Promise<T>,
  onMissing: () => T | Promise<T>,
): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (!isMissingChatMessagesTableError(error)) throw error;
    return await onMissing();
  }
}

function isMissingManuallyEditedColumnError(error: unknown): boolean {
  const message =
    error instanceof Error ? error.message : String(error ?? "");
  return /no such column:\s*(?:[a-z_]+\.)?manually_edited\b/i.test(message);
}

async function runWithManuallyEditedFallback<T>(
  run: (includeManuallyEdited: boolean) => Promise<T>,
): Promise<T> {
  try {
    return await run(true);
  } catch (error) {
    if (!isMissingManuallyEditedColumnError(error)) throw error;
    return run(false);
  }
}

async function runWithSchemaFallbacks<T>(
  run: (opts: {
    includeManuallyEdited: boolean;
    includeRetiredSegments: boolean;
  }) => Promise<T>,
): Promise<T> {
  let includeManuallyEdited = true;
  let includeRetiredSegments = true;
  for (;;) {
    try {
      return await run({ includeManuallyEdited, includeRetiredSegments });
    } catch (error) {
      if (includeManuallyEdited && isMissingManuallyEditedColumnError(error)) {
        includeManuallyEdited = false;
        continue;
      }
      if (
        includeRetiredSegments &&
        isMissingRetiredSegmentsTableError(error)
      ) {
        includeRetiredSegments = false;
        continue;
      }
      throw error;
    }
  }
}

function scopeToSources(scope: SearchScope): SearchMatchSource[] {
  switch (scope) {
    case "transcript":
      return ["english", "chinese"];
    case "notes":
      return ["notes"];
    case "summary":
      return ["summary"];
    default:
      return ["title", "english", "chinese", "notes", "summary"];
  }
}

function escapeLikePattern(query: string): string {
  return "%" + query.replace(/[\\%_]/g, "\\$&") + "%";
}

function escapeFtsPhrase(query: string): string {
  return '"' + query.replace(/"/g, '""') + '"';
}

function formatAnalysisSearchContent(title: string, content: string): string {
  const t = title.trim();
  const c = content.trim();
  if (t && c) return `${title}\n${content}`;
  return c ? content : title;
}

export function buildContextSnippet(
  content: string,
  query: string,
  maxLength = MAX_SNIPPET_LENGTH,
): string {
  const normalized = content.replace(/\s+/g, " ").trim();
  if (!normalized) return "";
  if (normalized.length <= maxLength) return normalized;
  const needle = query.trim();
  const found = needle
    ? normalized.toLowerCase().indexOf(needle.toLowerCase())
    : -1;
  if (found === -1) {
    return normalized.slice(0, maxLength).trimEnd() + "...";
  }
  const lead = Math.max(24, Math.floor((maxLength - needle.length) * 0.35));
  let start = Math.max(0, found - lead);
  const end = Math.min(normalized.length, start + maxLength);
  if (end === normalized.length) {
    start = Math.max(0, end - maxLength);
  }
  const core = normalized.slice(start, end).trim();
  return `${start > 0 ? "..." : ""}${core}${end < normalized.length ? "..." : ""}`;
}

type PreparedStatement = ReturnType<ReturnType<typeof db>["prepare"]>;

async function batchWithFtsFallbackAndExtra(
  d1: ReturnType<typeof db>,
  canonicalStmts: PreparedStatement[],
  ftsStmts: {
    before?: PreparedStatement[];
    after?: PreparedStatement[];
  },
  extraAfter: PreparedStatement[] = [],
) {
  const before = ftsStmts.before ?? [];
  const after = ftsStmts.after ?? [];
  if (!before.length && !after.length) {
    const results = await d1.batch([...canonicalStmts, ...extraAfter]);
    return {
      canonical: results.slice(0, canonicalStmts.length),
      extraAfter: results.slice(canonicalStmts.length),
    };
  }
  try {
    const results = await d1.batch([
      ...before,
      ...canonicalStmts,
      ...after,
      ...extraAfter,
    ]);
    return {
      canonical: results.slice(
        before.length,
        before.length + canonicalStmts.length,
      ),
      extraAfter: results.slice(
        before.length + canonicalStmts.length + after.length,
      ),
    };
  } catch (error) {
    if (isMissingFtsTableError(error)) {
      const results = await d1.batch([...canonicalStmts, ...extraAfter]);
      return {
        canonical: results.slice(0, canonicalStmts.length),
        extraAfter: results.slice(canonicalStmts.length),
      };
    }
    throw error;
  }
}

async function batchWithFtsFallback(
  d1: ReturnType<typeof db>,
  canonicalStmts: PreparedStatement[],
  ftsStmts: {
    before?: PreparedStatement[];
    after?: PreparedStatement[];
  },
  extraAfter: PreparedStatement[] = [],
) {
  return (
    await batchWithFtsFallbackAndExtra(d1, canonicalStmts, ftsStmts, extraAfter)
  ).canonical;
}

function buildCreateClassroomTagStmts(
  d1: ReturnType<typeof db>,
  owner: string,
  classroomId: string,
  tags: readonly string[],
): PreparedStatement[] {
  if (!tags.length) return [];
  return [
    d1
      .prepare(
        `INSERT OR IGNORE INTO classroom_tags(owner,classroom_id,tag_lower,display_tag,is_active)
        SELECT ?,?,LOWER(TRIM(value)),TRIM(value),1
        FROM json_each(?)
        WHERE type='text' AND LENGTH(TRIM(value))>0`,
      )
      .bind(owner, classroomId, JSON.stringify(tags)),
  ];
}

function buildSyncClassroomTagsFromRowStmts(
  d1: ReturnType<typeof db>,
  owner: string,
  classroomId: string,
): PreparedStatement[] {
  return [
    d1
      .prepare(
        `DELETE FROM classroom_tags
        WHERE owner=? AND classroom_id=?
          AND tag_lower NOT IN (
            SELECT LOWER(TRIM(je.value))
            FROM classrooms AS c,
              json_each(CASE WHEN json_valid(c.tags) AND json_type(c.tags)='array' THEN c.tags ELSE '[]' END) AS je
            WHERE c.id=? AND c.owner=? AND je.type='text' AND LENGTH(TRIM(je.value))>0
          )`,
      )
      .bind(owner, classroomId, classroomId, owner),
    d1
      .prepare(
        `INSERT INTO classroom_tags(owner,classroom_id,tag_lower,display_tag,is_active)
        SELECT c.owner,c.id,LOWER(TRIM(je.value)),TRIM(je.value),CASE WHEN c.deleted_at IS NULL THEN 1 ELSE 0 END
        FROM classrooms AS c,
          json_each(CASE WHEN json_valid(c.tags) AND json_type(c.tags)='array' THEN c.tags ELSE '[]' END) AS je
        WHERE c.id=? AND c.owner=? AND je.type='text' AND LENGTH(TRIM(je.value))>0
        ON CONFLICT(owner,tag_lower,classroom_id) DO UPDATE SET
          display_tag=excluded.display_tag,
          is_active=excluded.is_active
        WHERE classroom_tags.display_tag<>excluded.display_tag
          OR classroom_tags.is_active<>excluded.is_active`,
      )
      .bind(classroomId, owner),
  ];
}

function buildCreateClassroomFtsStmts(
  d1: ReturnType<typeof db>,
  owner: string,
  classroomId: string,
  title: string,
): { before?: PreparedStatement[]; after?: PreparedStatement[] } {
  if (title.trim().length === 0) return {};
  return {
    before: [
      d1
        .prepare(
          "INSERT OR IGNORE INTO classroom_search_fts_keys(owner,classroom_id,source_type,source_id) VALUES (?,?,?,?)",
        )
        .bind(owner, classroomId, "title", classroomId),
    ],
    after: [
      d1
        .prepare(
          `INSERT OR REPLACE INTO classroom_search_fts(rowid,owner,classroom_id,source_type,source_id,offset_ms,content)
          SELECT k.doc_id,c.owner,c.id,'title',c.id,NULL,c.title
          FROM classrooms AS c
          JOIN classroom_search_fts_keys AS k
            ON k.owner=c.owner AND k.classroom_id=c.id AND k.source_id=c.id AND k.source_type='title'
          WHERE c.id=? AND c.owner=? AND c.deleted_at IS NULL AND length(trim(c.title))>0`,
        )
        .bind(classroomId, owner),
    ],
  };
}

function buildClassroomFieldFtsStmts(
  d1: ReturnType<typeof db>,
  owner: string,
  classroomId: string,
  sourceType: "title" | "notes",
  content: string,
): { before?: PreparedStatement[]; after?: PreparedStatement[] } {
  if (content.trim().length > 0) {
    return {
      before: [
        d1
          .prepare(
            "INSERT OR IGNORE INTO classroom_search_fts_keys(owner,classroom_id,source_type,source_id) VALUES (?,?,?,?)",
          )
          .bind(owner, classroomId, sourceType, classroomId),
      ],
      after: [
        d1
          .prepare(
            `INSERT OR REPLACE INTO classroom_search_fts(rowid,owner,classroom_id,source_type,source_id,offset_ms,content)
            SELECT k.doc_id,c.owner,c.id,?,c.id,NULL,c.${sourceType}
            FROM classrooms AS c
            JOIN classroom_search_fts_keys AS k
              ON k.owner=c.owner AND k.classroom_id=c.id AND k.source_id=c.id AND k.source_type=?
            WHERE c.id=? AND c.owner=? AND c.deleted_at IS NULL AND length(trim(c.${sourceType}))>0 AND changes()>0`,
          )
          .bind(sourceType, sourceType, classroomId, owner),
      ],
    };
  }
  return {
    after: [
      d1
        .prepare(
          `DELETE FROM classroom_search_fts
          WHERE rowid IN (
            SELECT doc_id FROM classroom_search_fts_keys
            WHERE owner=? AND classroom_id=? AND source_id=? AND source_type=?
          ) AND changes()>0`,
        )
        .bind(owner, classroomId, classroomId, sourceType),
    ],
  };
}

type GroupEnglishFtsSync = {
  overrides: { id: string; translation_group: string; content: string }[];
  removedIds: string[];
};

function buildSegmentUpsertFtsStmts(
  d1: ReturnType<typeof db>,
  owner: string,
  classroomId: string,
  segmentIds: string[],
  groupEnglish?: GroupEnglishFtsSync,
  committedRows?: {
    id: string;
    chinese: string;
    translation_group: string;
    translation_anchor_id: string | null;
    speaker?: string | null;
  }[],
  withSpeakers = false,
): PreparedStatement[] {
  if (!segmentIds.length) return [];
  const idsJson = JSON.stringify(segmentIds);
  if (!groupEnglish) {
    return [
      d1
        .prepare(
          `INSERT OR IGNORE INTO classroom_search_fts_keys(owner,classroom_id,source_type,source_id)
          SELECT owner,classroom_id,'english',id
          FROM segments
          WHERE id IN (SELECT value FROM json_each(?)) AND +owner=? AND +classroom_id=? AND translation_anchor_id IS NULL AND length(trim(english))>0
          UNION ALL
          SELECT owner,classroom_id,'chinese',id
          FROM segments
          WHERE id IN (SELECT value FROM json_each(?)) AND +owner=? AND +classroom_id=? AND translation_anchor_id IS NULL AND length(trim(chinese))>0`,
        )
        .bind(idsJson, owner, classroomId, idsJson, owner, classroomId),
      d1
        .prepare(
          `INSERT OR REPLACE INTO classroom_search_fts(rowid,owner,classroom_id,source_type,source_id,offset_ms,content)
          SELECT k.doc_id,s.owner,s.classroom_id,'english',s.id,s.offset_ms,s.english
          FROM segments AS s
          JOIN classroom_search_fts_keys AS k
            ON k.owner=s.owner AND k.classroom_id=s.classroom_id AND k.source_id=s.id AND k.source_type='english'
          WHERE s.id IN (SELECT value FROM json_each(?)) AND +s.owner=? AND +s.classroom_id=? AND s.translation_anchor_id IS NULL AND length(trim(s.english))>0
          UNION ALL
          SELECT k.doc_id,s.owner,s.classroom_id,'chinese',s.id,s.offset_ms,s.chinese
          FROM segments AS s
          JOIN classroom_search_fts_keys AS k
            ON k.owner=s.owner AND k.classroom_id=s.classroom_id AND k.source_id=s.id AND k.source_type='chinese'
          WHERE s.id IN (SELECT value FROM json_each(?)) AND +s.owner=? AND +s.classroom_id=? AND s.translation_anchor_id IS NULL AND length(trim(s.chinese))>0`,
        )
        .bind(idsJson, owner, classroomId, idsJson, owner, classroomId),
    ];
  }
  const overridesJson = JSON.stringify(groupEnglish.overrides);
  const removedJson = JSON.stringify(groupEnglish.removedIds);
  const hasCommittedGuard = Boolean(committedRows?.length);
  const committedJson = hasCommittedGuard ? JSON.stringify(committedRows) : "";
  const committedCte = hasCommittedGuard
    ? `WITH committed AS MATERIALIZED (
      SELECT 1 FROM classrooms
      WHERE id=? AND owner=? AND deleted_at IS NULL
        AND NOT EXISTS (
          SELECT 1
          FROM json_each(?) AS c
          LEFT JOIN segments AS s
            ON s.id=json_extract(c.value,'$.id') AND +s.owner=? AND +s.classroom_id=?
          WHERE s.id IS NULL
            OR s.chinese IS NOT json_extract(c.value,'$.chinese')
            OR s.translation_group IS NOT json_extract(c.value,'$.translation_group')
            OR s.translation_anchor_id IS NOT json_extract(c.value,'$.translation_anchor_id')${
              withSpeakers
                ? "\n            OR s.speaker IS NOT json_extract(c.value,'$.speaker')"
                : ""
            }
        )
    )
    `
    : "";
  const committedPrefix = hasCommittedGuard
    ? [classroomId, owner, committedJson, owner, classroomId]
    : [];
  const committedCond = hasCommittedGuard
    ? "EXISTS (SELECT 1 FROM committed) AND "
    : "";
  return [
    d1
      .prepare(
        `${committedCte}DELETE FROM classroom_search_fts
        WHERE ${committedCond}rowid IN (
          SELECT k.doc_id
          FROM segments AS s
          JOIN classroom_search_fts_keys AS k
            ON k.owner=s.owner AND k.classroom_id=s.classroom_id AND k.source_id=s.id AND k.source_type='chinese'
          WHERE s.id IN (SELECT value FROM json_each(?))
            AND +s.owner=? AND +s.classroom_id=?
            AND length(trim(s.chinese))=0
          UNION ALL
          SELECT k.doc_id
          FROM segments AS s
          JOIN classroom_search_fts_keys AS k
            ON k.owner=s.owner AND k.classroom_id=s.classroom_id AND k.source_id=s.id AND k.source_type='english'
          WHERE s.id IN (SELECT value FROM json_each(?))
            AND +s.owner=? AND +s.classroom_id=?
            AND s.translation_anchor_id IS NOT NULL
            AND s.translation_anchor_id<>s.id
        )`,
      )
      .bind(
        ...committedPrefix,
        idsJson,
        owner,
        classroomId,
        removedJson,
        owner,
        classroomId,
      ),
    d1
      .prepare(
        `${committedCte}INSERT OR IGNORE INTO classroom_search_fts_keys(owner,classroom_id,source_type,source_id)
        SELECT owner,classroom_id,'english',id
        FROM segments
        WHERE ${committedCond}id IN (SELECT value FROM json_each(?)) AND +owner=? AND +classroom_id=? AND translation_anchor_id IS NULL AND length(trim(english))>0
        UNION ALL
        SELECT s.owner,s.classroom_id,'english',s.id
        FROM json_each(?) AS ov
        JOIN segments AS s
          ON s.id=json_extract(ov.value,'$.id') AND +s.owner=? AND +s.classroom_id=?
        WHERE ${committedCond}s.translation_anchor_id=s.id AND s.translation_group=json_extract(ov.value,'$.translation_group') AND length(trim(json_extract(ov.value,'$.content')))>0
        UNION ALL
        SELECT owner,classroom_id,'chinese',id
        FROM segments
        WHERE ${committedCond}id IN (SELECT value FROM json_each(?)) AND +owner=? AND +classroom_id=? AND length(trim(chinese))>0`,
      )
      .bind(
        ...committedPrefix,
        idsJson,
        owner,
        classroomId,
        overridesJson,
        owner,
        classroomId,
        idsJson,
        owner,
        classroomId,
      ),
    d1
      .prepare(
        `${committedCte}INSERT OR REPLACE INTO classroom_search_fts(rowid,owner,classroom_id,source_type,source_id,offset_ms,content)
        SELECT k.doc_id,s.owner,s.classroom_id,'english',s.id,s.offset_ms,s.english
        FROM segments AS s
        JOIN classroom_search_fts_keys AS k
          ON k.owner=s.owner AND k.classroom_id=s.classroom_id AND k.source_id=s.id AND k.source_type='english'
        WHERE ${committedCond}s.id IN (SELECT value FROM json_each(?)) AND +s.owner=? AND +s.classroom_id=? AND s.translation_anchor_id IS NULL AND length(trim(s.english))>0
        UNION ALL
        SELECT k.doc_id,s.owner,s.classroom_id,'english',s.id,s.offset_ms,json_extract(ov.value,'$.content')
        FROM json_each(?) AS ov
        JOIN segments AS s
          ON s.id=json_extract(ov.value,'$.id') AND +s.owner=? AND +s.classroom_id=?
        JOIN classroom_search_fts_keys AS k
          ON k.owner=s.owner AND k.classroom_id=s.classroom_id AND k.source_id=s.id AND k.source_type='english'
        WHERE ${committedCond}s.translation_anchor_id=s.id AND s.translation_group=json_extract(ov.value,'$.translation_group') AND length(trim(json_extract(ov.value,'$.content')))>0
        UNION ALL
        SELECT k.doc_id,s.owner,s.classroom_id,'chinese',s.id,s.offset_ms,s.chinese
        FROM segments AS s
        JOIN classroom_search_fts_keys AS k
          ON k.owner=s.owner AND k.classroom_id=s.classroom_id AND k.source_id=s.id AND k.source_type='chinese'
        WHERE ${committedCond}s.id IN (SELECT value FROM json_each(?)) AND +s.owner=? AND +s.classroom_id=? AND length(trim(s.chinese))>0`,
      )
      .bind(
        ...committedPrefix,
        idsJson,
        owner,
        classroomId,
        overridesJson,
        owner,
        classroomId,
        idsJson,
        owner,
        classroomId,
      ),
  ];
}

function buildRefineChineseFtsStmts(
  d1: ReturnType<typeof db>,
  owner: string,
  classroomId: string,
  segmentIds: string[],
  groupEnglish: GroupEnglishFtsSync,
  committedRows: {
    id: string;
    english: string;
    chinese: string;
    translation_group: string;
    translation_anchor_id: string | null;
    speaker?: string | null;
  }[],
  withSpeakers = false,
): PreparedStatement[] {
  if (!segmentIds.length) return [];
  const idsJson = JSON.stringify(segmentIds);
  const overridesJson = JSON.stringify(groupEnglish.overrides);
  const removedJson = JSON.stringify(groupEnglish.removedIds);
  const committedJson = JSON.stringify(committedRows);
  const committedCte = `WITH committed AS MATERIALIZED (
      SELECT 1 FROM classrooms
      WHERE id=? AND owner=? AND deleted_at IS NULL
        AND NOT EXISTS (
          SELECT 1
          FROM json_each(?) AS c
          LEFT JOIN segments AS s
            ON s.id=json_extract(c.value,'$.id') AND +s.owner=? AND +s.classroom_id=?
          WHERE s.id IS NULL
            OR s.english IS NOT json_extract(c.value,'$.english')
            OR s.chinese IS NOT json_extract(c.value,'$.chinese')
            OR s.translation_group IS NOT json_extract(c.value,'$.translation_group')
            OR s.translation_anchor_id IS NOT json_extract(c.value,'$.translation_anchor_id')${
              withSpeakers
                ? "\n            OR s.speaker IS NOT json_extract(c.value,'$.speaker')"
                : ""
            }
        )
    )`;
  return [
    d1
      .prepare(
        `${committedCte}
        DELETE FROM classroom_search_fts
        WHERE EXISTS (SELECT 1 FROM committed)
          AND rowid IN (
          SELECT k.doc_id
          FROM segments AS s
          JOIN classroom_search_fts_keys AS k
            ON k.owner=s.owner AND k.classroom_id=s.classroom_id AND k.source_id=s.id AND k.source_type='chinese'
          WHERE s.id IN (SELECT value FROM json_each(?))
            AND +s.owner=? AND +s.classroom_id=?
            AND length(trim(s.chinese))=0
          UNION ALL
          SELECT k.doc_id
          FROM segments AS s
          JOIN classroom_search_fts_keys AS k
            ON k.owner=s.owner AND k.classroom_id=s.classroom_id AND k.source_id=s.id AND k.source_type='english'
          WHERE s.id IN (SELECT value FROM json_each(?))
            AND +s.owner=? AND +s.classroom_id=?
            AND s.translation_anchor_id IS NOT NULL
            AND s.translation_anchor_id<>s.id
        )`,
      )
      .bind(
        classroomId,
        owner,
        committedJson,
        owner,
        classroomId,
        idsJson,
        owner,
        classroomId,
        removedJson,
        owner,
        classroomId,
      ),
    d1
      .prepare(
        `${committedCte}
        INSERT OR IGNORE INTO classroom_search_fts_keys(owner,classroom_id,source_type,source_id)
        SELECT s.owner,s.classroom_id,'english',s.id
        FROM json_each(?) AS ov
        JOIN segments AS s
          ON s.id=json_extract(ov.value,'$.id') AND +s.owner=? AND +s.classroom_id=?
        WHERE EXISTS (SELECT 1 FROM committed)
          AND s.translation_anchor_id=s.id AND s.translation_group=json_extract(ov.value,'$.translation_group') AND length(trim(json_extract(ov.value,'$.content')))>0
        UNION ALL
        SELECT owner,classroom_id,'chinese',id
        FROM segments
        WHERE EXISTS (SELECT 1 FROM committed)
          AND id IN (SELECT value FROM json_each(?)) AND +owner=? AND +classroom_id=? AND length(trim(chinese))>0`,
      )
      .bind(
        classroomId,
        owner,
        committedJson,
        owner,
        classroomId,
        overridesJson,
        owner,
        classroomId,
        idsJson,
        owner,
        classroomId,
      ),
    d1
      .prepare(
        `${committedCte}
        INSERT OR REPLACE INTO classroom_search_fts(rowid,owner,classroom_id,source_type,source_id,offset_ms,content)
        SELECT k.doc_id,s.owner,s.classroom_id,'english',s.id,s.offset_ms,json_extract(ov.value,'$.content')
        FROM json_each(?) AS ov
        JOIN segments AS s
          ON s.id=json_extract(ov.value,'$.id') AND +s.owner=? AND +s.classroom_id=?
        JOIN classroom_search_fts_keys AS k
          ON k.owner=s.owner AND k.classroom_id=s.classroom_id AND k.source_id=s.id AND k.source_type='english'
        WHERE EXISTS (SELECT 1 FROM committed)
          AND s.translation_anchor_id=s.id AND s.translation_group=json_extract(ov.value,'$.translation_group') AND length(trim(json_extract(ov.value,'$.content')))>0
        UNION ALL
        SELECT k.doc_id,s.owner,s.classroom_id,'chinese',s.id,s.offset_ms,s.chinese
        FROM segments AS s
        JOIN classroom_search_fts_keys AS k
          ON k.owner=s.owner AND k.classroom_id=s.classroom_id AND k.source_id=s.id AND k.source_type='chinese'
        WHERE EXISTS (SELECT 1 FROM committed)
          AND s.id IN (SELECT value FROM json_each(?)) AND +s.owner=? AND +s.classroom_id=? AND length(trim(s.chinese))>0`,
      )
      .bind(
        classroomId,
        owner,
        committedJson,
        owner,
        classroomId,
        overridesJson,
        owner,
        classroomId,
        idsJson,
        owner,
        classroomId,
      ),
  ];
}

function buildSingleSegmentEditFtsStmts(
  d1: ReturnType<typeof db>,
  owner: string,
  classroomId: string,
  anchorId: string,
  followerIds: string[],
  english: string,
  chinese: string,
): PreparedStatement[] {
  const followerIdsJson = JSON.stringify(followerIds);
  return [
    d1
      .prepare(
        `DELETE FROM classroom_search_fts
        WHERE EXISTS (
          SELECT 1 FROM segments
          WHERE id=? AND +owner=? AND +classroom_id=? AND english=? AND chinese=?
        ) AND rowid IN (
          SELECT k.doc_id
          FROM segments AS s
          JOIN classroom_search_fts_keys AS k
            ON k.owner=s.owner AND k.classroom_id=s.classroom_id AND k.source_id=s.id AND k.source_type='chinese'
          WHERE s.id=?
            AND +s.owner=? AND +s.classroom_id=?
            AND length(trim(s.chinese))=0
          UNION ALL
          SELECT k.doc_id
          FROM classroom_search_fts_keys AS k
          WHERE k.source_id IN (SELECT value FROM json_each(?))
            AND k.owner=? AND k.classroom_id=?
            AND k.source_type IN ('english','chinese')
        )`,
      )
      .bind(
        anchorId,
        owner,
        classroomId,
        english,
        chinese,
        anchorId,
        owner,
        classroomId,
        followerIdsJson,
        owner,
        classroomId,
      ),
    d1
      .prepare(
        `INSERT OR IGNORE INTO classroom_search_fts_keys(owner,classroom_id,source_type,source_id)
        SELECT owner,classroom_id,'english',id
        FROM segments
        WHERE id=? AND +owner=? AND +classroom_id=?
          AND english=? AND chinese=?
          AND (translation_anchor_id IS NULL OR translation_anchor_id=id)
          AND length(trim(english))>0
        UNION ALL
        SELECT owner,classroom_id,'chinese',id
        FROM segments
        WHERE id=? AND +owner=? AND +classroom_id=?
          AND english=? AND chinese=?
          AND length(trim(chinese))>0`,
      )
      .bind(
        anchorId,
        owner,
        classroomId,
        english,
        chinese,
        anchorId,
        owner,
        classroomId,
        english,
        chinese,
      ),
    d1
      .prepare(
        `INSERT OR REPLACE INTO classroom_search_fts(rowid,owner,classroom_id,source_type,source_id,offset_ms,content)
        SELECT k.doc_id,s.owner,s.classroom_id,'english',s.id,s.offset_ms,s.english
        FROM segments AS s
        JOIN classroom_search_fts_keys AS k
          ON k.owner=s.owner AND k.classroom_id=s.classroom_id AND k.source_id=s.id AND k.source_type='english'
        WHERE s.id=? AND +s.owner=? AND +s.classroom_id=?
          AND s.english=? AND s.chinese=?
          AND (s.translation_anchor_id IS NULL OR s.translation_anchor_id=s.id)
          AND length(trim(s.english))>0
        UNION ALL
        SELECT k.doc_id,s.owner,s.classroom_id,'chinese',s.id,s.offset_ms,s.chinese
        FROM segments AS s
        JOIN classroom_search_fts_keys AS k
          ON k.owner=s.owner AND k.classroom_id=s.classroom_id AND k.source_id=s.id AND k.source_type='chinese'
        WHERE s.id=? AND +s.owner=? AND +s.classroom_id=?
          AND s.english=? AND s.chinese=?
          AND length(trim(s.chinese))>0`,
      )
      .bind(
        anchorId,
        owner,
        classroomId,
        english,
        chinese,
        anchorId,
        owner,
        classroomId,
        english,
        chinese,
      ),
  ];
}

function buildSaveAnalysisFtsStmts(
  d1: ReturnType<typeof db>,
  owner: string,
  classroomId: string,
  analysisId: string,
  title: string,
  content: string,
): { before?: PreparedStatement[]; after?: PreparedStatement[] } {
  const combined = formatAnalysisSearchContent(title, content);
  if (combined.trim().length === 0) return {};
  return {
    after: [
      d1
        .prepare(
          `INSERT OR IGNORE INTO classroom_search_fts_keys(owner,classroom_id,source_type,source_id)
          SELECT owner,classroom_id,'summary',id
          FROM analyses
          WHERE id=? AND owner=? AND classroom_id=? AND changes()>0`,
        )
        .bind(analysisId, owner, classroomId),
      d1
        .prepare(
          `INSERT OR REPLACE INTO classroom_search_fts(rowid,owner,classroom_id,source_type,source_id,offset_ms,content)
          SELECT k.doc_id,a.owner,a.classroom_id,'summary',a.id,NULL,
            CASE
              WHEN length(trim(a.title))>0 AND length(trim(a.content))>0 THEN a.title || char(10) || a.content
              WHEN length(trim(a.content))>0 THEN a.content
              ELSE a.title
            END
          FROM analyses AS a
          JOIN classroom_search_fts_keys AS k
            ON k.owner=a.owner AND k.classroom_id=a.classroom_id AND k.source_id=a.id AND k.source_type='summary'
          WHERE a.id=? AND a.owner=? AND a.classroom_id=?
            AND (length(trim(a.content))>0 OR length(trim(a.title))>0)
            AND changes()>0`,
        )
        .bind(analysisId, owner, classroomId),
    ],
  };
}

type SnippetRow = {
  classroom_id: string;
  source_type: SearchMatchSource;
  offset_ms: number | null;
  content: string;
};

function attachSnippets(
  classrooms: ClassroomRecord[],
  snippetRows: SnippetRow[],
  query: string,
): ClassroomRecord[] {
  const byClassroom = new Map<string, SearchMatchSnippet[]>();
  for (const row of snippetRows) {
    const list = byClassroom.get(row.classroom_id) ?? [];
    if (list.length < MAX_SNIPPETS_PER_CLASSROOM) {
      list.push({
        source: row.source_type,
        text: buildContextSnippet(row.content, query),
        offset_ms: row.offset_ms === null ? null : Number(row.offset_ms),
      });
      byClassroom.set(row.classroom_id, list);
    }
  }
  return classrooms.map((c) => ({
    ...c,
    match_count: Number(c.match_count ?? 0),
    matches: byClassroom.get(c.id) ?? [],
  }));
}

async function searchClassroomsFts(
  d1: ReturnType<typeof db>,
  owner: string,
  trash: boolean,
  query: string,
  offset: number,
  scope: SearchScope,
  filters: ClassroomFilterOptions = {},
) {
  return withSchemaFallbacks(
    d1,
    ["folders", "classroomTags"],
    async ({ folders: withFolders, classroomTags: withTagsTable }) => {
      const ftsPhrase = escapeFtsPhrase(query);
      const sources = scopeToSources(scope);
      const sourcePlaceholders = sources.map(() => "?").join(",");
      const deletedCond = trash
        ? "c.deleted_at IS NOT NULL"
        : "c.deleted_at IS NULL";
      const orderDate = trash ? "c.deleted_at" : "c.created_at";
      const extraFilter = buildClassroomFilterSql("c", filters, {
        owner,
        withFolders,
        withTagsTable,
      });
    const folderColsRanked = withFolders
      ? ",c.folder_id,f.name AS folder_name,c.tags"
      : "";
    const folderColsSelect = withFolders ? ",folder_id,folder_name,tags" : "";
    const folderJoin = withFolders
      ? "LEFT JOIN folders AS f ON f.id = c.folder_id AND f.owner = c.owner"
      : "";

    const countStmt = d1
      .prepare(
        `SELECT COUNT(DISTINCT c.id) AS n
        FROM classroom_search_fts
        JOIN classrooms AS c
          ON c.id = classroom_search_fts.classroom_id AND c.owner = classroom_search_fts.owner
        WHERE classroom_search_fts MATCH ?
          AND classroom_search_fts.owner = ?
          AND ${deletedCond}
          AND classroom_search_fts.source_type IN (${sourcePlaceholders})${extraFilter.sql}`,
      )
      .bind(ftsPhrase, owner, ...sources, ...extraFilter.params);

    const pageStmt = d1
      .prepare(
        `WITH fts_hits AS MATERIALIZED (
          SELECT
            classroom_id,
            owner,
            source_type,
            bm25(classroom_search_fts) AS score
          FROM classroom_search_fts
          WHERE classroom_search_fts MATCH ?
            AND owner = ?
            AND source_type IN (${sourcePlaceholders})
        ),
        ranked AS (
          SELECT
            c.id,c.owner,c.title,c.created_at,c.revision,c.segments_revision,c.deleted_at${folderColsRanked},
            (length(c.notes)>0) AS has_notes,
            COUNT(*) AS match_count,
            SUM(
              fts_hits.score * CASE fts_hits.source_type
                WHEN 'title' THEN 3.0
                WHEN 'notes' THEN 1.5
                WHEN 'summary' THEN 1.3
                ELSE 1.0
              END
            ) AS rank_score
          FROM fts_hits
          JOIN classrooms AS c
            ON c.id = fts_hits.classroom_id AND c.owner = fts_hits.owner
          ${folderJoin}
          WHERE ${deletedCond}${extraFilter.sql}
          GROUP BY c.id
          ORDER BY rank_score ASC, ${orderDate} DESC, c.id DESC
          LIMIT 30 OFFSET ?
        )
        SELECT id,title,created_at,revision,segments_revision,deleted_at${folderColsSelect},has_notes,match_count,
          (SELECT COUNT(*) FROM segments WHERE owner=ranked.owner AND classroom_id=ranked.id) AS segment_count,
          (SELECT COUNT(*) FROM analyses WHERE owner=ranked.owner AND classroom_id=ranked.id) AS analysis_count,
          (SELECT substr(english,1,220) FROM segments WHERE owner=ranked.owner AND classroom_id=ranked.id ORDER BY seq LIMIT 1) AS excerpt
        FROM ranked`,
      )
      .bind(ftsPhrase, owner, ...sources, ...extraFilter.params, offset);

    const [totalResult, rowsResult] = await d1.batch([countStmt, pageStmt]);
    const total = (totalResult.results[0] as { n: number } | undefined)?.n || 0;
    const rawClassrooms = (rowsResult.results as RawClassroomRecord[]).map(
      parseClassroomRecordRow,
    );
    if (!rawClassrooms.length) {
      return {
        classrooms: rawClassrooms,
        total,
        nextOffset: null,
      };
    }

    const ids = rawClassrooms.map((c) => c.id);
    const idPlaceholders = ids.map(() => "?").join(",");
    const snippetRows = (
      await d1
        .prepare(
          `WITH matched AS MATERIALIZED (
            SELECT
              classroom_id,
              source_type,
              offset_ms,
              content,
              bm25(classroom_search_fts) AS score
            FROM classroom_search_fts
            WHERE classroom_search_fts MATCH ?
              AND owner = ?
              AND classroom_id IN (${idPlaceholders})
              AND source_type IN (${sourcePlaceholders})
          ),
          numbered AS (
            SELECT
              classroom_id,
              source_type,
              offset_ms,
              content,
              ROW_NUMBER() OVER (
                PARTITION BY classroom_id
                ORDER BY
                  CASE source_type
                    WHEN 'english' THEN 1
                    WHEN 'chinese' THEN 2
                    WHEN 'notes' THEN 3
                    WHEN 'summary' THEN 4
                    ELSE 5
                  END ASC,
                  score ASC,
                  COALESCE(offset_ms, 0) ASC
              ) AS rn
            FROM matched
          )
          SELECT classroom_id,source_type,offset_ms,content
          FROM numbered
          WHERE rn <= ?
          ORDER BY classroom_id, rn`,
        )
        .bind(ftsPhrase, owner, ...ids, ...sources, MAX_SNIPPETS_PER_CLASSROOM)
        .all<SnippetRow>()
    ).results;

    const classrooms = attachSnippets(rawClassrooms, snippetRows, query);
    return {
      classrooms,
      total,
      nextOffset:
        offset + classrooms.length < total ? offset + classrooms.length : null,
    };
    },
  );
}

async function searchClassroomsLike(
  d1: ReturnType<typeof db>,
  owner: string,
  trash: boolean,
  query: string,
  offset: number,
  scope: SearchScope,
  filters: ClassroomFilterOptions = {},
) {
  return withSchemaFallbacks(
    d1,
    ["folders", "classroomTags"],
    async ({ folders: withFolders, classroomTags: withTagsTable }) => {
      const pattern = escapeLikePattern(query);
      const deletedCond = trash
        ? "c.deleted_at IS NOT NULL"
        : "c.deleted_at IS NULL";
      const orderDate = trash ? "c.deleted_at" : "c.created_at";
      const extraFilter = buildClassroomFilterSql("c", filters, {
        owner,
        withFolders,
        withTagsTable,
      });
    const folderColsRanked = withFolders
      ? ",c.folder_id,f.name AS folder_name,c.tags"
      : "";
    const folderColsSelect = withFolders
      ? ",r.folder_id,r.folder_name,r.tags"
      : "";
    const folderJoin = withFolders
      ? "LEFT JOIN folders AS f ON f.id = c.folder_id AND f.owner = c.owner"
      : "";

    const branches: string[] = [];
    const branchParams: (string | number)[] = [];

    if (scope === "all") {
      branches.push(
        `SELECT c.id AS classroom_id, 'title' AS source_type, NULL AS offset_ms, c.title AS content, 3.0 AS weight, 5 AS source_order
        FROM classrooms AS c
        WHERE c.owner=? AND ${deletedCond}${extraFilter.sql} AND c.title LIKE ? ESCAPE '\\'`,
      );
      branchParams.push(owner, ...extraFilter.params, pattern);
    }
    if (scope === "all" || scope === "notes") {
      branches.push(
        `SELECT c.id AS classroom_id, 'notes' AS source_type, NULL AS offset_ms, c.notes AS content, 1.5 AS weight, 3 AS source_order
        FROM classrooms AS c
        WHERE c.owner=? AND ${deletedCond}${extraFilter.sql} AND length(trim(c.notes))>0 AND c.notes LIKE ? ESCAPE '\\'`,
      );
      branchParams.push(owner, ...extraFilter.params, pattern);
    }
    if (scope === "all" || scope === "transcript") {
      branches.push(
        `SELECT s.classroom_id AS classroom_id, 'english' AS source_type, s.offset_ms AS offset_ms, s.english AS content, 1.0 AS weight, 1 AS source_order
        FROM segments AS s
        JOIN classrooms AS c ON c.id=s.classroom_id AND c.owner=s.owner
        WHERE s.owner=? AND ${deletedCond}${extraFilter.sql} AND s.translation_anchor_id IS NULL AND length(trim(s.english))>0 AND s.english LIKE ? ESCAPE '\\'`,
      );
      branchParams.push(owner, ...extraFilter.params, pattern);

      const compactPattern = escapeLikePattern(query.replace(/ /g, ""));
      const candidateGroups = (
        await d1
          .prepare(
            `SELECT
              s.classroom_id,
              COALESCE(MIN(CASE WHEN s.id = s.translation_anchor_id THEN s.offset_ms END), MIN(s.offset_ms)) AS offset_ms,
              json_group_array(s.english ORDER BY s.seq) AS parts_json
            FROM segments AS s
            JOIN classrooms AS c ON c.id=s.classroom_id AND c.owner=s.owner
            WHERE s.owner=? AND ${deletedCond}${extraFilter.sql} AND s.translation_anchor_id IS NOT NULL AND length(trim(s.english))>0
            GROUP BY s.classroom_id, s.translation_anchor_id
            HAVING replace(group_concat(s.english, '' ORDER BY s.seq), ' ', '') LIKE ? ESCAPE '\\'`,
          )
          .bind(owner, ...extraFilter.params, compactPattern)
          .all<{
            classroom_id: string;
            offset_ms: number;
            parts_json: string;
          }>()
      ).results;
      const lowerQuery = query.toLowerCase();
      const groupedEnglishHits: {
        classroom_id: string;
        offset_ms: number;
        content: string;
      }[] = [];
      for (const group of candidateGroups) {
        let parts: string[];
        try {
          parts = JSON.parse(group.parts_json) as string[];
        } catch {
          continue;
        }
        const content = joinEnglishFragments(parts);
        if (content.toLowerCase().includes(lowerQuery)) {
          groupedEnglishHits.push({
            classroom_id: group.classroom_id,
            offset_ms: Number(group.offset_ms),
            content,
          });
        }
      }
      if (groupedEnglishHits.length > 0) {
        branches.push(
          `SELECT
            json_extract(value, '$.classroom_id') AS classroom_id,
            'english' AS source_type,
            json_extract(value, '$.offset_ms') AS offset_ms,
            json_extract(value, '$.content') AS content,
            1.0 AS weight,
            1 AS source_order
          FROM json_each(?)`,
        );
        branchParams.push(JSON.stringify(groupedEnglishHits));
      }

      branches.push(
        `SELECT s.classroom_id AS classroom_id, 'chinese' AS source_type, s.offset_ms AS offset_ms, s.chinese AS content, 1.0 AS weight, 2 AS source_order
        FROM segments AS s
        JOIN classrooms AS c ON c.id=s.classroom_id AND c.owner=s.owner
        WHERE s.owner=? AND ${deletedCond}${extraFilter.sql} AND (s.translation_anchor_id IS NULL OR s.translation_anchor_id = s.id) AND length(trim(s.chinese))>0 AND s.chinese LIKE ? ESCAPE '\\'`,
      );
      branchParams.push(owner, ...extraFilter.params, pattern);
    }
    if (scope === "all" || scope === "summary") {
      branches.push(
        `SELECT a.classroom_id AS classroom_id, 'summary' AS source_type, NULL AS offset_ms,
          CASE
            WHEN length(trim(a.title))>0 AND length(trim(a.content))>0 THEN a.title || char(10) || a.content
            WHEN length(trim(a.content))>0 THEN a.content
            ELSE a.title
          END AS content,
          1.3 AS weight, 4 AS source_order
        FROM analyses AS a
        JOIN classrooms AS c ON c.id=a.classroom_id AND c.owner=a.owner
        WHERE a.owner=? AND ${deletedCond}${extraFilter.sql} AND (a.title LIKE ? ESCAPE '\\' OR a.content LIKE ? ESCAPE '\\')`,
      );
      branchParams.push(owner, ...extraFilter.params, pattern, pattern);
    }

    const hitsCte = branches.join("\nUNION ALL\n");
    const rankedOrderDate = trash ? "r.deleted_at" : "r.created_at";

    const searchStmt = d1
      .prepare(
        `WITH hits AS MATERIALIZED (
          ${hitsCte}
        ),
        agg AS MATERIALIZED (
          SELECT classroom_id, COUNT(*) AS match_count, SUM(weight) AS rank_score
          FROM hits
          GROUP BY classroom_id
        ),
        total_count AS (
          SELECT COUNT(*) AS total FROM agg
        ),
        ranked AS MATERIALIZED (
          SELECT
            c.id,c.owner,c.title,c.created_at,c.revision,c.segments_revision,c.deleted_at${folderColsRanked},
            (length(c.notes)>0) AS has_notes,
            agg.match_count,
            agg.rank_score
          FROM agg
          JOIN classrooms AS c ON c.id=agg.classroom_id AND c.owner=?
          ${folderJoin}
          ORDER BY agg.rank_score DESC, ${orderDate} DESC, c.id DESC
          LIMIT 30 OFFSET ?
        ),
        numbered_snippets AS (
          SELECT
            h.classroom_id,
            h.source_type,
            h.offset_ms,
            h.content,
            ROW_NUMBER() OVER (
              PARTITION BY h.classroom_id
              ORDER BY h.source_order ASC, COALESCE(h.offset_ms, 0) ASC
            ) AS rn
          FROM hits AS h
          WHERE h.classroom_id IN (SELECT id FROM ranked)
        ),
        snippets_by_classroom AS (
          SELECT
            classroom_id,
            json_group_array(
              json_object(
                'source_type', source_type,
                'offset_ms', offset_ms,
                'content', content
              ) ORDER BY rn ASC
            ) AS snippets_json
          FROM numbered_snippets
          WHERE rn <= ?
          GROUP BY classroom_id
        )
        SELECT
          tc.total AS total_count,
          r.id,
          r.title,
          r.created_at,
          r.revision,
          r.segments_revision,
          r.deleted_at${folderColsSelect},
          r.has_notes,
          r.match_count,
          CASE WHEN r.id IS NULL THEN NULL ELSE (SELECT COUNT(*) FROM segments WHERE owner=r.owner AND classroom_id=r.id) END AS segment_count,
          CASE WHEN r.id IS NULL THEN NULL ELSE (SELECT COUNT(*) FROM analyses WHERE owner=r.owner AND classroom_id=r.id) END AS analysis_count,
          CASE WHEN r.id IS NULL THEN NULL ELSE (SELECT substr(english,1,220) FROM segments WHERE owner=r.owner AND classroom_id=r.id ORDER BY seq LIMIT 1) END AS excerpt,
          s.snippets_json
        FROM total_count AS tc
        LEFT JOIN ranked AS r ON 1=1
        LEFT JOIN snippets_by_classroom AS s ON s.classroom_id = r.id
        ORDER BY r.rank_score DESC, ${rankedOrderDate} DESC, r.id DESC`,
      )
      .bind(...branchParams, owner, offset, MAX_SNIPPETS_PER_CLASSROOM);

    const [rowsResult] = await d1.batch([searchStmt]);
    type LikeSearchRow = Omit<RawClassroomRecord, "id"> & {
      id: string | null;
      total_count: number;
      snippets_json: string | null;
    };
    const rows = rowsResult.results as LikeSearchRow[];
    const total = Number(rows[0]?.total_count ?? 0);
    if (!rows.length || rows[0].id === null) {
      return {
        classrooms: [] as ClassroomRecord[],
        total,
        nextOffset: null,
      };
    }

    const rawClassrooms: ClassroomRecord[] = [];
    const snippetRows: SnippetRow[] = [];
    for (const row of rows) {
      if (row.id === null) continue;
      const {
        total_count: _totalCount,
        snippets_json: snippetsJson,
        ...classroomFields
      } = row;
      void _totalCount;
      rawClassrooms.push(
        parseClassroomRecordRow({
          ...classroomFields,
          id: row.id,
        } as RawClassroomRecord),
      );
      if (snippetsJson) {
        let parsed: Array<{
          source_type: SearchMatchSource;
          offset_ms: number | null;
          content: string;
        }>;
        try {
          parsed = JSON.parse(snippetsJson) as typeof parsed;
        } catch {
          continue;
        }
        for (const snippet of parsed) {
          snippetRows.push({
            classroom_id: row.id,
            source_type: snippet.source_type,
            offset_ms: snippet.offset_ms,
            content: snippet.content,
          });
        }
      }
    }

    const classrooms = attachSnippets(rawClassrooms, snippetRows, query);
    return {
      classrooms,
      total,
      nextOffset:
        offset + classrooms.length < total ? offset + classrooms.length : null,
    };
    },
  );
}

export async function managedClassrooms(
  owner: string,
  trash: boolean,
  query: string,
  offset: number,
  scope: SearchScope = "all",
  filters: ClassroomFilterOptions = {},
) {
  const trimmedQuery = query.trim();
  const d1 = db();
  if (trimmedQuery.length > 0) {
    if ([...trimmedQuery].length >= 3) {
      try {
        return await searchClassroomsFts(
          d1,
          owner,
          trash,
          trimmedQuery,
          offset,
          scope,
          filters,
        );
      } catch (error) {
        if (!isMissingFtsTableError(error)) throw error;
      }
    }
    return searchClassroomsLike(
      d1,
      owner,
      trash,
      trimmedQuery,
      offset,
      scope,
      filters,
    );
  }
  return withSchemaFallbacks(
    d1,
    ["folders", "classroomTags"],
    async ({ folders: withFolders, classroomTags: withTagsTable }) => {
      const cleanTag = sanitizeClassroomTag(filters.tag ?? "");
      const useTagJoin = Boolean(withFolders && withTagsTable && cleanTag);
      const extraFilter = buildClassroomFilterSql(
        "c",
        useTagJoin ? { folderId: filters.folderId } : filters,
        {
          owner,
          withFolders,
          withTagsTable,
        },
      );
      const fromClause = useTagJoin
        ? "FROM classroom_tags AS ct CROSS JOIN classrooms AS c ON c.id = ct.classroom_id AND c.owner = ct.owner"
        : "FROM classrooms AS c";
      const filter = useTagJoin
        ? `ct.owner=? AND ct.tag_lower=LOWER(?) AND c.deleted_at IS ${trash ? "NOT " : ""}NULL${extraFilter.sql}`
        : `c.owner=? AND c.deleted_at IS ${trash ? "NOT " : ""}NULL${extraFilter.sql}`;
      const baseParams = useTagJoin
        ? [owner, cleanTag, ...extraFilter.params]
        : [owner, ...extraFilter.params];
      const folderColsPage = withFolders ? ",c.folder_id,c.tags" : "";
      const folderColsSelect = withFolders
        ? ",folder_id,(SELECT name FROM folders WHERE id=page.folder_id AND owner=page.owner) AS folder_name,tags"
        : "";
      const countStmt = d1
        .prepare(`SELECT COUNT(*) AS n ${fromClause} WHERE ${filter}`)
        .bind(...baseParams);
      const pageStmt = d1
        .prepare(
          `WITH page AS (
          SELECT c.id,c.owner,c.title,c.created_at,c.revision,c.segments_revision,c.deleted_at${folderColsPage},(length(c.notes)>0) AS has_notes
          ${fromClause}
          WHERE ${filter}
          ORDER BY ${trash ? "c.deleted_at" : "c.created_at"} DESC,c.id DESC
          LIMIT 30 OFFSET ?
        )
        SELECT id,title,created_at,revision,segments_revision,deleted_at${folderColsSelect},has_notes,
          (SELECT COUNT(*) FROM segments WHERE owner=page.owner AND classroom_id=page.id) AS segment_count,
          (SELECT COUNT(*) FROM analyses WHERE owner=page.owner AND classroom_id=page.id) AS analysis_count,
          (SELECT substr(english,1,220) FROM segments WHERE owner=page.owner AND classroom_id=page.id ORDER BY seq LIMIT 1) AS excerpt
        FROM page`,
        )
        .bind(...baseParams, offset);
      const [totalResult, rowsResult] = await d1.batch([countStmt, pageStmt]);
      const total =
        (totalResult.results[0] as { n: number } | undefined)?.n || 0;
      const classrooms = (rowsResult.results as RawClassroomRecord[]).map(
        parseClassroomRecordRow,
      );
      return {
        classrooms,
        total,
        nextOffset:
          offset + classrooms.length < total ? offset + classrooms.length : null,
      };
    },
  );
}

async function resolveOwnedFolder(
  d1: ReturnType<typeof db>,
  owner: string,
  folderId: string | null | undefined,
): Promise<{ id: string; name: string } | null> {
  if (!folderId) return null;
  const row = await d1
    .prepare("SELECT id, name FROM folders WHERE id=? AND owner=?")
    .bind(folderId, owner)
    .first<{ id: string; name: string }>();
  if (!row) {
    throw new HttpError(404, "未找到课程文件夹。");
  }
  return row;
}

export async function listFolders(owner: string): Promise<{
  folders: Folder[];
  unfiled_count: number;
  available_tags: string[];
}> {
  const d1 = db();
  return withSchemaFallbacks(
    d1,
    ["folders", "classroomTags"],
    async ({ folders: withFolders, classroomTags: withTagsTable }) => {
      if (!withFolders) {
        const countRow = await d1
          .prepare(
            "SELECT COUNT(*) AS n FROM classrooms WHERE owner=? AND deleted_at IS NULL",
          )
          .bind(owner)
          .first<{ n: number }>();
        return {
          folders: [],
          unfiled_count: Number(countRow?.n ?? 0),
          available_tags: [],
        };
      }
      const foldersStmt = d1
        .prepare(
          `SELECT
            id,
            name,
            created_at,
            updated_at
          FROM folders
          WHERE owner=?
          ORDER BY name COLLATE NOCASE ASC, created_at ASC`,
        )
        .bind(owner);
      const countsStmt = d1
        .prepare(
          withTagsTable
            ? "SELECT folder_id, COUNT(*) AS n FROM classrooms INDEXED BY idx_classrooms_owner_active_folder_created WHERE owner=? AND deleted_at IS NULL GROUP BY folder_id"
            : "SELECT folder_id, COUNT(*) AS n FROM classrooms WHERE owner=? AND deleted_at IS NULL GROUP BY folder_id",
        )
        .bind(owner);
      const tagsStmt = withTagsTable
        ? d1
            .prepare(
              "SELECT MAX(display_tag) AS display_tag FROM classroom_tags WHERE owner=? AND is_active=1 GROUP BY tag_lower",
            )
            .bind(owner)
        : d1
            .prepare(
              "SELECT tags FROM classrooms WHERE owner=? AND deleted_at IS NULL AND tags <> '[]' ORDER BY created_at DESC LIMIT ?",
            )
            .bind(owner, MAX_TAG_SCAN_CLASSROOMS);
      const [foldersResult, countsResult, tagsResult] = await d1.batch([
        foldersStmt,
        countsStmt,
        tagsStmt,
      ]);
      const countsByFolderId = new Map<string, number>();
      let unfiledCount = 0;
      for (const row of countsResult.results as {
        folder_id: string | null;
        n: number;
      }[]) {
        const count = Number(row.n ?? 0);
        if (row.folder_id === null) {
          unfiledCount = count;
        } else {
          countsByFolderId.set(row.folder_id, count);
        }
      }
      const folders = (
        foldersResult.results as Omit<Folder, "classroom_count">[]
      ).map((f) => ({
        id: f.id,
        name: f.name,
        created_at: f.created_at,
        updated_at: f.updated_at,
        classroom_count: countsByFolderId.get(f.id) ?? 0,
      }));
      const availableTags = withTagsTable
        ? (tagsResult.results as { display_tag: string }[])
            .map((r) => r.display_tag)
            .filter((t) => typeof t === "string" && t.length > 0)
            .sort((a, b) =>
              a.localeCompare(b, undefined, { sensitivity: "base" }),
            )
        : extractSortedUniqueTags(
            tagsResult.results as { tags: string | null }[],
          );
      return {
        folders,
        unfiled_count: unfiledCount,
        available_tags: availableTags,
      };
    },
  );
}

export async function createFolder(owner: string, rawName: string): Promise<Folder> {
  const name = sanitizeFolderName(rawName);
  if (!name) {
    throw new HttpError(400, "课程文件夹名称不能为空。");
  }
  const d1 = db();
  return withSchemaFallback(d1, "folders", async (withFolders) => {
    if (!withFolders) {
      throw new HttpError(503, FOLDER_MIGRATION_REQUIRED_MESSAGE);
    }
    const now = new Date().toISOString();
    const folder: Folder = {
      id: crypto.randomUUID(),
      name,
      created_at: now,
      updated_at: now,
      classroom_count: 0,
    };
    try {
      await d1
        .prepare(
          "INSERT INTO folders(id,owner,name,created_at,updated_at) VALUES (?,?,?,?,?)",
        )
        .bind(folder.id, owner, folder.name, folder.created_at, folder.updated_at)
        .run();
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        throw new HttpError(409, "已存在同名课程文件夹。");
      }
      throw error;
    }
    return folder;
  });
}

export async function renameFolder(
  owner: string,
  id: string,
  rawName: string,
): Promise<Folder> {
  const name = sanitizeFolderName(rawName);
  if (!name) {
    throw new HttpError(400, "课程文件夹名称不能为空。");
  }
  const d1 = db();
  return withSchemaFallback(d1, "folders", async (withFolders) => {
    if (!withFolders) {
      throw new HttpError(503, FOLDER_MIGRATION_REQUIRED_MESSAGE);
    }
    const existing = await d1
      .prepare("SELECT id FROM folders WHERE id=? AND owner=?")
      .bind(id, owner)
      .first<{ id: string }>();
    if (!existing) {
      throw new HttpError(404, "未找到课程文件夹。");
    }
    const updatedAt = new Date().toISOString();
    try {
      await d1
        .prepare("UPDATE folders SET name=?, updated_at=? WHERE id=? AND owner=?")
        .bind(name, updatedAt, id, owner)
        .run();
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        throw new HttpError(409, "已存在同名课程文件夹。");
      }
      throw error;
    }
    const updated = await d1
      .prepare(
        `SELECT
          f.id,
          f.name,
          f.created_at,
          f.updated_at,
          (SELECT COUNT(*) FROM classrooms AS c WHERE c.owner=f.owner AND c.folder_id=f.id AND c.deleted_at IS NULL) AS classroom_count
        FROM folders AS f
        WHERE f.id=? AND f.owner=?`,
      )
      .bind(id, owner)
      .first<Folder>();
    if (!updated) {
      throw new HttpError(404, "未找到课程文件夹。");
    }
    return {
      id: updated.id,
      name: updated.name,
      created_at: updated.created_at,
      updated_at: updated.updated_at,
      classroom_count: Number(updated.classroom_count ?? 0),
    };
  });
}

export async function deleteFolder(
  owner: string,
  id: string,
): Promise<{ deleted: true; id: string }> {
  const d1 = db();
  return withSchemaFallback(d1, "folders", async (withFolders) => {
    if (!withFolders) {
      throw new HttpError(503, FOLDER_MIGRATION_REQUIRED_MESSAGE);
    }
    const existing = await d1
      .prepare("SELECT id FROM folders WHERE id=? AND owner=?")
      .bind(id, owner)
      .first<{ id: string }>();
    if (!existing) {
      throw new HttpError(404, "未找到课程文件夹。");
    }
    // Explicitly clear folder_id alongside ON DELETE SET NULL so orphaned lectures
    // always move to unfiled even when foreign_keys pragma is disabled.
    const clearStmt = d1
      .prepare("UPDATE classrooms SET folder_id=NULL WHERE owner=? AND folder_id=?")
      .bind(owner, id);
    const deleteStmt = d1
      .prepare("DELETE FROM folders WHERE id=? AND owner=?")
      .bind(id, owner);
    const [, deleteResult] = await d1.batch([clearStmt, deleteStmt]);
    if (!deleteResult.meta.changes) {
      throw new HttpError(404, "未找到课程文件夹。");
    }
    return { deleted: true, id };
  });
}

export async function renameClassroom(
  owner: string,
  id: string,
  title: string,
  revision: number,
  options?: { folder_id?: string | null; tags?: string[] },
) {
  await classroom(owner, id);
  const d1 = db();
  const hasFolderUpdate =
    options !== undefined &&
    "folder_id" in options &&
    options.folder_id !== undefined;
  const hasTagsUpdate =
    options !== undefined && "tags" in options && options.tags !== undefined;
  const nextFolderId = hasFolderUpdate ? (options.folder_id ?? null) : undefined;
  const sanitizedTags = hasTagsUpdate
    ? sanitizeClassroomTags(options.tags)
    : undefined;
  await withSchemaFallback(d1, "folders", async (withFolders) => {
    if (!withFolders) {
      if (
        (hasFolderUpdate && nextFolderId !== null) ||
        (hasTagsUpdate && (sanitizedTags?.length ?? 0) > 0)
      ) {
        throw new HttpError(503, FOLDER_MIGRATION_REQUIRED_MESSAGE);
      }
      const updateStmt = d1
        .prepare(
          "UPDATE classrooms SET title=?,revision=revision+1 WHERE id=? AND owner=? AND deleted_at IS NULL AND revision=?",
        )
        .bind(title, id, owner, revision);
      const [result] = await batchWithFtsFallback(
        d1,
        [updateStmt],
        buildClassroomFieldFtsStmts(d1, owner, id, "title", title),
      );
      if (!result.meta.changes)
        throw new HttpError(409, "课堂已在其他窗口更新，请刷新后重试。");
      return;
    }
    if (hasFolderUpdate && nextFolderId !== null) {
      await resolveOwnedFolder(d1, owner, nextFolderId);
    }
    const setClauses = ["title=?"];
    const params: (string | number | null)[] = [title];
    if (hasFolderUpdate) {
      setClauses.push("folder_id=?");
      params.push(nextFolderId ?? null);
    }
    if (hasTagsUpdate) {
      setClauses.push("tags=?");
      params.push(JSON.stringify(sanitizedTags ?? []));
    }
    setClauses.push("revision=revision+1");
    params.push(id, owner, revision);
    const updateStmt = d1
      .prepare(
        `UPDATE classrooms SET ${setClauses.join(",")} WHERE id=? AND owner=? AND deleted_at IS NULL AND revision=?`,
      )
      .bind(...params);
    const [result] = await withSchemaFallback(
      d1,
      "classroomTags",
      async (withTagsTable) =>
        batchWithFtsFallback(
          d1,
          [updateStmt],
          buildClassroomFieldFtsStmts(d1, owner, id, "title", title),
          withTagsTable && hasTagsUpdate
            ? buildSyncClassroomTagsFromRowStmts(d1, owner, id)
            : [],
        ),
    );
    if (!result.meta.changes)
      throw new HttpError(409, "课堂已在其他窗口更新，请刷新后重试。");
  });
  return classroom(owner, id);
}
export async function deleteClassroom(
  owner: string,
  id: string,
  revision: number,
) {
  await classroom(owner, id);
  const d1 = db();
  const deletedAt = new Date().toISOString();
  const result = await withSchemaFallback(
    d1,
    "classroomTags",
    async (withTagsTable) => {
      const updateStmt = d1
        .prepare(
          "UPDATE classrooms SET deleted_at=?,revision=revision+1 WHERE id=? AND owner=? AND deleted_at IS NULL AND revision=?",
        )
        .bind(deletedAt, id, owner, revision);
      if (!withTagsTable) {
        return updateStmt.run();
      }
      const tagStmt = d1
        .prepare(
          "UPDATE classroom_tags SET is_active=0 WHERE owner=? AND classroom_id=? AND changes()>0",
        )
        .bind(owner, id);
      const [updateResult] = await d1.batch([updateStmt, tagStmt]);
      return updateResult;
    },
  );
  if (!result.meta.changes)
    throw new HttpError(409, "课堂已在其他窗口更新，请刷新后重试。");
  return { deleted: true };
}
export async function restoreClassroom(owner: string, id: string) {
  const d1 = db();
  const result = await withSchemaFallback(
    d1,
    "classroomTags",
    async (withTagsTable) => {
      const updateStmt = d1
        .prepare(
          "UPDATE classrooms SET deleted_at=NULL,revision=revision+1 WHERE id=? AND owner=? AND deleted_at IS NOT NULL",
        )
        .bind(id, owner);
      if (!withTagsTable) {
        return updateStmt.run();
      }
      const tagStmt = d1
        .prepare(
          "UPDATE classroom_tags SET is_active=1 WHERE owner=? AND classroom_id=? AND changes()>0",
        )
        .bind(owner, id);
      const [updateResult] = await d1.batch([updateStmt, tagStmt]);
      return updateResult;
    },
  );
  if (!result.meta.changes) throw new HttpError(404, "回收站中未找到课堂。");
  return classroom(owner, id);
}
export async function listClassrooms(owner: string) {
  const d1 = db();
  return withSchemaFallback(d1, "folders", async (withFolders) => {
    const rows = (
      await d1
        .prepare(
          withFolders
            ? `SELECT c.id,c.title,c.created_at,c.folder_id,f.name AS folder_name,c.tags,c.revision,c.segments_revision
              FROM classrooms AS c
              LEFT JOIN folders AS f ON f.id = c.folder_id AND f.owner = c.owner
              WHERE c.owner=? AND c.deleted_at IS NULL
              ORDER BY c.created_at DESC
              LIMIT 100`
            : "SELECT id,title,created_at,revision,segments_revision FROM classrooms WHERE owner=? AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 100",
        )
        .bind(owner)
        .all<
          Pick<
            RawClassroom,
            | "id"
            | "title"
            | "created_at"
            | "folder_id"
            | "folder_name"
            | "tags"
            | "revision"
            | "segments_revision"
          >
        >()
    ).results;
    return rows.map((row) => ({
      id: row.id,
      title: row.title,
      created_at: row.created_at,
      folder_id: row.folder_id ?? null,
      folder_name: row.folder_name ?? null,
      tags: parseClassroomTagsJson(row.tags),
      revision: row.revision,
      segments_revision: row.segments_revision,
    }));
  });
}
function buildClassroomSelectStmt(
  d1: ReturnType<typeof db>,
  owner: string,
  id: string,
  {
    withFolders,
    withSpeakers,
    withSpeakerLabelsRevision,
  }: {
    withFolders: boolean;
    withSpeakers: boolean;
    withSpeakerLabelsRevision: boolean;
  },
) {
  return d1
    .prepare(
      withFolders
        ? `SELECT ${classroomSelectColumns({ withSpeakers, withSpeakerLabelsRevision, withFolders: true, alias: "c" })} FROM classrooms AS c LEFT JOIN folders AS f ON f.id=c.folder_id AND f.owner=c.owner WHERE c.id=? AND c.owner=? AND c.deleted_at IS NULL`
        : `SELECT ${classroomSelectColumns({ withSpeakers, withSpeakerLabelsRevision, withFolders: false })} FROM classrooms WHERE id=? AND owner=? AND deleted_at IS NULL`,
    )
    .bind(id, owner);
}
export async function classroom(owner: string, id: string) {
  const d1 = db();
  const row = await withSchemaFallbacks(
    d1,
    ["folders", "speakers", "speakerLabelsRevision"],
    ({
      folders: withFolders,
      speakers: withSpeakers,
      speakerLabelsRevision: withSpeakerLabelsRevision,
    }) =>
      buildClassroomSelectStmt(d1, owner, id, {
        withFolders,
        withSpeakers,
        withSpeakerLabelsRevision,
      }).first<RawClassroom>(),
  );
  if (!row) throw new HttpError(404, "未找到课堂。");
  return parseClassroomRow(row);
}
export async function createClassroom(
  owner: string,
  title: string,
  options?: { folder_id?: string | null; tags?: string[] },
) {
  const d1 = db();
  const requestedFolderId = options?.folder_id ?? null;
  const sanitizedTags = sanitizeClassroomTags(options?.tags);
  const id = crypto.randomUUID();
  const createdAt = new Date().toISOString();
  return withSchemaFallback(d1, "folders", async (withFolders) => {
    if (!withFolders) {
      if (requestedFolderId !== null || sanitizedTags.length > 0) {
        throw new HttpError(503, FOLDER_MIGRATION_REQUIRED_MESSAGE);
      }
      const insertStmt = d1
        .prepare(
          "INSERT INTO classrooms(id,owner,title,created_at) VALUES (?,?,?,?)",
        )
        .bind(id, owner, title, createdAt);
      await batchWithFtsFallback(
        d1,
        [insertStmt],
        buildCreateClassroomFtsStmts(d1, owner, id, title),
      );
      return {
        id,
        title,
        created_at: createdAt,
        notes: "",
        speaker_labels: {},
        speaker_labels_revision: 0,
        folder_id: null,
        folder_name: null,
        tags: [],
        revision: 0,
        segments_revision: 0,
      };
    }
    const ownedFolder = requestedFolderId
      ? await resolveOwnedFolder(d1, owner, requestedFolderId)
      : null;
    const row: Classroom = {
      id,
      title,
      created_at: createdAt,
      notes: "",
      speaker_labels: {},
      speaker_labels_revision: 0,
      folder_id: ownedFolder?.id ?? null,
      folder_name: ownedFolder?.name ?? null,
      tags: sanitizedTags,
      revision: 0,
      segments_revision: 0,
    };
    const insertStmt = d1
      .prepare(
        "INSERT INTO classrooms(id,owner,title,created_at,folder_id,tags) VALUES (?,?,?,?,?,?)",
      )
      .bind(
        row.id,
        owner,
        title,
        row.created_at,
        row.folder_id,
        JSON.stringify(sanitizedTags),
      );
    await withSchemaFallback(d1, "classroomTags", async (withTagsTable) =>
      batchWithFtsFallback(
        d1,
        [insertStmt],
        buildCreateClassroomFtsStmts(d1, owner, row.id, title),
        withTagsTable
          ? buildCreateClassroomTagStmts(d1, owner, row.id, sanitizedTags)
          : [],
      ),
    );
    return row;
  });
}
type RawSegment = Omit<
  Segment,
  "translation_group" | "speaker" | "manually_edited" | "bookmarked"
> & {
  translation_group: string | string[];
  speaker?: string | null;
  manually_edited?: number | boolean | null;
  bookmarked?: number | boolean | null;
};
const ANALYSES_LIMIT = 100;
const MAX_TRANSLATION_GROUP_SIZE = 20;
const SAFE_SEGMENT_QUERY_LIMIT = 400;
const MAX_CLASSROOM_PAGE_LIMIT = 1000;
const MAX_CLASSROOM_PAGE_BYTES = 16 * 1024 * 1024;

function estimateUtf8Bytes(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4;
      i++;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

function estimateSegmentRowBytes(row: RawSegment): number {
  const tgBytes =
    typeof row.translation_group === "string"
      ? estimateUtf8Bytes(row.translation_group)
      : row.translation_group.reduce((sum, item) => sum + item.length + 3, 2);
  return (
    estimateUtf8Bytes(row.english) +
    estimateUtf8Bytes(row.chinese) +
    row.id.length +
    tgBytes +
    64
  );
}

function parseTranslationGroup(raw: RawSegment["translation_group"]): string[] {
  if (Array.isArray(raw)) {
    return raw.filter((item): item is string => typeof item === "string");
  }
  if (typeof raw !== "string" || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string")
      : [];
  } catch {
    return [];
  }
}

function parseSegmentRow(s: RawSegment): Segment {
  const { speaker } = s;
  const parsed: Segment = {
    seq: s.seq,
    id: s.id,
    offset_ms: s.offset_ms,
    english: s.english,
    chinese: s.chinese,
    translation_group: parseTranslationGroup(s.translation_group),
    ...(typeof speaker === "string" && speaker.length > 0 ? { speaker } : {}),
  };
  if (s.manually_edited) {
    parsed.manually_edited = true;
  }
  if (s.bookmarked) {
    parsed.bookmarked = true;
  }
  return parsed;
}

function trailingGroupRemainder(segments: Segment[]): string[] {
  const minIndex = Math.max(0, segments.length - MAX_TRANSLATION_GROUP_SIZE);
  for (let i = segments.length - 1; i >= minIndex; i--) {
    const row = segments[i];
    const ids = row.translation_group;
    if (!ids?.length) continue;
    const coveredCount = segments.length - i;
    if (ids[0] === row.id && ids.length > coveredCount) {
      let matches = true;
      for (let k = 0; k < coveredCount; k++) {
        if (segments[i + k].id !== ids[k]) {
          matches = false;
          break;
        }
      }
      if (matches) {
        return ids.slice(coveredCount, MAX_TRANSLATION_GROUP_SIZE);
      }
    }
    break;
  }
  return [];
}

export async function readClassroom(
  owner: string,
  id: string,
  cursor = 0,
  limit = 100,
  includeMeta = true,
) {
  const d1 = db();
  return withSchemaFallbacks(
    d1,
    ["folders", "speakers", "speakerLabelsRevision", "bookmarked"],
    async ({
      folders: withFolders,
      speakers: withSpeakers,
      speakerLabelsRevision: withSpeakerLabelsRevision,
      bookmarked: withBookmarked,
    }) => {
  const classroomCols = classroomSelectColumns({
    withSpeakers,
    withSpeakerLabelsRevision,
    withFolders,
    alias: withFolders ? "c" : "",
  });
  const classroomFrom = withFolders
    ? "FROM classrooms AS c LEFT JOIN folders AS f ON f.id=c.folder_id AND f.owner=c.owner WHERE c.id=? AND c.owner=? AND c.deleted_at IS NULL"
    : "FROM classrooms WHERE id=? AND owner=? AND deleted_at IS NULL";
  const retiredSubquery = withFolders
    ? "(SELECT json_group_array(id) FROM retired_segments WHERE owner=c.owner AND classroom_id=c.id) AS retired_segment_ids"
    : "(SELECT json_group_array(id) FROM retired_segments WHERE owner=classrooms.owner AND classroom_id=classrooms.id) AS retired_segment_ids";
  const effectiveLimit =
    Number.isFinite(limit) && limit > 0
      ? Math.min(Math.max(1, Math.trunc(limit)), MAX_CLASSROOM_PAGE_LIMIT)
      : 0;

  let c: Classroom | undefined;
  let analyses: Analysis[] | undefined;
  let retiredSegmentIds: string[] = [];
  const segments: Segment[] = [];
  let more = false;

  if (effectiveLimit === 0) {
    if (includeMeta) {
      const classroomStmtWithRetired = d1
        .prepare(`SELECT ${classroomCols},${retiredSubquery} ${classroomFrom}`)
        .bind(id, owner);
      const classroomStmtLegacy = d1
        .prepare(`SELECT ${classroomCols} ${classroomFrom}`)
        .bind(id, owner);
      const analysesStmt = d1
        .prepare(
          "SELECT id,classroom_id,title,content,created_at FROM analyses WHERE classroom_id=? AND owner=? ORDER BY created_at DESC, rowid DESC LIMIT ?",
        )
        .bind(id, owner, ANALYSES_LIMIT);
      try {
        const batch = await d1.batch([classroomStmtWithRetired, analysesStmt]);
        const rawClassroom = batch[0].results[0] as
          | (RawClassroom & { retired_segment_ids?: string | null })
          | undefined;
        if (!rawClassroom) throw new HttpError(404, "未找到课堂。");
        const { retired_segment_ids: retiredJson, ...classroomRow } =
          rawClassroom;
        c = parseClassroomRow(classroomRow);
        analyses = batch[1].results as Analysis[];
        retiredSegmentIds = retiredJson
          ? (JSON.parse(retiredJson) as string[])
          : [];
      } catch (error) {
        if (!isMissingRetiredSegmentsTableError(error)) throw error;
        const batch = await d1.batch([classroomStmtLegacy, analysesStmt]);
        const rawClassroom = batch[0].results[0] as RawClassroom | undefined;
        if (!rawClassroom) throw new HttpError(404, "未找到课堂。");
        c = parseClassroomRow(rawClassroom);
        analyses = batch[1].results as Analysis[];
      }
    } else {
      const existsStmt = d1
        .prepare(
          "SELECT 1 AS ok FROM classrooms WHERE id=? AND owner=? AND deleted_at IS NULL",
        )
        .bind(id, owner);
      const batch = await d1.batch([existsStmt]);
      if (!batch[0].results[0]) throw new HttpError(404, "未找到课堂。");
    }
  } else {
    let currentCursor = cursor;
    let remaining = effectiveLimit;
    let pageBytes = 0;
    let firstChunk = true;

    while (remaining > 0) {
      const chunkLimit = Math.min(remaining, SAFE_SEGMENT_QUERY_LIMIT);
      const buildSegmentsStmt = (includeManuallyEdited: boolean) =>
        d1
          .prepare(
            `SELECT ${segmentSelectColumns(withSpeakers, includeManuallyEdited, withBookmarked)} FROM segments WHERE owner=? AND classroom_id=? AND seq>? ORDER BY seq LIMIT ?`,
          )
          .bind(owner, id, currentCursor, chunkLimit + 1);
      let segRows: RawSegment[];

      if (firstChunk && includeMeta) {
        const classroomStmtWithRetired = d1
          .prepare(`SELECT ${classroomCols},${retiredSubquery} ${classroomFrom}`)
          .bind(id, owner);
        const classroomStmtLegacy = d1
          .prepare(`SELECT ${classroomCols} ${classroomFrom}`)
          .bind(id, owner);
        const analysesStmt = d1
          .prepare(
            "SELECT id,classroom_id,title,content,created_at FROM analyses WHERE classroom_id=? AND owner=? ORDER BY created_at DESC, rowid DESC LIMIT ?",
          )
          .bind(id, owner, ANALYSES_LIMIT);
        const batch = await runWithSchemaFallbacks(
          ({ includeManuallyEdited, includeRetiredSegments }) =>
            d1.batch([
              includeRetiredSegments
                ? classroomStmtWithRetired
                : classroomStmtLegacy,
              buildSegmentsStmt(includeManuallyEdited),
              analysesStmt,
            ]),
        );
        const rawClassroom = batch[0].results[0] as
          | (RawClassroom & { retired_segment_ids?: string | null })
          | undefined;
        if (!rawClassroom) throw new HttpError(404, "未找到课堂。");
        const { retired_segment_ids: retiredJson, ...classroomRow } =
          rawClassroom;
        c = parseClassroomRow(classroomRow);
        segRows = batch[1].results as RawSegment[];
        analyses = batch[2].results as Analysis[];
        retiredSegmentIds = retiredJson
          ? (JSON.parse(retiredJson) as string[])
          : [];
      } else {
        const existsStmt = d1
          .prepare(
            "SELECT 1 AS ok FROM classrooms WHERE id=? AND owner=? AND deleted_at IS NULL",
          )
          .bind(id, owner);
        const batch = await runWithManuallyEditedFallback((includeManuallyEdited) =>
          d1.batch([existsStmt, buildSegmentsStmt(includeManuallyEdited)]),
        );
        if (!batch[0].results[0]) throw new HttpError(404, "未找到课堂。");
        segRows = batch[1].results as RawSegment[];
      }
      firstChunk = false;

      const hasMoreInDb = segRows.length > chunkLimit;
      const items = hasMoreInDb ? segRows.slice(0, chunkLimit) : segRows;
      for (const row of items) {
        segments.push(parseSegmentRow(row));
        pageBytes += estimateSegmentRowBytes(row);
      }
      more = hasMoreInDb;
      remaining -= items.length;
      if (!hasMoreInDb || items.length === 0) {
        break;
      }
      currentCursor = segments[segments.length - 1].seq!;
      if (pageBytes >= MAX_CLASSROOM_PAGE_BYTES) {
        break;
      }
    }
  }

  if (more && segments.length > 0) {
    const remainder = trailingGroupRemainder(segments);
    if (remainder.length > 0) {
      const lastSeq = segments[segments.length - 1].seq!;
      const existsStmt = d1
        .prepare(
          "SELECT 1 AS ok FROM classrooms WHERE id=? AND owner=? AND deleted_at IS NULL",
        )
        .bind(id, owner);
      const [existsRes, extraRes] = await runWithManuallyEditedFallback(
        (includeManuallyEdited) => {
          const extraStmt = d1
            .prepare(
              `SELECT ${segmentSelectColumns(withSpeakers, includeManuallyEdited, withBookmarked)} FROM segments WHERE owner=? AND classroom_id=? AND seq>? ORDER BY seq LIMIT ?`,
            )
            .bind(owner, id, lastSeq, remainder.length + 1);
          return d1.batch([existsStmt, extraStmt]);
        },
      );
      if (!existsRes.results[0]) throw new HttpError(404, "未找到课堂。");
      const extraRows = extraRes.results as RawSegment[];
      let matched = 0;
      while (
        matched < remainder.length &&
        extraRows[matched]?.id === remainder[matched]
      ) {
        segments.push(parseSegmentRow(extraRows[matched]));
        matched++;
      }
      more = extraRows.length > matched;
    }
  }
  const nextCursor = more ? segments[segments.length - 1].seq! : null;

  if (includeMeta) {
    return {
      classroom: c!,
      segments,
      analyses: analyses!,
      nextCursor,
      ...(retiredSegmentIds.length > 0
        ? { retired_segment_ids: retiredSegmentIds }
        : {}),
    };
  }
  return {
    segments,
    nextCursor,
  };
    },
  );
}
export async function readClassroomPoll(
  owner: string,
  id: string,
  known: {
    revision: number;
    segmentsRevision?: number;
    speakerLabelsRevision?: number;
    analysisCount: number;
    latestAnalysisId: string;
  },
) {
  const d1 = db();
  return withSchemaFallback(
    d1,
    "speakerLabelsRevision",
    async (withSpeakerLabelsRevision) => {
      const meta = await d1
        .prepare(
          `SELECT revision, segments_revision${withSpeakerLabelsRevision ? ", speaker_labels_revision" : ""},
            (SELECT COUNT(*) FROM (SELECT 1 FROM analyses WHERE classroom_id=? AND owner=? LIMIT ?)) AS analysis_count,
            (SELECT id FROM analyses WHERE classroom_id=c.id AND owner=c.owner ORDER BY created_at DESC, rowid DESC LIMIT 1) AS latest_analysis_id
          FROM classrooms AS c WHERE c.id=? AND c.owner=? AND c.deleted_at IS NULL`,
        )
        .bind(id, owner, ANALYSES_LIMIT, id, owner)
        .first<{
          revision: number;
          segments_revision: number;
          speaker_labels_revision?: number;
          analysis_count: number;
          latest_analysis_id: string | null;
        }>();
      if (!meta) throw new HttpError(404, "未找到课堂。");
      if (
        meta.revision === known.revision &&
        (known.segmentsRevision === undefined ||
          meta.segments_revision === known.segmentsRevision) &&
        (known.speakerLabelsRevision === undefined ||
          !withSpeakerLabelsRevision ||
          meta.speaker_labels_revision === known.speakerLabelsRevision) &&
        meta.analysis_count === known.analysisCount &&
        (meta.latest_analysis_id ?? "") === known.latestAnalysisId
      )
        return { unchanged: true as const };
      return readClassroom(owner, id, 0, 0);
    },
  );
}
const ANALYSES_SELECT_SQL =
  "SELECT id,classroom_id,title,content,created_at FROM analyses WHERE classroom_id=? AND owner=? ORDER BY created_at DESC, rowid DESC LIMIT ?";

export async function readAnalyses(owner: string, id: string) {
  const d1 = db();
  const [existsRes, analysesRes] = await d1.batch([
    d1
      .prepare(
        "SELECT 1 FROM classrooms WHERE id=? AND owner=? AND deleted_at IS NULL",
      )
      .bind(id, owner),
    d1.prepare(ANALYSES_SELECT_SQL).bind(id, owner, ANALYSES_LIMIT),
  ]);
  if (!existsRes.results.length) throw new HttpError(404, "未找到课堂。");
  return analysesRes.results as Analysis[];
}
export async function readClassroomNotesWithAnalyses(
  owner: string,
  id: string,
) {
  const d1 = db();
  const [classroomRes, analysesRes] = await d1.batch([
    d1
      .prepare(
        "SELECT id,title,notes FROM classrooms WHERE id=? AND owner=? AND deleted_at IS NULL",
      )
      .bind(id, owner),
    d1.prepare(ANALYSES_SELECT_SQL).bind(id, owner, ANALYSES_LIMIT),
  ]);
  const row = classroomRes.results[0] as
    | { id: string; title: string; notes: string }
    | undefined;
  if (!row) throw new HttpError(404, "未找到课堂。");
  return {
    classroom_id: row.id,
    title: row.title,
    notes: row.notes,
    analyses: analysesRes.results as Analysis[],
  };
}
export async function saveNotes(
  owner: string,
  id: string,
  notes: string,
  revision: number,
) {
  const d1 = db();
  const { updateResult, postRow } = await withSchemaFallbacks(
    d1,
    ["folders", "speakers", "speakerLabelsRevision"],
    async ({
      folders: withFolders,
      speakers: withSpeakers,
      speakerLabelsRevision: withSpeakerLabelsRevision,
    }) => {
      const updateStmt = d1
        .prepare(
          "UPDATE classrooms SET notes=?,revision=revision+1 WHERE id=? AND owner=? AND revision=? AND deleted_at IS NULL",
        )
        .bind(notes, id, owner, revision);
      const selectStmt = buildClassroomSelectStmt(d1, owner, id, {
        withFolders,
        withSpeakers,
        withSpeakerLabelsRevision,
      });
      const { canonical, extraAfter } = await batchWithFtsFallbackAndExtra(
        d1,
        [updateStmt],
        buildClassroomFieldFtsStmts(d1, owner, id, "notes", notes),
        [selectStmt],
      );
      return {
        updateResult: canonical[0],
        postRow: (extraAfter[0]?.results?.[0] as RawClassroom | undefined) ?? null,
      };
    },
  );
  if (!postRow) throw new HttpError(404, "未找到课堂。");
  if (!updateResult.meta.changes)
    throw new HttpError(
      409,
      "笔记已在其他窗口更新，请复制当前草稿后重新加载课堂。",
    );
  return parseClassroomRow(postRow);
}
export async function saveSpeakerLabels(
  owner: string,
  id: string,
  speakerLabels: Record<string, string>,
  speakerLabelsRevision: number,
) {
  const entries = Object.entries(speakerLabels);
  if (entries.length > MAX_SPEAKER_LABELS_COUNT) {
    throw new HttpError(400, "发言人标签数量超出上限。");
  }
  const sanitized: Record<string, string> = {};
  for (const [key, value] of entries) {
    if (!SPEAKER_ID_RE.test(key)) {
      throw new HttpError(400, "发言人标识无效。");
    }
    const clean = sanitizeSpeakerDisplayName(value);
    if (!clean) continue;
    sanitized[key] = clean;
  }
  const d1 = db();
  const serialized = JSON.stringify(sanitized);
  const { updateResult, postRow } = await withSchemaFallbacks(
    d1,
    ["folders", "speakers", "speakerLabelsRevision"],
    async ({
      folders: withFolders,
      speakers: withSpeakers,
      speakerLabelsRevision: withSpeakerLabelsRevision,
    }) => {
      const updateStmt = withSpeakerLabelsRevision
        ? d1
            .prepare(
              "UPDATE classrooms SET speaker_labels=?,speaker_labels_revision=speaker_labels_revision+1 WHERE id=? AND owner=? AND speaker_labels_revision=? AND deleted_at IS NULL",
            )
            .bind(serialized, id, owner, speakerLabelsRevision)
        : d1
            .prepare(
              "UPDATE classrooms SET speaker_labels=? WHERE id=? AND owner=? AND deleted_at IS NULL",
            )
            .bind(serialized, id, owner);
      const selectStmt = buildClassroomSelectStmt(d1, owner, id, {
        withFolders,
        withSpeakers,
        withSpeakerLabelsRevision,
      });
      const [updateRes, selectRes] = await d1.batch([updateStmt, selectStmt]);
      return {
        updateResult: updateRes,
        postRow: (selectRes.results[0] as RawClassroom | undefined) ?? null,
      };
    },
  );
  if (!postRow) throw new HttpError(404, "未找到课堂。");
  if (!updateResult.meta.changes) {
    throw new HttpError(409, "课堂已在其他窗口更新，请刷新后重试。");
  }
  return parseClassroomRow(postRow);
}
export async function saveSegments(owner: string, id: string, rows: Segment[]) {
  const d1 = db();
  if (!rows.length) {
    const existing = await d1
      .prepare(
        "SELECT segments_revision FROM classrooms WHERE id=? AND owner=? AND deleted_at IS NULL",
      )
      .bind(id, owner)
      .first<{ segments_revision: number }>();
    if (!existing) throw new HttpError(404, "未找到课堂。");
    return { saved: 0, segments_revision: existing.segments_revision ?? 0 };
  }
  if (new Set(rows.map((row) => row.id)).size !== rows.length)
    throw new HttpError(400, "重复的原文片段标识。");
  const incomingJson = JSON.stringify(
    rows.map((s) => ({
      id: s.id,
      offset_ms: s.offset_ms,
      english: s.english,
      chinese:
        s.translation_group?.length || !s.chinese.trim() ? "" : s.chinese,
      speaker: normalizeSpeakerInput(s.speaker),
    })),
  );
  const explicitRetryIds = rows
    .filter(
      (s) =>
        Boolean(s.explicit_retry) &&
        !s.translation_group?.length &&
        Boolean(s.chinese.trim()),
    )
    .map((s) => s.id);
  const explicitRetryJson = explicitRetryIds.length
    ? JSON.stringify(explicitRetryIds)
    : null;
  return withSchemaFallback(d1, "speakers", async (withSpeakers) => {
  const grouped = rows.filter((row) => row.translation_group?.length);
  if (!grouped.length) {
    const rowIds = rows.map((r) => r.id);
    const rowIdsJson = JSON.stringify(rowIds);
    const buildUngroupedInsertStmt = (
      includeManuallyEdited: boolean,
      guardRetired: boolean,
    ) => {
      const useExplicitRetry =
        includeManuallyEdited && explicitRetryJson !== null;
      const caseGuard = !includeManuallyEdited
        ? ""
        : useExplicitRetry
          ? " AND (segments.manually_edited=0 OR (trim(segments.chinese)='' AND segments.english IS excluded.english AND EXISTS (SELECT 1 FROM json_each(?) AS er WHERE er.value=segments.id)))"
          : " AND segments.manually_edited=0";
      const whereGuard = !includeManuallyEdited
        ? ""
        : useExplicitRetry
          ? " AND (segments.manually_edited=0 OR (trim(excluded.chinese)<>'' AND segments.translation_group='[]' AND segments.translation_anchor_id IS NULL AND trim(segments.chinese)='' AND segments.english IS excluded.english AND EXISTS (SELECT 1 FROM json_each(?) AS er WHERE er.value=segments.id)))"
          : " AND segments.manually_edited=0";
      if (guardRetired) {
        const params: (string | number)[] = [
          incomingJson,
          id,
          owner,
          id,
          owner,
        ];
        if (useExplicitRetry) {
          params.push(explicitRetryJson, explicitRetryJson);
        }
        return d1
          .prepare(
            withSpeakers
              ? `WITH incoming AS (
                SELECT
                  json_extract(value,'$.id') AS id,
                  json_extract(value,'$.offset_ms') AS offset_ms,
                  json_extract(value,'$.english') AS english,
                  json_extract(value,'$.chinese') AS chinese,
                  json_extract(value,'$.speaker') AS speaker
                FROM json_each(?)
              ),
              permitted AS MATERIALIZED (
                SELECT 1 FROM classrooms
                WHERE id=? AND owner=? AND deleted_at IS NULL
                  AND NOT EXISTS (
                    SELECT 1 FROM incoming AS inc
                    JOIN retired_segments AS r ON r.id=inc.id
                  )
              )
              INSERT INTO segments(id,classroom_id,owner,offset_ms,english,chinese,speaker)
              SELECT inc.id, ?, ?, inc.offset_ms, inc.english, inc.chinese, inc.speaker
              FROM incoming AS inc
              WHERE EXISTS (SELECT 1 FROM permitted)
              ON CONFLICT(id) DO UPDATE SET
                chinese=CASE
                  WHEN trim(excluded.chinese)<>'' AND segments.translation_group='[]' AND segments.translation_anchor_id IS NULL AND segments.english=excluded.english${caseGuard}
                  THEN excluded.chinese
                  ELSE segments.chinese
                END
              WHERE segments.owner=excluded.owner AND segments.classroom_id=excluded.classroom_id${whereGuard}`
              : `WITH incoming AS (
                SELECT
                  json_extract(value,'$.id') AS id,
                  json_extract(value,'$.offset_ms') AS offset_ms,
                  json_extract(value,'$.english') AS english,
                  json_extract(value,'$.chinese') AS chinese
                FROM json_each(?)
              ),
              permitted AS MATERIALIZED (
                SELECT 1 FROM classrooms
                WHERE id=? AND owner=? AND deleted_at IS NULL
                  AND NOT EXISTS (
                    SELECT 1 FROM incoming AS inc
                    JOIN retired_segments AS r ON r.id=inc.id
                  )
              )
              INSERT INTO segments(id,classroom_id,owner,offset_ms,english,chinese)
              SELECT inc.id, ?, ?, inc.offset_ms, inc.english, inc.chinese
              FROM incoming AS inc
              WHERE EXISTS (SELECT 1 FROM permitted)
              ON CONFLICT(id) DO UPDATE SET
                chinese=CASE
                  WHEN trim(excluded.chinese)<>'' AND segments.translation_group='[]' AND segments.translation_anchor_id IS NULL AND segments.english=excluded.english${caseGuard}
                  THEN excluded.chinese
                  ELSE segments.chinese
                END
              WHERE segments.owner=excluded.owner AND segments.classroom_id=excluded.classroom_id${whereGuard}`,
          )
          .bind(...params);
      }
      const params: (string | number)[] = [id, owner, incomingJson, id, owner];
      if (useExplicitRetry) {
        params.push(explicitRetryJson, explicitRetryJson);
      }
      return d1
        .prepare(
          withSpeakers
            ? `INSERT INTO segments(id,classroom_id,owner,offset_ms,english,chinese,speaker)
        SELECT
          json_extract(value,'$.id'),
          ?,
          ?,
          json_extract(value,'$.offset_ms'),
          json_extract(value,'$.english'),
          json_extract(value,'$.chinese'),
          json_extract(value,'$.speaker')
        FROM json_each(?)
        WHERE EXISTS (SELECT 1 FROM classrooms WHERE id=? AND owner=? AND deleted_at IS NULL)
        ON CONFLICT(id) DO UPDATE SET
          chinese=CASE
            WHEN trim(excluded.chinese)<>'' AND segments.translation_group='[]' AND segments.translation_anchor_id IS NULL AND segments.english=excluded.english${caseGuard}
            THEN excluded.chinese
            ELSE segments.chinese
          END
        WHERE segments.owner=excluded.owner AND segments.classroom_id=excluded.classroom_id${whereGuard}`
            : `INSERT INTO segments(id,classroom_id,owner,offset_ms,english,chinese)
        SELECT
          json_extract(value,'$.id'),
          ?,
          ?,
          json_extract(value,'$.offset_ms'),
          json_extract(value,'$.english'),
          json_extract(value,'$.chinese')
        FROM json_each(?)
        WHERE EXISTS (SELECT 1 FROM classrooms WHERE id=? AND owner=? AND deleted_at IS NULL)
        ON CONFLICT(id) DO UPDATE SET
          chinese=CASE
            WHEN trim(excluded.chinese)<>'' AND segments.translation_group='[]' AND segments.translation_anchor_id IS NULL AND segments.english=excluded.english${caseGuard}
            THEN excluded.chinese
            ELSE segments.chinese
          END
        WHERE segments.owner=excluded.owner AND segments.classroom_id=excluded.classroom_id${whereGuard}`,
        )
        .bind(...params);
    };
    const bumpRevStmt = d1
      .prepare(
        "UPDATE classrooms SET segments_revision=segments_revision+1 WHERE id=? AND owner=? AND deleted_at IS NULL AND changes()>0",
      )
      .bind(id, owner);
    const readRevStmt = d1
      .prepare(
        "SELECT segments_revision FROM classrooms WHERE id=? AND owner=? AND deleted_at IS NULL",
      )
      .bind(id, owner);
    const retiredCheckStmt = d1
      .prepare(
        "SELECT id FROM retired_segments WHERE id IN (SELECT value FROM json_each(?)) LIMIT 1",
      )
      .bind(rowIdsJson);
    const ftsAfter = buildSegmentUpsertFtsStmts(d1, owner, id, rowIds);
    const { insertResult, revRow, hasRetired } = await runWithSchemaFallbacks(
      async ({ includeManuallyEdited, includeRetiredSegments }) => {
        const stmts = includeRetiredSegments
          ? [
              buildUngroupedInsertStmt(includeManuallyEdited, true),
              bumpRevStmt,
              readRevStmt,
              retiredCheckStmt,
            ]
          : [
              buildUngroupedInsertStmt(includeManuallyEdited, false),
              bumpRevStmt,
              readRevStmt,
            ];
        const results = await batchWithFtsFallback(d1, stmts, {
          after: ftsAfter,
        });
        return {
          insertResult: results[0],
          revRow: results[2].results[0] as
            | { segments_revision: number }
            | undefined,
          hasRetired: includeRetiredSegments
            ? results[3].results.length > 0
            : false,
        };
      },
    );
    if (!revRow) throw new HttpError(404, "未找到课堂。");
    if (hasRetired) {
      throw new HttpError(409, "原文片段已合并并解散，请刷新课堂后重试。");
    }
    return {
      saved: insertResult.meta.changes,
      segments_revision: revRow.segments_revision,
    };
  }
  const claimed = new Set<string>();
  for (const s of grouped) {
    const ids = s.translation_group!;
    if (
      ids[0] !== s.id ||
      !s.chinese.trim() ||
      new Set(ids).size !== ids.length ||
      ids.some((source) => claimed.has(source))
    )
      throw new HttpError(400, "翻译分组无效。");
    ids.forEach((source) => claimed.add(source));
  }
  const lookupIds = [...new Set([...rows.map((row) => row.id), ...claimed])];
  const lookupIdsJson = JSON.stringify(lookupIds);
  const existingResults = await runWithSchemaFallbacks(
    async ({ includeManuallyEdited, includeRetiredSegments }) => {
      if (includeRetiredSegments) {
        const combined = await d1
          .prepare(
            `SELECT '' AS id,'' AS classroom_id,'' AS owner,-1 AS seq,'' AS english,'[]' AS translation_group,NULL AS translation_anchor_id${withSpeakers ? ",NULL AS speaker" : ""}${includeManuallyEdited ? ",0 AS manually_edited" : ""},-1 AS is_retired
            FROM classrooms
            WHERE id=? AND owner=? AND deleted_at IS NULL
            UNION ALL
            SELECT id,classroom_id,owner,seq,english,translation_group,translation_anchor_id${withSpeakers ? ",speaker" : ""}${includeManuallyEdited ? ",manually_edited" : ""},0 AS is_retired
            FROM segments
            WHERE id IN (SELECT value FROM json_each(?))
            UNION ALL
            SELECT id,classroom_id,owner,0 AS seq,'' AS english,'[]' AS translation_group,NULL AS translation_anchor_id${withSpeakers ? ",NULL AS speaker" : ""}${includeManuallyEdited ? ",0 AS manually_edited" : ""},1 AS is_retired
            FROM retired_segments
            WHERE id IN (SELECT value FROM json_each(?))
            ORDER BY seq`,
          )
          .bind(id, owner, lookupIdsJson, lookupIdsJson)
          .all<{
            id: string;
            classroom_id: string;
            owner: string;
            seq: number;
            english: string;
            translation_group: string;
            translation_anchor_id: string | null;
            speaker?: string | null;
            manually_edited?: number | null;
            is_retired: number;
          }>();
        if (!combined.results.some((r) => r.is_retired === -1))
          throw new HttpError(404, "未找到课堂。");
        if (combined.results.some((r) => r.is_retired === 1)) {
          throw new HttpError(409, "原文片段已合并并解散，请重新加载课堂。");
        }
        return combined.results.filter((r) => r.is_retired === 0);
      }
      const cols = [
        "id",
        "classroom_id",
        "owner",
        "seq",
        "english",
        "translation_group",
        "translation_anchor_id",
      ];
      if (withSpeakers) cols.push("speaker");
      if (includeManuallyEdited) cols.push("manually_edited");
      const legacyRows = await d1
        .prepare(
          `SELECT '' AS id,'' AS classroom_id,'' AS owner,-1 AS seq,'' AS english,'[]' AS translation_group,NULL AS translation_anchor_id${withSpeakers ? ",NULL AS speaker" : ""}${includeManuallyEdited ? ",0 AS manually_edited" : ""},1 AS is_classroom
          FROM classrooms
          WHERE id=? AND owner=? AND deleted_at IS NULL
          UNION ALL
          SELECT ${cols.join(",")},0 AS is_classroom
          FROM segments
          WHERE id IN (SELECT value FROM json_each(?))
          ORDER BY seq`,
        )
        .bind(id, owner, lookupIdsJson)
        .all<{
          id: string;
          classroom_id: string;
          owner: string;
          seq: number;
          english: string;
          translation_group: string;
          translation_anchor_id: string | null;
          speaker?: string | null;
          manually_edited?: number | null;
          is_classroom: number;
        }>();
      if (!legacyRows.results.some((r) => r.is_classroom === 1))
        throw new HttpError(404, "未找到课堂。");
      return legacyRows.results.filter((r) => r.is_classroom === 0);
    },
  );
  const allExistingIds = new Set(existingResults.map((r) => r.id));
  const existingById = new Map(
    existingResults
      .filter((r) => r.classroom_id === id && r.owner === owner)
      .map((r) => [r.id, r]),
  );
  const incomingById = new Map(rows.map((r) => [r.id, r]));
  const newRowIndexById = new Map<string, number>();
  let nextNewIndex = 0;
  for (const row of rows) {
    if (!allExistingIds.has(row.id)) {
      newRowIndexById.set(row.id, nextNewIndex++);
    }
  }
  const ranges: { min: number; max: number; count: number }[] = [];
  const mustBeLastSeqs: number[] = [];
  const englishOverrides: {
    id: string;
    translation_group: string;
    content: string;
  }[] = [];
  const removedEnglishIds: string[] = [];
  const memberUpdates: {
    id: string;
    anchor_id: string;
    is_anchor: number;
    expected_new: number;
    chinese: string | null;
    translation_group: string | null;
    existing_speaker: string | null;
    expected_speaker: string | null;
  }[] = [];
  for (const s of grouped) {
    const ids = s.translation_group!;
    let prevIsNew = -1;
    let prevPos = -Infinity;
    const existingSeqs: number[] = [];
    const newIndexes: number[] = [];
    for (const memberId of ids) {
      const existing = existingById.get(memberId);
      const newIndex = newRowIndexById.get(memberId);
      if (existing === undefined && newIndex === undefined)
        throw new HttpError(409, "原文尚未全部同步，翻译分组将稍后重试。");
      const isNew = existing !== undefined ? 0 : 1;
      const pos = existing !== undefined ? existing.seq : newIndex!;
      if (isNew < prevIsNew || (isNew === prevIsNew && pos <= prevPos))
        throw new HttpError(409, "原文尚未全部同步，翻译分组将稍后重试。");
      prevIsNew = isNew;
      prevPos = pos;
      if (isNew === 0) existingSeqs.push(pos);
      else newIndexes.push(pos);
    }
    if (existingSeqs.length > 1) {
      ranges.push({
        min: existingSeqs[0],
        max: existingSeqs.at(-1)!,
        count: existingSeqs.length,
      });
    }
    if (newIndexes.length > 0) {
      if (newIndexes.at(-1)! - newIndexes[0] + 1 !== newIndexes.length)
        throw new HttpError(400, "翻译只能合并相邻原文片段。");
      if (existingSeqs.length > 0) {
        if (newIndexes[0] !== 0)
          throw new HttpError(400, "翻译只能合并相邻原文片段。");
        mustBeLastSeqs.push(existingSeqs.at(-1)!);
      }
    }
    const anchorExisting = existingById.get(ids[0]);
    const anchorSpeaker =
      (anchorExisting !== undefined
        ? anchorExisting.speaker
        : normalizeSpeakerInput(incomingById.get(ids[0])?.speaker)) ?? "";
    for (const memberId of ids.slice(1)) {
      const memberExisting = existingById.get(memberId);
      const memberSpeaker =
        (memberExisting !== undefined
          ? memberExisting.speaker
          : normalizeSpeakerInput(incomingById.get(memberId)?.speaker)) ?? "";
      if (memberSpeaker !== anchorSpeaker) {
        throw new HttpError(400, "翻译分组不能跨发言人合并。");
      }
    }
    const groupJson = JSON.stringify(ids);
    englishOverrides.push({
      id: s.id,
      translation_group: groupJson,
      content: joinEnglishFragments(
        ids.map(
          (memberId) =>
            existingById.get(memberId)?.english ??
            incomingById.get(memberId)?.english ??
            "",
        ),
      ),
    });
    const expectedGroupSpeaker = anchorSpeaker || null;
    memberUpdates.push({
      id: s.id,
      anchor_id: s.id,
      is_anchor: 1,
      expected_new: existingById.has(s.id) ? 0 : 1,
      chinese: s.chinese,
      translation_group: groupJson,
      existing_speaker: existingById.get(s.id)?.speaker ?? null,
      expected_speaker: expectedGroupSpeaker,
    });
    for (const memberId of ids.slice(1)) {
      removedEnglishIds.push(memberId);
      memberUpdates.push({
        id: memberId,
        anchor_id: s.id,
        is_anchor: 0,
        expected_new: existingById.has(memberId) ? 0 : 1,
        chinese: "",
        translation_group: null,
        existing_speaker: existingById.get(memberId)?.speaker ?? null,
        expected_speaker: expectedGroupSpeaker,
      });
    }
  }
  for (const u of memberUpdates) {
    const existing = existingById.get(u.id);
    if (!existing) continue;
    if (existing.manually_edited) {
      throw new HttpError(409, "原文已手动编辑，请重新加载课堂。");
    }
    if (
      (existing.translation_anchor_id !== null &&
        existing.translation_anchor_id !== u.anchor_id) ||
      (u.is_anchor === 1 &&
        existing.translation_group !== "[]" &&
        existing.translation_group !== u.translation_group) ||
      (u.is_anchor === 0 && existing.translation_group !== "[]")
    ) {
      throw new HttpError(409, "原文已属于其他翻译分组，请重新加载课堂。");
    }
  }
  if (ranges.length) {
    const nonAdjacent = await d1
      .prepare(
        `SELECT 1 FROM json_each(?) AS r
        WHERE (
          SELECT COUNT(*) FROM segments
          WHERE classroom_id=? AND owner=?
            AND seq BETWEEN json_extract(r.value,'$.min') AND json_extract(r.value,'$.max')
        )<>json_extract(r.value,'$.count')
        LIMIT 1`,
      )
      .bind(JSON.stringify(ranges), id, owner)
      .first<{ 1: number }>();
    if (nonAdjacent)
      throw new HttpError(400, "翻译只能合并相邻原文片段。");
  }
  if (mustBeLastSeqs.length) {
    const afterLast = await d1
      .prepare(
        "SELECT 1 FROM segments WHERE classroom_id=? AND owner=? AND seq>? LIMIT 1",
      )
      .bind(id, owner, Math.min(...mustBeLastSeqs))
      .first<{ 1: number }>();
    if (afterLast)
      throw new HttpError(400, "翻译只能合并相邻原文片段。");
  }
  const memberUpdatesJson = JSON.stringify(memberUpdates);
  const insertTailGuardSql = mustBeLastSeqs.length
    ? "AND NOT EXISTS (SELECT 1 FROM segments WHERE classroom_id=? AND owner=? AND seq>?)"
    : "";
  const insertParams: (string | number)[] = [
    incomingJson,
    memberUpdatesJson,
    id,
    owner,
    id,
    owner,
  ];
  if (mustBeLastSeqs.length) {
    insertParams.push(id, owner, Math.min(...mustBeLastSeqs));
  }
  insertParams.push(id, owner);
  const buildGroupedInsertStmt = (
    includeManuallyEdited: boolean,
    guardRetired: boolean,
  ) => {
    const useExplicitRetry =
      includeManuallyEdited && explicitRetryJson !== null;
    const caseGuard = !includeManuallyEdited
      ? ""
      : useExplicitRetry
        ? " AND (segments.manually_edited=0 OR (trim(segments.chinese)='' AND segments.english IS excluded.english AND EXISTS (SELECT 1 FROM json_each(?) AS er WHERE er.value=segments.id)))"
        : " AND segments.manually_edited=0";
    const whereGuard = !includeManuallyEdited
      ? ""
      : useExplicitRetry
        ? " AND (segments.manually_edited=0 OR (trim(excluded.chinese)<>'' AND segments.translation_group='[]' AND segments.translation_anchor_id IS NULL AND trim(segments.chinese)='' AND segments.english IS excluded.english AND EXISTS (SELECT 1 FROM json_each(?) AS er WHERE er.value=segments.id)))"
        : " AND segments.manually_edited=0";
    const params = useExplicitRetry
      ? [...insertParams, explicitRetryJson, explicitRetryJson]
      : insertParams;
    return d1
      .prepare(
        `WITH incoming AS (
        SELECT
          json_extract(value,'$.id') AS id,
          json_extract(value,'$.offset_ms') AS offset_ms,
          json_extract(value,'$.english') AS english,
          json_extract(value,'$.chinese') AS chinese,
          json_extract(value,'$.speaker') AS speaker
        FROM json_each(?)
      ),
      updates AS (
        SELECT
          json_extract(value,'$.id') AS id,
          json_extract(value,'$.anchor_id') AS anchor_id,
          json_extract(value,'$.is_anchor') AS is_anchor,
          json_extract(value,'$.expected_new') AS expected_new,
          json_extract(value,'$.translation_group') AS translation_group,
          json_extract(value,'$.existing_speaker') AS existing_speaker
        FROM json_each(?)
      ),
      permitted AS MATERIALIZED (
        SELECT 1 FROM classrooms WHERE id=? AND owner=? AND deleted_at IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM updates AS u LEFT JOIN segments AS s
          ON s.id=u.id
          WHERE (
            u.expected_new=1
            AND s.id IS NOT NULL
          )
          OR (
            u.expected_new=0
            AND s.id IS NULL
          )
          OR (
            s.id IS NULL
            AND NOT EXISTS (SELECT 1 FROM incoming AS inc WHERE inc.id=u.id)
          )
          OR (
            s.id IS NOT NULL
            AND (s.classroom_id<>? OR s.owner<>?)
          )${
            withSpeakers
              ? `
          OR (
            s.id IS NOT NULL
            AND s.speaker IS NOT u.existing_speaker
          )`
              : ""
          }
          OR (
            s.translation_anchor_id IS NOT NULL
            AND s.translation_anchor_id<>u.anchor_id
          )
          OR (
            u.is_anchor=1
            AND s.translation_group<>'[]'
            AND s.translation_group<>u.translation_group
          )
          OR (
            u.is_anchor=0
            AND s.translation_group<>'[]'
          )${includeManuallyEdited ? "\n          OR (s.id IS NOT NULL AND s.manually_edited<>0)" : ""}
        )
        ${
          guardRetired
            ? `AND NOT EXISTS (
          SELECT 1 FROM incoming AS inc
          JOIN retired_segments AS r ON r.id=inc.id
        )
        AND NOT EXISTS (
          SELECT 1 FROM updates AS u
          JOIN retired_segments AS r ON r.id=u.id
        )`
            : ""
        }
        ${insertTailGuardSql}
      )
      ${
        withSpeakers
          ? `INSERT INTO segments(id,classroom_id,owner,offset_ms,english,chinese,speaker)
      SELECT inc.id, ?, ?, inc.offset_ms, inc.english, inc.chinese, inc.speaker
      FROM incoming AS inc
      WHERE EXISTS (SELECT 1 FROM permitted)
      ON CONFLICT(id) DO UPDATE SET
        chinese=CASE
          WHEN trim(excluded.chinese)<>'' AND segments.translation_group='[]' AND segments.translation_anchor_id IS NULL AND segments.english=excluded.english${caseGuard}
          THEN excluded.chinese
          ELSE segments.chinese
        END
      WHERE segments.owner=excluded.owner AND segments.classroom_id=excluded.classroom_id${whereGuard}`
          : `INSERT INTO segments(id,classroom_id,owner,offset_ms,english,chinese)
      SELECT inc.id, ?, ?, inc.offset_ms, inc.english, inc.chinese
      FROM incoming AS inc
      WHERE EXISTS (SELECT 1 FROM permitted)
      ON CONFLICT(id) DO UPDATE SET
        chinese=CASE
          WHEN trim(excluded.chinese)<>'' AND segments.translation_group='[]' AND segments.translation_anchor_id IS NULL AND segments.english=excluded.english${caseGuard}
          THEN excluded.chinese
          ELSE segments.chinese
        END
      WHERE segments.owner=excluded.owner AND segments.classroom_id=excluded.classroom_id${whereGuard}`
      }`,
      )
      .bind(...params);
  };
  const buildGroupedUpdateStmt = (includeManuallyEdited: boolean) =>
    d1
      .prepare(
        `WITH updates AS (
        SELECT
          json_extract(value,'$.id') AS id,
          json_extract(value,'$.anchor_id') AS anchor_id,
          json_extract(value,'$.is_anchor') AS is_anchor,
          json_extract(value,'$.chinese') AS chinese,
          json_extract(value,'$.translation_group') AS translation_group,
          json_extract(value,'$.expected_speaker') AS expected_speaker
        FROM json_each(?)
      ),
      permitted AS MATERIALIZED (
        SELECT 1 FROM classrooms WHERE id=? AND owner=? AND deleted_at IS NULL
        AND changes()>0
        AND NOT EXISTS (
          SELECT 1 FROM updates AS u LEFT JOIN segments AS s
          ON s.id=u.id AND s.classroom_id=? AND s.owner=?
          WHERE s.id IS NULL${
            withSpeakers ? "\n            OR s.speaker IS NOT u.expected_speaker" : ""
          }
            OR (
              s.translation_anchor_id IS NOT NULL
              AND s.translation_anchor_id<>u.anchor_id
            )
            OR (
              u.is_anchor=1
              AND s.translation_group<>'[]'
              AND s.translation_group<>u.translation_group
            )
            OR (
              u.is_anchor=0
              AND s.translation_group<>'[]'
            )${includeManuallyEdited ? "\n            OR s.manually_edited<>0" : ""}
        )
      )
      UPDATE segments SET
        chinese=COALESCE(u.chinese, segments.chinese),
        translation_group=COALESCE(u.translation_group, segments.translation_group),
        translation_anchor_id=u.anchor_id
      FROM updates AS u
      WHERE segments.id=u.id AND +segments.classroom_id=? AND +segments.owner=?
        AND EXISTS (SELECT 1 FROM permitted)`,
      )
      .bind(
        memberUpdatesJson,
        id,
        owner,
        id,
        owner,
        id,
        owner,
      );
  const bumpRevStmt = d1
    .prepare(
      "UPDATE classrooms SET segments_revision=segments_revision+1 WHERE id=? AND owner=? AND deleted_at IS NULL AND changes()=?",
    )
    .bind(id, owner, memberUpdates.length);
  const readRevStmt = d1
    .prepare(
      "SELECT segments_revision FROM classrooms WHERE id=? AND owner=? AND deleted_at IS NULL",
    )
    .bind(id, owner);
  const committedGroupedRows = memberUpdates.map((u) => ({
    id: u.id,
    chinese: u.chinese ?? "",
    translation_group: u.is_anchor === 1 ? (u.translation_group ?? "[]") : "[]",
    translation_anchor_id: u.anchor_id,
    ...(withSpeakers ? { speaker: u.expected_speaker } : {}),
  }));
  const groupedFtsAfter = buildSegmentUpsertFtsStmts(
    d1,
    owner,
    id,
    [
      ...new Set([
        ...rows.map((r) => r.id),
        ...memberUpdates.map((u) => u.id),
      ]),
    ],
    {
      overrides: englishOverrides,
      removedIds: removedEnglishIds,
    },
    committedGroupedRows,
    withSpeakers,
  );
  const [insertResult, updateResult, , revResult] =
    await runWithSchemaFallbacks(
      ({ includeManuallyEdited, includeRetiredSegments }) =>
        batchWithFtsFallback(
          d1,
          [
            buildGroupedInsertStmt(
              includeManuallyEdited,
              includeRetiredSegments,
            ),
            buildGroupedUpdateStmt(includeManuallyEdited),
            bumpRevStmt,
            readRevStmt,
          ],
          { after: groupedFtsAfter },
        ),
    );
  if (updateResult.meta.changes !== memberUpdates.length)
    throw new HttpError(409, "原文已属于其他翻译分组，请重新加载课堂。");
  const revRow = revResult.results[0] as
    | { segments_revision: number }
    | undefined;
  if (!revRow) throw new HttpError(404, "未找到课堂。");
  return {
    saved: insertResult.meta.changes,
    segments_revision: revRow.segments_revision,
  };
  });
}
/** Atomically replace a whole translated window only if its previous contents still match. */
export async function refineTranslations(
  owner: string,
  id: string,
  expected: TranslationSnapshot[],
  groups: TranslationGroup[],
) {
  const ids = expected.map((r) => r.id);
  if (
    new Set(ids).size !== ids.length ||
    expected.some((r) =>
      (r.translation_group || []).some((source) => !ids.includes(source)),
    )
  )
    throw new HttpError(400, "整理必须包含完整的相邻翻译分组。");
  try {
    validateGroups(
      expected.map((r) => ({ id: r.id, text: "" })),
      groups,
      true,
    );
  } catch {
    throw new HttpError(400, "整理结果遗漏或重复了原文。");
  }
  const d1 = db();
  const placeholders = ids.map(() => "?").join(",");
  return withSchemaFallback(d1, "speakers", async (withSpeakers) => {
  const joined = await d1
    .prepare(
      `WITH matched AS (
        SELECT
          c.id AS classroom_id,
          c.segments_revision AS segments_revision,
          s.id,
          s.seq,
          s.english,
          s.chinese,
          s.translation_group,
          s.translation_anchor_id${withSpeakers ? ",\n          s.speaker" : ""}
        FROM classrooms AS c
        LEFT JOIN segments AS s
          ON +s.classroom_id=c.id
          AND s.owner=c.owner
          AND s.id IN (${placeholders})
        WHERE c.id=? AND c.owner=? AND c.deleted_at IS NULL
      ),
      bounds AS (
        SELECT MIN(seq) AS min_seq, MAX(seq) AS max_seq
        FROM matched
        WHERE seq IS NOT NULL
      ),
      adjacency AS (
        SELECT
          CASE
            WHEN bounds.min_seq IS NULL THEN 0
            ELSE (
              SELECT COUNT(*) FROM segments
              WHERE classroom_id=? AND owner=? AND seq BETWEEN bounds.min_seq AND bounds.max_seq
            )
          END AS between_count
        FROM bounds
      )
      SELECT m.*, a.between_count
      FROM matched AS m
      CROSS JOIN adjacency AS a
      ORDER BY m.seq`,
    )
    .bind(...ids, id, owner, id, owner)
    .all<{
      classroom_id: string;
      segments_revision: number;
      id: string | null;
      seq: number | null;
      english: string | null;
      chinese: string | null;
      translation_group: string | null;
      translation_anchor_id: string | null;
      speaker?: string | null;
      between_count: number;
    }>();
  if (!joined.results.length) throw new HttpError(404, "未找到课堂。");
  const sources = joined.results.filter(
    (
      r,
    ): r is {
      classroom_id: string;
      segments_revision: number;
      id: string;
      seq: number;
      english: string;
      chinese: string;
      translation_group: string;
      translation_anchor_id: string | null;
      speaker: string | null;
      between_count: number;
    } => r.id !== null && r.seq !== null,
  );
  if (
    sources.length !== ids.length ||
    sources.some((r, i) => r.id !== ids[i])
  )
    throw new HttpError(409, "原文尚未同步或已更新，请重试整理。");
  if (
    withSpeakers &&
    expected.some(
      (e, i) =>
        e.speaker !== undefined &&
        (sources[i].speaker?.trim() || null) !== (e.speaker?.trim() || null),
    )
  )
    throw new HttpError(409, "发言人标签已更新，请重新整理译文。");
  const speakerById = new Map(sources.map((r) => [r.id, r.speaker ?? ""]));
  for (const g of groups) {
    const firstSpeaker = speakerById.get(g.ids[0]) ?? "";
    for (const memberId of g.ids.slice(1)) {
      if ((speakerById.get(memberId) ?? "") !== firstSpeaker) {
        throw new HttpError(400, "翻译分组不能跨发言人合并。");
      }
    }
  }
  if (sources[0].between_count !== ids.length)
    throw new HttpError(400, "只能整理相邻原文片段。");
  const anchors = new Map(groups.map((g) => [g.ids[0], g]));
  const anchorOf = new Map<string, string>();
  for (const g of groups) {
    for (const memberId of g.ids) anchorOf.set(memberId, g.ids[0]);
  }
  const desired = ids.map((source) => ({
    id: source,
    chinese: anchors.get(source)?.translation || "",
    translation_group: anchors.get(source)?.ids || [],
    translation_anchor_id: anchorOf.get(source) ?? null,
  }));
  if (
    sources.every(
      (r, i) =>
        r.english === expected[i].english &&
        r.chinese === desired[i].chinese &&
        r.translation_group === JSON.stringify(desired[i].translation_group) &&
        r.translation_anchor_id === desired[i].translation_anchor_id,
    )
  )
    return {
      saved: ids.length,
      segments_revision: joined.results[0].segments_revision,
    }; // A successful save whose response was lost may be retried.
  const expectedIdSet = new Set(ids);
  if (
    sources.some(
      (r, i) =>
        r.english !== expected[i].english ||
        r.chinese !== expected[i].chinese ||
        r.translation_group !==
          JSON.stringify(expected[i].translation_group || []) ||
        (r.translation_anchor_id !== null &&
          !expectedIdSet.has(r.translation_anchor_id)),
    )
  )
    throw new HttpError(
      409,
      "译文已在其他窗口更新，保留当前译文，请重新载入课堂后整理。",
    );
  const updateStmt = d1
    .prepare(
      `
    WITH expected AS (
      SELECT
        json_extract(value,'$.id') AS id,
        json_extract(value,'$.english') AS english,
        json_extract(value,'$.chinese') AS chinese,
        json_extract(value,'$.translation_group') AS translation_group${
          withSpeakers ? ",\n        json_extract(value,'$.speaker') AS speaker" : ""
        }
      FROM json_each(?)
    ),
    desired AS (
      SELECT
        json_extract(value,'$.id') AS id,
        json_extract(value,'$.chinese') AS chinese,
        json_extract(value,'$.translation_group') AS translation_group,
        json_extract(value,'$.translation_anchor_id') AS translation_anchor_id
      FROM json_each(?)
    ),
    permitted AS MATERIALIZED (
      SELECT 1 FROM classrooms WHERE id=? AND owner=? AND deleted_at IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM expected AS e LEFT JOIN segments AS s
        ON s.id=e.id AND s.classroom_id=? AND s.owner=?
        WHERE s.id IS NULL OR s.english IS NOT e.english OR s.chinese<>e.chinese
        OR s.translation_group<>e.translation_group${
          withSpeakers ? "\n        OR s.speaker IS NOT e.speaker" : ""
        }
        OR (
          s.translation_anchor_id IS NOT NULL
          AND s.translation_anchor_id NOT IN (SELECT id FROM expected)
        )
      )
    )
    UPDATE segments SET
      chinese=d.chinese,
      translation_group=d.translation_group,
      translation_anchor_id=d.translation_anchor_id
    FROM desired AS d
    WHERE segments.id=d.id AND +segments.classroom_id=? AND +segments.owner=?
    AND EXISTS (SELECT 1 FROM permitted)
  `,
    )
    .bind(
      JSON.stringify(
        expected.map((r, i) => ({
          id: r.id,
          english: r.english,
          chinese: r.chinese,
          translation_group: r.translation_group || [],
          ...(withSpeakers
            ? {
                speaker:
                  r.speaker !== undefined
                    ? r.speaker?.trim() || null
                    : (sources[i].speaker ?? null),
              }
            : {}),
        })),
      ),
      JSON.stringify(desired),
      id,
      owner,
      id,
      owner,
      id,
      owner,
    );
  const bumpRevStmt = d1
    .prepare(
      "UPDATE classrooms SET segments_revision=segments_revision+1 WHERE id=? AND owner=? AND deleted_at IS NULL AND changes()=?",
    )
    .bind(id, owner, ids.length);
  const readRevStmt = d1
    .prepare(
      "SELECT segments_revision FROM classrooms WHERE id=? AND owner=? AND deleted_at IS NULL",
    )
    .bind(id, owner);
  const englishById = new Map(sources.map((r) => [r.id, r.english]));
  const englishOverrides: {
    id: string;
    translation_group: string;
    content: string;
  }[] = [];
  const removedEnglishIds: string[] = [];
  for (const g of groups) {
    englishOverrides.push({
      id: g.ids[0],
      translation_group: JSON.stringify(g.ids),
      content: joinEnglishFragments(
        g.ids.map((memberId) => englishById.get(memberId) ?? ""),
      ),
    });
    for (const memberId of g.ids.slice(1)) {
      removedEnglishIds.push(memberId);
    }
  }
  const committedRows = ids.map((source, i) => ({
    id: source,
    english: expected[i].english,
    chinese: desired[i].chinese,
    translation_group: JSON.stringify(desired[i].translation_group),
    translation_anchor_id: desired[i].translation_anchor_id,
    ...(withSpeakers ? { speaker: sources[i].speaker ?? null } : {}),
  }));
  const [result, , revResult] = await batchWithFtsFallback(
    d1,
    [updateStmt, bumpRevStmt, readRevStmt],
    {
      after: buildRefineChineseFtsStmts(
        d1,
        owner,
        id,
        ids,
        {
          overrides: englishOverrides,
          removedIds: removedEnglishIds,
        },
        committedRows,
        withSpeakers,
      ),
    },
  );
  if (result.meta.changes !== ids.length)
    throw new HttpError(
      409,
      "译文已在其他窗口更新，保留当前译文，请重新载入课堂后整理。",
    );
  const revRow = revResult.results[0] as
    | { segments_revision: number }
    | undefined;
  if (!revRow) throw new HttpError(404, "未找到课堂。");
  return { saved: ids.length, segments_revision: revRow.segments_revision };
  });
}
export async function readClassroomTranscriptForSummary(
  owner: string,
  id: string,
): Promise<{ classroom: Classroom; segments: Segment[] }> {
  const d1 = db();
  return withSchemaFallbacks(
    d1,
    ["folders", "speakers", "speakerLabelsRevision", "bookmarked"],
    async ({
      folders: withFolders,
      speakers: withSpeakers,
      speakerLabelsRevision: withSpeakerLabelsRevision,
      bookmarked: withBookmarked,
    }) => {
  const classroomCols = classroomSelectColumns({
    withSpeakers,
    withSpeakerLabelsRevision,
    withFolders,
    alias: withFolders ? "c" : "",
  });
  const classroomStmt = d1
    .prepare(
      withFolders
        ? `SELECT ${classroomCols} FROM classrooms AS c LEFT JOIN folders AS f ON f.id=c.folder_id AND f.owner=c.owner WHERE c.id=? AND c.owner=? AND c.deleted_at IS NULL`
        : `SELECT ${classroomCols} FROM classrooms WHERE id=? AND owner=? AND deleted_at IS NULL`,
    )
    .bind(id, owner);
  const buildSummarySegmentsStmt = (
    cursor: number,
    includeManuallyEdited: boolean,
  ) =>
    d1
      .prepare(
        `SELECT ${segmentSelectColumns(withSpeakers, includeManuallyEdited, withBookmarked)} FROM segments WHERE owner=? AND classroom_id=? AND seq>? ORDER BY seq LIMIT ?`,
      )
      .bind(owner, id, cursor, SAFE_SEGMENT_QUERY_LIMIT + 1);
  const firstBatch = await runWithManuallyEditedFallback(
    (includeManuallyEdited) =>
      d1.batch([
        classroomStmt,
        buildSummarySegmentsStmt(0, includeManuallyEdited),
      ]),
  );
  const rawClassroom = firstBatch[0].results[0] as RawClassroom | undefined;
  if (!rawClassroom) throw new HttpError(404, "未找到课堂。");
  const c = parseClassroomRow(rawClassroom);

  const segments: Segment[] = [];
  let rawRows = firstBatch[1].results as RawSegment[];

  while (true) {
    const hasMore = rawRows.length > SAFE_SEGMENT_QUERY_LIMIT;
    const items = hasMore
      ? rawRows.slice(0, SAFE_SEGMENT_QUERY_LIMIT)
      : rawRows;
    for (const row of items) {
      segments.push(parseSegmentRow(row));
    }
    if (!hasMore || items.length === 0) {
      break;
    }
    const cursor = segments[segments.length - 1].seq!;
    const existsStmt = d1
      .prepare(
        "SELECT 1 AS ok FROM classrooms WHERE id=? AND owner=? AND deleted_at IS NULL",
      )
      .bind(id, owner);
    const nextBatch = await runWithManuallyEditedFallback(
      (includeManuallyEdited) =>
        d1.batch([
          existsStmt,
          buildSummarySegmentsStmt(cursor, includeManuallyEdited),
        ]),
    );
    if (!nextBatch[0].results[0]) {
      throw new HttpError(404, "未找到课堂。");
    }
    rawRows = nextBatch[1].results as RawSegment[];
  }

  return { classroom: c, segments };
    },
  );
}
export type UpdateSegmentInput = {
  english?: string;
  chinese?: string;
  speaker?: string | null;
  bookmarked?: boolean;
  expected_segments_revision?: number;
  expected_english?: string;
  expected_chinese?: string;
};

export type UpdateSegmentResult = {
  segment: Segment;
  cleared_segment_ids: string[];
  segments_revision: number;
};

function buildSegmentGroupQuery(
  d1: ReturnType<typeof db>,
  owner: string,
  id: string,
  targetSegmentId: string,
  withSpeakers: boolean,
  includeManuallyEdited: boolean,
  withBookmarked = false,
) {
  return d1
    .prepare(
      `WITH target AS (
        SELECT id, translation_anchor_id, translation_group
        FROM segments
        WHERE id=? AND classroom_id=? AND owner=?
      ),
      anchor AS (
        SELECT COALESCE(t.translation_anchor_id, t.id) AS anchor_id
        FROM target AS t
      ),
      member_ids(id) AS (
        SELECT id FROM target
        UNION
        SELECT anchor_id FROM anchor WHERE anchor_id IS NOT NULL
        UNION
        SELECT s.id
        FROM segments AS s
        JOIN anchor AS a ON s.translation_anchor_id = a.anchor_id
        WHERE s.classroom_id=? AND s.owner=?
        UNION
        SELECT je.value
        FROM target AS t
        JOIN json_each(
          CASE
            WHEN json_valid(t.translation_group) AND json_type(t.translation_group) = 'array'
            THEN t.translation_group
            ELSE '[]'
          END
        ) AS je
        UNION
        SELECT je.value
        FROM segments AS s
        JOIN anchor AS a ON s.id = a.anchor_id
        JOIN json_each(
          CASE
            WHEN json_valid(s.translation_group) AND json_type(s.translation_group) = 'array'
            THEN s.translation_group
            ELSE '[]'
          END
        ) AS je
        WHERE s.classroom_id=? AND s.owner=?
      )
      SELECT ${segmentSelectColumns(withSpeakers, includeManuallyEdited, withBookmarked)}
      FROM segments
      WHERE owner=? AND classroom_id=? AND id IN (SELECT id FROM member_ids)
      ORDER BY seq`,
    )
    .bind(
      targetSegmentId,
      id,
      owner,
      id,
      owner,
      id,
      owner,
      owner,
      id,
    );
}

export async function readSegmentGroup(
  owner: string,
  id: string,
  segmentId: string,
): Promise<SegmentGroupResponse> {
  const d1 = db();
  return withSchemaFallbacks(
    d1,
    ["speakers", "bookmarked"],
    async ({ speakers: withSpeakers, bookmarked: withBookmarked }) => {
      const classroomStmt = d1
        .prepare(
          "SELECT title, segments_revision FROM classrooms WHERE id=? AND owner=? AND deleted_at IS NULL",
        )
        .bind(id, owner);

      const batch = await runWithManuallyEditedFallback(
        (includeManuallyEdited) =>
          d1.batch([
            classroomStmt,
            buildSegmentGroupQuery(
              d1,
              owner,
              id,
              segmentId,
              withSpeakers,
              includeManuallyEdited,
              withBookmarked,
            ),
          ]),
      );

      const classroomRow = batch[0].results[0] as
        | { title: string; segments_revision: number | null }
        | undefined;
      if (!classroomRow) {
        throw new HttpError(404, "未找到课堂。");
      }

      const segRows = batch[1].results as RawSegment[];
      if (segRows.length > 0) {
        return {
          classroom: {
            id,
            title: classroomRow.title,
            segments_revision: classroomRow.segments_revision ?? 0,
          },
          segments: segRows.map(parseSegmentRow),
        };
      }

      let retiredRow: { anchor_id: string } | null = null;
      try {
        retiredRow = await d1
          .prepare(
            "SELECT anchor_id FROM retired_segments WHERE id=? AND classroom_id=? AND owner=?",
          )
          .bind(segmentId, id, owner)
          .first<{ anchor_id: string }>();
      } catch (error) {
        if (!isMissingRetiredSegmentsTableError(error)) throw error;
      }

      if (!retiredRow) {
        throw new HttpError(404, "未找到该转写片段。");
      }

      const anchorRows = await runWithManuallyEditedFallback(
        async (includeManuallyEdited) =>
          (
            await buildSegmentGroupQuery(
              d1,
              owner,
              id,
              retiredRow.anchor_id,
              withSpeakers,
              includeManuallyEdited,
              withBookmarked,
            ).all<RawSegment>()
          ).results,
      );

      return {
        classroom: {
          id,
          title: classroomRow.title,
          segments_revision: classroomRow.segments_revision ?? 0,
        },
        segments: anchorRows.map(parseSegmentRow),
        retired_segment_ids: [segmentId],
      };
    },
  );
}

export async function updateSegment(
  owner: string,
  id: string,
  segmentId: string,
  input: UpdateSegmentInput,
): Promise<UpdateSegmentResult> {
  const updatingText =
    input.english !== undefined || input.chinese !== undefined;
  const updatingSpeaker = input.speaker !== undefined;
  const updatingBookmark = input.bookmarked !== undefined;
  if (!updatingText && !updatingSpeaker && !updatingBookmark) {
    throw new HttpError(400, "缺少要更新的字段。");
  }
  if (updatingText && (input.english === undefined || input.chinese === undefined)) {
    throw new HttpError(400, "更新转写文本时必须同时提供英文原文和中文译文。");
  }
  const nextSpeaker = updatingSpeaker
    ? normalizeSpeakerInput(input.speaker)
    : undefined;
  const nextBookmarked = updatingBookmark ? Boolean(input.bookmarked) : undefined;

  const c = await classroom(owner, id);
  const d1 = db();
  const withSpeakers = hasSchemaFeature(d1, "speakers");
  const target = await withSchemaFallback(
    d1,
    "bookmarked",
    (withBookmarked) =>
    runWithManuallyEditedFallback((includeManuallyEdited) => {
      const cols = [
        "seq",
        "id",
        "offset_ms",
        "english",
        "chinese",
        "translation_group",
        "translation_anchor_id",
      ];
      if (withSpeakers) cols.push("speaker");
      if (includeManuallyEdited) cols.push("manually_edited");
      if (withBookmarked) cols.push("bookmarked");
      return d1
        .prepare(
          `SELECT ${cols.join(",")}
      FROM segments
      WHERE id=? AND classroom_id=? AND owner=?`,
        )
        .bind(segmentId, id, owner)
        .first<
          RawSegment & {
            translation_anchor_id: string | null;
          }
        >();
    }),
  );
  const withBookmarked = hasSchemaFeature(d1, "bookmarked");
  if (updatingBookmark && !withBookmarked) {
    throw new HttpError(
      503,
      "数据库尚未完成迁移，暂无法收藏片段。请完成数据库升级后重试。",
    );
  }
  if (!target) {
    throw new HttpError(404, "未找到该转写片段。");
  }
  if (
    target.translation_anchor_id !== null &&
    target.translation_anchor_id !== target.id
  ) {
    throw new HttpError(
      409,
      "该片段已合并到其他译文分组，请刷新课堂后编辑合并后的句子。",
    );
  }

  const currentRev = c.segments_revision ?? 0;
  if (
    input.expected_segments_revision !== undefined &&
    currentRev !== input.expected_segments_revision
  ) {
    throw new HttpError(
      409,
      "课堂转写已在其他窗口更新，请刷新后重试保存。",
    );
  }

  const parsedTarget = parseSegmentRow(target);
  const groupIds =
    parsedTarget.translation_group &&
    parsedTarget.translation_group.length > 1 &&
    parsedTarget.translation_group[0] === target.id
      ? parsedTarget.translation_group
      : [];
  const followerIds = groupIds.length > 1 ? groupIds.slice(1) : [];

  // Metadata-only update (speaker and/or bookmarked): update anchor and all followers without altering text or FTS.
  if (!updatingText && (updatingSpeaker || updatingBookmark)) {
    const targetIds = [target.id, ...followerIds];
    const expectedRevParam =
      input.expected_segments_revision !== undefined
        ? input.expected_segments_revision
        : null;
    const currentGroupJson =
      typeof target.translation_group === "string"
        ? target.translation_group
        : JSON.stringify(target.translation_group ?? []);
    const setClauses: string[] = [];
    const setParams: unknown[] = [];
    if (updatingSpeaker) {
      setClauses.push("speaker=?");
      setParams.push(nextSpeaker ?? null);
    }
    if (updatingBookmark) {
      setClauses.push("bookmarked=?");
      setParams.push(nextBookmarked ? 1 : 0);
    }
    const metaStmt = d1
      .prepare(
        `WITH permitted AS MATERIALIZED (
          SELECT 1
          FROM classrooms AS c
          JOIN segments AS a
            ON a.id=? AND a.classroom_id=c.id AND a.owner=c.owner
          WHERE c.id=? AND c.owner=? AND c.deleted_at IS NULL
            AND (? IS NULL OR c.segments_revision=?)
            AND (a.translation_anchor_id IS NULL OR a.translation_anchor_id=a.id)
            AND a.translation_group=?
        )
        UPDATE segments
        SET ${setClauses.join(", ")}
        WHERE id IN (SELECT value FROM json_each(?))
          AND +classroom_id=? AND +owner=?
          AND EXISTS (SELECT 1 FROM permitted)`,
      )
      .bind(
        target.id,
        id,
        owner,
        expectedRevParam,
        expectedRevParam,
        currentGroupJson,
        ...setParams,
        JSON.stringify(targetIds),
        id,
        owner,
      );
    const bumpRevStmt = d1
      .prepare(
        "UPDATE classrooms SET segments_revision=segments_revision+1 WHERE id=? AND owner=? AND deleted_at IS NULL AND changes()>=1",
      )
      .bind(id, owner);
    let updateResult;
    try {
      [updateResult] = await d1.batch([metaStmt, bumpRevStmt]);
    } catch (error) {
      if (isMissingSchemaFeatureError("bookmarked", error)) {
        markSchemaFeatureMissing(d1, "bookmarked");
        throw new HttpError(
          503,
          "数据库尚未完成迁移，暂无法收藏片段。请完成数据库升级后重试。",
        );
      }
      throw error;
    }
    if (updateResult.meta.changes < 1) {
      throw new HttpError(
        409,
        "课堂转写已在其他窗口更新，请刷新后重试保存。",
      );
    }
    const updatedClassroom = await classroom(owner, id);
    const resolvedSpeaker = updatingSpeaker
      ? nextSpeaker
      : parsedTarget.speaker;
    const resolvedBookmarked = updatingBookmark
      ? nextBookmarked
      : parsedTarget.bookmarked;
    return {
      segment: {
        seq: parsedTarget.seq,
        id: parsedTarget.id,
        offset_ms: parsedTarget.offset_ms,
        english: parsedTarget.english,
        chinese: parsedTarget.chinese,
        translation_group: parsedTarget.translation_group,
        ...(resolvedSpeaker ? { speaker: resolvedSpeaker } : {}),
        ...(resolvedBookmarked ? { bookmarked: true } : {}),
        ...(parsedTarget.manually_edited ? { manually_edited: true } : {}),
      },
      cleared_segment_ids: [],
      segments_revision: updatedClassroom.segments_revision ?? currentRev + 1,
    };
  }

  const nextEnglish = input.english!.trim();
  const nextChinese = input.chinese!.trim().length === 0 ? "" : input.chinese!;
  if (nextEnglish.length < 1 || nextEnglish.length > 12000) {
    throw new HttpError(400, "英文原文长度须在 1 到 12000 字符之间。");
  }
  if (nextChinese.length > 16000) {
    throw new HttpError(400, "中文译文长度不能超过 16000 字符。");
  }

  let currentDisplayedEnglish = target.english;
  const expectedMemberEnglish: { id: string; english: string }[] = [
    { id: target.id, english: target.english },
  ];
  if (followerIds.length > 0) {
    const memberRows = (
      await d1
        .prepare(
          `SELECT id,english,translation_anchor_id
          FROM segments
          WHERE id IN (SELECT value FROM json_each(?))
            AND +classroom_id=? AND +owner=?`,
        )
        .bind(JSON.stringify(followerIds), id, owner)
        .all<{
          id: string;
          english: string;
          translation_anchor_id: string | null;
        }>()
    ).results;
    const byId = new Map(memberRows.map((row) => [row.id, row]));
    const allFollowersPresent = followerIds.every((fid) => byId.has(fid));
    if (allFollowersPresent) {
      currentDisplayedEnglish = joinEnglishFragments([
        target.english,
        ...followerIds.map((fid) => byId.get(fid)!.english),
      ]);
      for (const fid of followerIds) {
        expectedMemberEnglish.push({
          id: fid,
          english: byId.get(fid)!.english,
        });
      }
    }
  }

  if (
    input.expected_english !== undefined &&
    currentDisplayedEnglish !== input.expected_english
  ) {
    throw new HttpError(
      409,
      "该段英文已在其他窗口更新，请刷新后重试保存。",
    );
  }
  if (
    input.expected_chinese !== undefined &&
    target.chinese !== input.expected_chinese
  ) {
    throw new HttpError(
      409,
      "该段译文已在其他窗口更新，请刷新后重试保存。",
    );
  }

  const normalizedFollowers =
    expectedMemberEnglish.length > 1 ? followerIds : [];
  const updateSpeakerFlag = updatingSpeaker ? 1 : 0;
  const resolvedSpeaker = updatingSpeaker
    ? (nextSpeaker ?? null)
    : (target.speaker ?? null);
  const updateBookmarkFlag = updatingBookmark ? 1 : 0;
  const resolvedBookmarked = updatingBookmark
    ? Boolean(nextBookmarked)
    : Boolean(parsedTarget.bookmarked);
  const hasGroup =
    (parsedTarget.translation_group?.length ?? 0) > 0 ||
    target.translation_anchor_id !== null;
  const dissolveGroup = nextChinese.trim().length === 0 && hasGroup;

  const desired = dissolveGroup
    ? [
        {
          id: target.id,
          english: nextEnglish,
          chinese: nextChinese,
          update_chinese: 1,
          update_speaker: updateSpeakerFlag,
          speaker: resolvedSpeaker,
          update_bookmarked: updateBookmarkFlag,
          bookmarked: resolvedBookmarked ? 1 : 0,
        },
      ]
    : [
        {
          id: target.id,
          english: nextEnglish,
          chinese: nextChinese,
          update_chinese: 1,
          update_speaker: updateSpeakerFlag,
          speaker: resolvedSpeaker,
          update_bookmarked: updateBookmarkFlag,
          bookmarked: resolvedBookmarked ? 1 : 0,
        },
        ...normalizedFollowers.map((fid) => ({
          id: fid,
          english: "",
          chinese: "",
          update_chinese: 0,
          update_speaker: updateSpeakerFlag,
          speaker: resolvedSpeaker,
          update_bookmarked: updateBookmarkFlag,
          bookmarked: resolvedBookmarked ? 1 : 0,
        })),
      ];

  const expectedRevParam =
    input.expected_segments_revision !== undefined
      ? input.expected_segments_revision
      : null;
  const checkEnglishParam = input.expected_english !== undefined ? 1 : 0;
  const expectedChineseParam =
    input.expected_chinese !== undefined ? input.expected_chinese : null;
  const currentGroupJson =
    typeof target.translation_group === "string"
      ? target.translation_group
      : JSON.stringify(target.translation_group ?? []);

  const buildUpdateStmt = (includeManuallyEdited: boolean) =>
    d1
      .prepare(
        `WITH desired AS (
        SELECT
          json_extract(value,'$.id') AS id,
          json_extract(value,'$.english') AS english,
          json_extract(value,'$.chinese') AS chinese,
          json_extract(value,'$.update_chinese') AS update_chinese,
          json_extract(value,'$.update_speaker') AS update_speaker,
          json_extract(value,'$.speaker') AS speaker,
          json_extract(value,'$.update_bookmarked') AS update_bookmarked,
          json_extract(value,'$.bookmarked') AS bookmarked
        FROM json_each(?)
      ),
      expected_members AS (
        SELECT
          json_extract(value,'$.id') AS id,
          json_extract(value,'$.english') AS english
        FROM json_each(?)
      ),
      permitted AS MATERIALIZED (
        SELECT 1
        FROM classrooms AS c
        JOIN segments AS a
          ON a.id=? AND a.classroom_id=c.id AND a.owner=c.owner
        WHERE c.id=? AND c.owner=? AND c.deleted_at IS NULL
          AND (? IS NULL OR c.segments_revision=?)
          AND (a.translation_anchor_id IS NULL OR a.translation_anchor_id=a.id)
          AND a.translation_group=?
          AND (? IS NULL OR a.chinese=?)
          AND (
            ?=0
            OR NOT EXISTS (
              SELECT 1
              FROM expected_members AS em
              LEFT JOIN segments AS s
                ON s.id=em.id AND s.classroom_id=c.id AND s.owner=c.owner
              WHERE s.id IS NULL OR s.english<>em.english
            )
          )
      )
      UPDATE segments
      SET
        english=d.english,
        chinese=CASE WHEN d.update_chinese=1 THEN d.chinese ELSE segments.chinese END${
          withSpeakers
            ? ",\n        speaker=CASE WHEN d.update_speaker=1 THEN d.speaker ELSE segments.speaker END"
            : ""
        }${
          withBookmarked
            ? ",\n        bookmarked=CASE WHEN d.update_bookmarked=1 THEN d.bookmarked ELSE segments.bookmarked END"
            : ""
        }${
          dissolveGroup
            ? `,
        translation_group='[]',
        translation_anchor_id=NULL`
            : ""
        }${includeManuallyEdited && updatingText ? ",\n        manually_edited=1" : ""}
      FROM desired AS d
      WHERE segments.id=d.id
        AND +segments.classroom_id=?
        AND +segments.owner=?
        AND EXISTS (SELECT 1 FROM permitted)`,
      )
      .bind(
        JSON.stringify(desired),
        JSON.stringify(expectedMemberEnglish),
        target.id,
        id,
        owner,
        expectedRevParam,
        expectedRevParam,
        currentGroupJson,
        expectedChineseParam,
        expectedChineseParam,
        checkEnglishParam,
        id,
        owner,
      );

  const shouldDeleteFollowers = dissolveGroup && normalizedFollowers.length > 0;
  const deleteFollowersStmt = shouldDeleteFollowers
    ? d1
        .prepare(
          `DELETE FROM segments
          WHERE id IN (SELECT value FROM json_each(?))
            AND +classroom_id=?
            AND +owner=?
            AND changes()=1`,
        )
        .bind(JSON.stringify(normalizedFollowers), id, owner)
    : null;
  const retireFollowersStmt = shouldDeleteFollowers
    ? d1
        .prepare(
          `INSERT INTO retired_segments(id,classroom_id,owner,anchor_id)
          SELECT value, ?, ?, ?
          FROM json_each(?)
          WHERE changes()=?
          ON CONFLICT(id) DO UPDATE SET
            classroom_id=excluded.classroom_id,
            owner=excluded.owner,
            anchor_id=excluded.anchor_id,
            retired_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')`,
        )
        .bind(
          id,
          owner,
          target.id,
          JSON.stringify(normalizedFollowers),
          normalizedFollowers.length,
        )
    : null;

  const expectedLastChanges = shouldDeleteFollowers
    ? normalizedFollowers.length
    : desired.length;
  const bumpRevStmt = d1
    .prepare(
      "UPDATE classrooms SET segments_revision=segments_revision+1 WHERE id=? AND owner=? AND deleted_at IS NULL AND changes()=?",
    )
    .bind(id, owner, expectedLastChanges);

  const editFtsAfter = buildSingleSegmentEditFtsStmts(
    d1,
    owner,
    id,
    target.id,
    normalizedFollowers,
    nextEnglish,
    nextChinese,
  );
  let updateResult;
  let deleteResult = null;
  let retireResult = null;
  if (deleteFollowersStmt && retireFollowersStmt) {
    try {
      const batchResults = await runWithManuallyEditedFallback(
        (includeManuallyEdited) =>
          batchWithFtsFallback(
            d1,
            [
              buildUpdateStmt(includeManuallyEdited),
              deleteFollowersStmt,
              retireFollowersStmt,
              bumpRevStmt,
            ],
            { after: editFtsAfter },
          ),
      );
      updateResult = batchResults[0];
      deleteResult = batchResults[1];
      retireResult = batchResults[2];
    } catch (error) {
      if (isMissingRetiredSegmentsTableError(error)) {
        throw new HttpError(
          503,
          "数据库尚未完成迁移，暂无法清空合并译文。请完成数据库升级后重试。",
        );
      }
      throw error;
    }
  } else {
    const batchResults = await runWithManuallyEditedFallback(
      (includeManuallyEdited) =>
        batchWithFtsFallback(
          d1,
          [buildUpdateStmt(includeManuallyEdited), bumpRevStmt],
          { after: editFtsAfter },
        ),
    );
    updateResult = batchResults[0];
  }
  if (
    updateResult.meta.changes !== desired.length ||
    (deleteResult && deleteResult.meta.changes !== normalizedFollowers.length) ||
    (retireResult && retireResult.meta.changes !== normalizedFollowers.length)
  ) {
    throw new HttpError(
      409,
      "课堂转写已在其他窗口更新，请刷新后重试保存。",
    );
  }

  const updatedClassroom = await classroom(owner, id);
  return {
    segment: {
      seq: parsedTarget.seq,
      id: parsedTarget.id,
      offset_ms: parsedTarget.offset_ms,
      english: nextEnglish,
      chinese: nextChinese,
      translation_group: dissolveGroup ? [] : parsedTarget.translation_group,
      ...(resolvedSpeaker ? { speaker: resolvedSpeaker } : {}),
      ...(resolvedBookmarked ? { bookmarked: true } : {}),
      ...(updatingText || parsedTarget.manually_edited
        ? { manually_edited: true }
        : {}),
    },
    cleared_segment_ids: normalizedFollowers,
    segments_revision: updatedClassroom.segments_revision ?? currentRev + 1,
  };
}
export async function saveAnalysis(
  owner: string,
  id: string,
  requestId: string,
  title: string,
  content: string,
) {
  const d1 = db();
  const insertStmt = d1
    .prepare(
      `INSERT INTO analyses(id,classroom_id,owner,title,content,created_at)
      SELECT ?,?,?,?,?,?
      WHERE EXISTS (SELECT 1 FROM classrooms WHERE id=? AND owner=? AND deleted_at IS NULL)
      ON CONFLICT(id) DO NOTHING`,
    )
    .bind(
      requestId,
      id,
      owner,
      title,
      content,
      new Date().toISOString(),
      id,
      owner,
    );
  const classroomExistsStmt = d1
    .prepare(
      "SELECT 1 FROM classrooms WHERE id=? AND owner=? AND deleted_at IS NULL",
    )
    .bind(id, owner);
  const selectAnalysisStmt = d1
    .prepare(
      "SELECT id,classroom_id,title,content,created_at FROM analyses WHERE id=? AND owner=? AND classroom_id=?",
    )
    .bind(requestId, owner, id);
  const { extraAfter } = await batchWithFtsFallbackAndExtra(
    d1,
    [insertStmt],
    buildSaveAnalysisFtsStmts(d1, owner, id, requestId, title, content),
    [classroomExistsStmt, selectAnalysisStmt],
  );
  if (!extraAfter[0]?.results?.length)
    throw new HttpError(404, "未找到课堂。");
  const result = (extraAfter[1]?.results?.[0] as Analysis | undefined) ?? null;
  if (!result)
    throw new HttpError(409, "操作标识冲突，请使用新的 request_id。");
  if (result.content !== content || result.title !== title)
    throw new HttpError(409, "该 request_id 已用于其他内容。");
  return result;
}

const DEFAULT_CHAT_HISTORY_LIMIT = 200;

export async function listChatMessages(
  owner: string,
  classroomId: string,
  limit = DEFAULT_CHAT_HISTORY_LIMIT,
): Promise<ChatMessage[]> {
  await classroom(owner, classroomId);
  const d1 = db();
  const boundedLimit = Math.max(1, Math.min(limit, 500));
  return withChatMessagesFallback(
    async () => {
      const result = await d1
        .prepare(
          `SELECT seq, id, classroom_id, role, content, model, created_at
           FROM (
             SELECT seq, id, classroom_id, role, content, model, created_at
             FROM chat_messages
             WHERE owner=? AND classroom_id=?
             ORDER BY seq DESC
             LIMIT ?
           )
           ORDER BY seq ASC`,
        )
        .bind(owner, classroomId, boundedLimit)
        .all<ChatMessage>();
      return result.results ?? [];
    },
    () => [],
  );
}

export async function readClassroomContextForChat(
  owner: string,
  classroomId: string,
  historyLimit = DEFAULT_CHAT_HISTORY_LIMIT,
): Promise<{
  classroom: Classroom;
  segments: Segment[];
  latestAnalysis: Analysis | null;
  history: ChatMessage[];
}> {
  const { classroom: c, segments } = await readClassroomTranscriptForSummary(
    owner,
    classroomId,
  );
  const d1 = db();
  const boundedLimit = Math.max(1, Math.min(historyLimit, 500));
  const [analysisResult, historyResult] = await withChatMessagesFallback(
    () =>
      d1.batch([
        d1
          .prepare(
            `SELECT id, classroom_id, title, content, created_at
             FROM analyses
             WHERE owner=? AND classroom_id=?
             ORDER BY created_at DESC, rowid DESC
             LIMIT 1`,
          )
          .bind(owner, classroomId),
        d1
          .prepare(
            `SELECT seq, id, classroom_id, role, content, model, created_at
             FROM (
               SELECT seq, id, classroom_id, role, content, model, created_at
               FROM chat_messages
               WHERE owner=? AND classroom_id=?
               ORDER BY seq DESC
               LIMIT ?
             )
             ORDER BY seq ASC`,
          )
          .bind(owner, classroomId, boundedLimit),
      ]),
    () => {
      throw new HttpError(503, CHAT_MESSAGES_TABLE_UNAVAILABLE_MESSAGE);
    },
  );
  const latestAnalysis =
    (analysisResult.results[0] as Analysis | undefined) ?? null;
  const history = (historyResult.results as ChatMessage[] | undefined) ?? [];
  return {
    classroom: c,
    segments,
    latestAnalysis,
    history,
  };
}

export interface SaveChatTurnInput {
  userMessageId: string;
  userContent: string;
  userCreatedAt: string;
  assistantMessageId: string;
  assistantContent: string;
  assistantCreatedAt: string;
  model: string;
}

export async function saveChatTurn(
  owner: string,
  classroomId: string,
  turn: SaveChatTurnInput,
): Promise<{ userMessage: ChatMessage; assistantMessage: ChatMessage }> {
  await classroom(owner, classroomId);
  const d1 = db();
  return withChatMessagesFallback(
    async () => {
      await d1.batch([
        d1
          .prepare(
            `INSERT INTO chat_messages (id, classroom_id, owner, role, content, model, created_at)
             VALUES (?, ?, ?, 'user', ?, NULL, ?)
             ON CONFLICT(id) DO NOTHING`,
          )
          .bind(
            turn.userMessageId,
            classroomId,
            owner,
            turn.userContent,
            turn.userCreatedAt,
          ),
        d1
          .prepare(
            `INSERT INTO chat_messages (id, classroom_id, owner, role, content, model, created_at)
             VALUES (?, ?, ?, 'assistant', ?, ?, ?)
             ON CONFLICT(id) DO NOTHING`,
          )
          .bind(
            turn.assistantMessageId,
            classroomId,
            owner,
            turn.assistantContent,
            turn.model,
            turn.assistantCreatedAt,
          ),
      ]);
      const saved = await d1
        .prepare(
          `SELECT seq, id, classroom_id, role, content, model, created_at
           FROM chat_messages
           WHERE owner=? AND classroom_id=? AND id IN (?, ?)
           ORDER BY seq ASC`,
        )
        .bind(owner, classroomId, turn.userMessageId, turn.assistantMessageId)
        .all<ChatMessage>();
      const rows = saved.results ?? [];
      const userMessage = rows.find((m) => m.id === turn.userMessageId);
      const assistantMessage = rows.find(
        (m) => m.id === turn.assistantMessageId,
      );
      if (!userMessage || !assistantMessage) {
        throw new HttpError(409, "操作标识冲突，请使用新的 requestId。");
      }
      if (
        userMessage.role !== "user" ||
        assistantMessage.role !== "assistant" ||
        userMessage.content !== turn.userContent
      ) {
        throw new HttpError(
          409,
          "该 requestId 已用于其他问答内容，请使用新的 requestId。",
        );
      }
      return { userMessage, assistantMessage };
    },
    () => {
      throw new HttpError(503, CHAT_MESSAGES_TABLE_UNAVAILABLE_MESSAGE);
    },
  );
}

export async function clearChatMessages(
  owner: string,
  classroomId: string,
): Promise<{ deleted: number }> {
  await classroom(owner, classroomId);
  const d1 = db();
  return withChatMessagesFallback(
    async () => {
      const res = await d1
        .prepare("DELETE FROM chat_messages WHERE owner=? AND classroom_id=?")
        .bind(owner, classroomId)
        .run();
      return { deleted: Number(res.meta?.changes ?? 0) };
    },
    () => {
      throw new HttpError(503, CHAT_MESSAGES_TABLE_UNAVAILABLE_MESSAGE);
    },
  );
}
