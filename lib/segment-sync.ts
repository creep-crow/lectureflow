import type { Segment } from "./classroom-types";

export const MAX_SEGMENT_ENGLISH_LENGTH = 12000;
export const MAX_SEGMENT_OFFSET_MS = 86400000;

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function findSplitPoint(text: string, maxLength: number): number {
  let limit = Math.min(text.length, maxLength);
  if (limit < text.length && isHighSurrogate(text.charCodeAt(limit - 1))) {
    limit -= 1;
  }
  const minWindow = Math.max(1, Math.floor(limit * 0.8));

  const paragraphBreak = text.lastIndexOf("\n\n", limit);
  if (paragraphBreak >= minWindow) return paragraphBreak + 2;

  for (let i = limit - 1; i >= minWindow; i--) {
    const ch = text[i];
    const next = text[i + 1];
    if (
      (ch === "." || ch === "?" || ch === "!" || ch === "。" || ch === "？" || ch === "！") &&
      (!next || /\s/.test(next))
    ) {
      return i + 1;
    }
  }

  const newlineBreak = text.lastIndexOf("\n", limit);
  if (newlineBreak >= minWindow) return newlineBreak + 1;

  const spaceBreak = text.lastIndexOf(" ", limit);
  if (spaceBreak >= minWindow) return spaceBreak + 1;

  return limit;
}

export function splitUtteranceText(
  text: string,
  maxLength = MAX_SEGMENT_ENGLISH_LENGTH,
): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (trimmed.length <= maxLength) return [trimmed];

  const chunks: string[] = [];
  let remaining = trimmed;
  while (remaining.length > maxLength) {
    const cut = findSplitPoint(remaining, maxLength);
    const head = remaining.slice(0, cut).trim();
    if (head) {
      chunks.push(head);
      remaining = remaining.slice(cut).trimStart();
    } else {
      // Fallback if a slice contained only whitespace before cut.
      const hardCut = Math.min(remaining.length, maxLength);
      const fallback = remaining.slice(0, hardCut).trim();
      if (fallback) chunks.push(fallback);
      remaining = remaining.slice(hardCut).trimStart();
    }
  }
  if (remaining) {
    chunks.push(remaining);
  }
  return chunks;
}

export function splitFinalizedUtterance(
  text: string,
  offsetMs: number,
  createId: () => string = () => crypto.randomUUID(),
  maxLength = MAX_SEGMENT_ENGLISH_LENGTH,
  speaker?: string | null,
): Segment[] {
  const chunks = splitUtteranceText(text, maxLength);
  const baseOffset = Math.min(
    MAX_SEGMENT_OFFSET_MS,
    Math.max(0, Math.round(offsetMs)),
  );
  return chunks.map((chunk, index) => ({
    id: createId(),
    offset_ms: Math.min(MAX_SEGMENT_OFFSET_MS, baseOffset + index),
    english: chunk,
    chinese: "",
    ...(speaker ? { speaker } : {}),
  }));
}
