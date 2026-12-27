import type {
  Analysis,
  SearchMatchSource,
  SearchScope,
  Segment,
} from "@/lib/classroom-types";
import { collectSummaryMarkdownTextRuns } from "@/lib/summary-markdown";

/**
 * Finds the segment whose `offset_ms` is closest to `targetMs`.
 * Returns null if `segments` is empty.
 */
export function findNearestSegmentByTimestamp(
  segments: readonly Segment[],
  targetMs: number,
): Segment | null {
  if (!segments.length || !Number.isFinite(targetMs)) return null;
  let best = segments[0];
  let bestDiff = Math.abs(best.offset_ms - targetMs);
  for (let i = 1; i < segments.length; i++) {
    const seg = segments[i];
    const diff = Math.abs(seg.offset_ms - targetMs);
    if (diff < bestDiff) {
      best = seg;
      bestDiff = diff;
    }
  }
  return best;
}

/**
 * Resolves a timestamp against raw (unmerged) transcript segments first, then
 * maps the matched fragment to the visible display row that contains it
 * (e.g. the anchor row of a merged `translation_group`).
 */
export function findNearestDisplaySegmentByTimestamp(
  rawSegments: readonly Segment[],
  visibleSegments: readonly Segment[],
  targetMs: number,
): Segment | null {
  if (!visibleSegments.length || !Number.isFinite(targetMs)) return null;
  const rawMatch = findNearestSegmentByTimestamp(rawSegments, targetMs);
  if (!rawMatch) {
    return findNearestSegmentByTimestamp(visibleSegments, targetMs);
  }
  const direct = visibleSegments.find((seg) => seg.id === rawMatch.id);
  if (direct) return direct;
  const groupedAnchor = visibleSegments.find(
    (seg) =>
      seg.translation_group?.[0] === seg.id &&
      seg.translation_group.includes(rawMatch.id),
  );
  if (groupedAnchor) return groupedAnchor;
  return findNearestSegmentByTimestamp(visibleSegments, targetMs);
}

/**
 * Returns the indices of segments matching `query` (case-insensitive)
 * in either English text or Chinese translation.
 */
export function findMatchingSegmentIndices(
  segments: readonly Segment[],
  query: string,
): number[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  const matches: number[] = [];
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (
      seg.english.toLowerCase().includes(needle) ||
      seg.chinese.toLowerCase().includes(needle)
    ) {
      matches.push(i);
    }
  }
  return matches;
}

export type TextHighlightPart = {
  text: string;
  match: boolean;
};

/**
 * Splits `text` into matched and unmatched segments for safe React `<mark>` rendering.
 */
export function splitTextByQuery(
  text: string,
  query: string,
): TextHighlightPart[] {
  const needle = query.trim();
  if (!needle || !text) {
    return text ? [{ text, match: false }] : [];
  }
  const lowerText = text.toLowerCase();
  const lowerNeedle = needle.toLowerCase();
  const parts: TextHighlightPart[] = [];
  let cursor = 0;

  while (cursor < text.length) {
    const found = lowerText.indexOf(lowerNeedle, cursor);
    if (found === -1) {
      parts.push({ text: text.slice(cursor), match: false });
      break;
    }
    if (found > cursor) {
      parts.push({ text: text.slice(cursor, found), match: false });
    }
    parts.push({
      text: text.slice(found, found + needle.length),
      match: true,
    });
    cursor = found + needle.length;
  }

  return parts;
}

export type TextRange = {
  start: number;
  end: number;
};

/**
 * Returns non-overlapping case-insensitive match ranges for `query` in `text`,
 * matching `splitTextByQuery` semantics.
 */
export function findTextMatchRanges(text: string, query: string): TextRange[] {
  const needle = query.trim();
  if (!needle || !text) return [];
  const lowerText = text.toLowerCase();
  const lowerNeedle = needle.toLowerCase();
  const ranges: TextRange[] = [];
  let cursor = 0;

  while (cursor < text.length) {
    const found = lowerText.indexOf(lowerNeedle, cursor);
    if (found === -1) break;
    ranges.push({ start: found, end: found + needle.length });
    cursor = found + needle.length;
  }

  return ranges;
}

