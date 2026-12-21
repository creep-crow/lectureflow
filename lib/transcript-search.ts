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
