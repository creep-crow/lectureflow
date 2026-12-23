import type { Segment } from "@/lib/classroom-types";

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

export type RecordDetailSearchParams = {
  query: string;
  timestampMs: number | null;
};

/**
 * Parses `q` (capped at 160 chars) and `t` (non-negative finite ms) from a
 * `/records/[id]` query string for deep-link search & timestamp handoff.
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
  return { query: rawQuery, timestampMs };
}