const VALID_MATCH_SOURCES: ReadonlySet<string> = new Set<SearchMatchSource>([
  "title",
  "english",
  "chinese",
  "notes",
  "summary",
]);

const VALID_SEARCH_SCOPES: ReadonlySet<string> = new Set<SearchScope>([
  "all",
  "transcript",
  "notes",
  "summary",
]);

export type RecordListView = "active" | "trash";

export type RecordListUrlState = {
  view: RecordListView;
  scope: SearchScope;
  search: string;
  offset: number;
  folderId?: string;
  tag?: string;
};

const FOLDER_ID_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function normalizeUrlFolderId(raw: string | null | undefined): string {
  if (!raw) return "";
  const trimmed = raw.trim();
  if (trimmed === "unfiled") return "unfiled";
  if (FOLDER_ID_UUID_RE.test(trimmed)) return trimmed;
  return "";
}

function normalizeUrlTag(raw: string | null | undefined): string {
  if (!raw) return "";
  return raw
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^#+/, "")
    .trim()
    .slice(0, 32);
}

/**
 * Strictly validates a `returnTo` query parameter as a same-origin path
 * targeting `/records` (with optional query string) to prevent open redirects.
 */
export function validateRecordReturnTo(
  raw: string | null | undefined,
): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (
    !trimmed.startsWith("/records") ||
    trimmed.startsWith("//") ||
    trimmed.includes("\\") ||
    /[\u0000-\u001f\u007f]/.test(trimmed)
  ) {
    return null;
  }
  try {
    const parsed = new URL(trimmed, "http://localhost");
    if (parsed.origin !== "http://localhost" || parsed.pathname !== "/records") {
      return null;
    }
    return `${parsed.pathname}${parsed.search}`;
  } catch {
    return null;
  }
}

export function parseRecordListSearchParams(
  search: string,
): RecordListUrlState {
  const params = new URLSearchParams(search);
  const view: RecordListView =
    params.get("view") === "trash" ? "trash" : "active";
  const rawScope = params.get("scope") ?? "";
  const scope: SearchScope = VALID_SEARCH_SCOPES.has(rawScope)
    ? (rawScope as SearchScope)
    : "all";
  const query = (params.get("q") ?? "").trim().slice(0, 160);
  const rawOffset = params.get("offset");
  let offset = 0;
  if (rawOffset !== null && rawOffset.trim() !== "") {
    const parsed = Number(rawOffset);
    if (Number.isFinite(parsed) && parsed >= 0) {
      offset = Math.floor(parsed);
    }
  }
  const folderId = normalizeUrlFolderId(params.get("folderId"));
  const tag = normalizeUrlTag(params.get("tag"));
  return {
    view,
    scope,
    search: query,
    offset,
    ...(folderId ? { folderId } : {}),
    ...(tag ? { tag } : {}),
  };
}

export function buildRecordListUrl(state: RecordListUrlState): string {
  const params = new URLSearchParams();
  if (state.view === "trash") params.set("view", "trash");
  if (state.scope !== "all") params.set("scope", state.scope);
  const folderId = normalizeUrlFolderId(state.folderId);
  if (folderId) params.set("folderId", folderId);
  const tag = normalizeUrlTag(state.tag);
  if (tag) params.set("tag", tag);
  const trimmed = state.search.trim().slice(0, 160);
  if (trimmed) params.set("q", trimmed);
  if (state.offset > 0 && Number.isFinite(state.offset)) {
    params.set("offset", String(Math.floor(state.offset)));
  }
  const qs = params.toString();
  return qs ? `/records?${qs}` : "/records";
}

export type RecordDetailHrefOptions = {
  search?: string;
  offsetMs?: number | null;
  source?: SearchMatchSource | null;
  returnTo?: string | null;
};

export function buildRecordDetailHref(
  classroomId: string,
  options: RecordDetailHrefOptions = {},
): string {
  const params = new URLSearchParams();
  const trimmedSearch = (options.search ?? "").trim().slice(0, 160);
  if (trimmedSearch) params.set("q", trimmedSearch);
  if (
    options.offsetMs !== undefined &&
    options.offsetMs !== null &&
    Number.isFinite(options.offsetMs) &&
    options.offsetMs >= 0
  ) {
    params.set("t", String(Math.floor(options.offsetMs)));
  }
  if (options.source && VALID_MATCH_SOURCES.has(options.source)) {
    params.set("source", options.source);
  }
  const safeReturnTo = validateRecordReturnTo(options.returnTo);
  if (safeReturnTo && safeReturnTo !== "/records") {
    params.set("returnTo", safeReturnTo);
  }
  const qs = params.toString();
  return qs ? `/records/${classroomId}?${qs}` : `/records/${classroomId}`;
}

export type RecordDetailSearchParams = {
  query: string;
  timestampMs: number | null;
  source: SearchMatchSource | null;
  returnTo: string | null;
};

/**
 * Parses `q` (capped at 160 chars), `t` (non-negative finite ms), `source`,
 * and validated `returnTo` from a `/records/[id]` query string.
 */
export function parseRecordDetailSearchParams(
  search: string,
): RecordDetailSearchParams {
  const params = new URLSearchParams(search);
  const rawQuery = (params.get("q") ?? "").trim().slice(0, 160);
  const rawTime = params.get("t");
  let timestampMs: number | null = null;
  if (rawTime !== null && rawTime.trim() !== "") {
    const parsed = Number(rawTime);
    if (Number.isFinite(parsed) && parsed >= 0) {
      timestampMs = Math.floor(parsed);
    }
  }
  const rawSource = params.get("source") ?? "";
  const source: SearchMatchSource | null = VALID_MATCH_SOURCES.has(rawSource)
    ? (rawSource as SearchMatchSource)
    : null;
  const returnTo = validateRecordReturnTo(params.get("returnTo"));
  return { query: rawQuery, timestampMs, source, returnTo };
}

export type DetailSearchPanel = "transcript" | "summary" | "notes";

export type TranscriptDetailSearchMatch = {
  panel: "transcript";
  segmentIndex: number;
  segmentId: string;
};

export type SummaryDetailSearchMatch = {
  panel: "summary";
  analysisId: string;
  /** Match index within the analysis (title matches first, then content matches). */
  matchIndex: number;
};

export type NotesDetailSearchMatch = {
  panel: "notes";
  start: number;
  end: number;
  matchIndex: number;
};

export type DetailSearchMatch =
  | TranscriptDetailSearchMatch
  | SummaryDetailSearchMatch
  | NotesDetailSearchMatch;

export type DetailSearchResult = {
  matches: DetailSearchMatch[];
  counts: Record<DetailSearchPanel, number>;
  firstIndexByPanel: Record<DetailSearchPanel, number>;
};

export function countSummaryMarkdownMatches(
  content: string,
  query: string,
): number {
  const needle = query.trim();
  if (!needle || !content) return 0;
  let total = 0;
  for (const run of collectSummaryMarkdownTextRuns(content)) {
    total += findTextMatchRanges(run, needle).length;
  }
  return total;
}

export function buildTranscriptDetailMatches(
  segments: readonly Segment[],
  query: string,
): TranscriptDetailSearchMatch[] {
  const needle = query.trim();
  if (!needle) return [];
  const segmentIndices = findMatchingSegmentIndices(segments, needle);
  const matches: TranscriptDetailSearchMatch[] = [];
  for (const segIdx of segmentIndices) {
    const seg = segments[segIdx];
    if (seg) {
      matches.push({
        panel: "transcript",
        segmentIndex: segIdx,
        segmentId: seg.id,
      });
    }
  }
  return matches;
}

export function buildSummaryDetailMatches(
  analyses: readonly Pick<Analysis, "id" | "title" | "content">[],
  query: string,
): SummaryDetailSearchMatch[] {
  const needle = query.trim();
  if (!needle) return [];
  const matches: SummaryDetailSearchMatch[] = [];
  for (const analysis of analyses) {
    const titleMatches = findTextMatchRanges(analysis.title, needle).length;
    const contentMatches = countSummaryMarkdownMatches(
      analysis.content,
      needle,
    );
    const totalForAnalysis = titleMatches + contentMatches;
    for (let i = 0; i < totalForAnalysis; i++) {
      matches.push({
        panel: "summary",
        analysisId: analysis.id,
        matchIndex: i,
      });
    }
  }
  return matches;
}

export function buildNotesDetailMatches(
  notes: string,
  query: string,
): NotesDetailSearchMatch[] {
  const needle = query.trim();
  if (!needle) return [];
  const noteRanges = findTextMatchRanges(notes, needle);
  const matches: NotesDetailSearchMatch[] = [];
  for (let i = 0; i < noteRanges.length; i++) {
    matches.push({
      panel: "notes",
      start: noteRanges[i].start,
      end: noteRanges[i].end,
      matchIndex: i,
    });
  }
  return matches;
}

export function combineDetailSearchMatches(params: {
  transcript: readonly TranscriptDetailSearchMatch[];
  summary: readonly SummaryDetailSearchMatch[];
  notes: readonly NotesDetailSearchMatch[];
}): DetailSearchResult {
  const transcriptCount = params.transcript.length;
  const summaryCount = params.summary.length;
  const notesCount = params.notes.length;

  const counts: Record<DetailSearchPanel, number> = {
    transcript: transcriptCount,
    summary: summaryCount,
    notes: notesCount,
  };
  const firstIndexByPanel: Record<DetailSearchPanel, number> = {
    transcript: transcriptCount > 0 ? 0 : -1,
    summary: summaryCount > 0 ? transcriptCount : -1,
    notes: notesCount > 0 ? transcriptCount + summaryCount : -1,
  };

  if (transcriptCount === 0 && summaryCount === 0 && notesCount === 0) {
    return { matches: [], counts, firstIndexByPanel };
  }

  return {
    matches: [...params.transcript, ...params.summary, ...params.notes],
    counts,
    firstIndexByPanel,
  };
}

export function buildDetailSearchMatches(params: {
  segments: readonly Segment[];
  analyses: readonly Pick<Analysis, "id" | "title" | "content">[];
  notes: string;
  query: string;
}): DetailSearchResult {
  const needle = params.query.trim();
  if (!needle) {
    return combineDetailSearchMatches({
      transcript: [],
      summary: [],
      notes: [],
    });
  }

  return combineDetailSearchMatches({
    transcript: buildTranscriptDetailMatches(params.segments, needle),
    summary: buildSummaryDetailMatches(params.analyses, needle),
    notes: buildNotesDetailMatches(params.notes, needle),
  });
}

export function sourceToDetailPanel(
  source: SearchMatchSource | null | undefined,
): DetailSearchPanel | null {
  if (source === "summary") return "summary";
  if (source === "notes") return "notes";
  if (source === "english" || source === "chinese") return "transcript";
  return null;
}

export function resolveInitialDetailMatchIndex(
  result: DetailSearchResult,
  options: {
    source?: SearchMatchSource | null;
    timestampSegmentId?: string | null;
  } = {},
): number {
  if (!result.matches.length) return -1;
  if (options.timestampSegmentId) {
    const tsIdx = result.matches.findIndex(
      (m) =>
        m.panel === "transcript" && m.segmentId === options.timestampSegmentId,
    );
    if (tsIdx >= 0) return tsIdx;
  }
  const preferredPanel = sourceToDetailPanel(options.source);
  if (preferredPanel && result.firstIndexByPanel[preferredPanel] >= 0) {
    return result.firstIndexByPanel[preferredPanel];
  }
  return 0;
}
