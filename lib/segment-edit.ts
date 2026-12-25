import { api, type RecoveryError } from "./classroom-client";
import { translationKeys } from "./connection-preferences";
import {
  translationStageOptions,
  type TranslationProtocol,
} from "./translation-config";
import type { Segment } from "./classroom-types";

export type EditableSegmentField = "english" | "chinese";

export type SegmentEditTarget = {
  segmentId: string;
  field: EditableSegmentField;
};

export type SegmentEditPatchPayload = {
  english: string;
  chinese: string;
  expected_segments_revision?: number;
  expected_english?: string;
  expected_chinese?: string;
};

export type SegmentEditPatchResult = {
  segment: Segment;
  cleared_segment_ids: string[];
  segments_revision: number;
};

export type ActiveSegmentEdit = {
  segmentId: string;
  field: EditableSegmentField;
  draft: string;
  initialCaretOffset: number | null;
  originalEnglish: string;
  originalChinese: string;
  saving: boolean;
  error: RecoveryError | null;
  pendingCommit: {
    english: string;
    chinese: string;
  } | null;
};

export type SegmentRetranslatePrompt = {
  segmentId: string;
  english: string;
  running: boolean;
  error: RecoveryError | null;
};

export type RetranslateSettings = {
  deepseekKey: string;
  translationKeys: string[];
  translationModel: string;
  translationUrl: string;
  translationProtocol: TranslationProtocol;
  translationThinking: boolean;
  translationThinkingControl: boolean;
};

export const SEGMENT_ENGLISH_MAX_LENGTH = 12000;
export const SEGMENT_CHINESE_MAX_LENGTH = 16000;

/**
 * Applies a segment edit optimistically to the raw segment array, writing the
 * edited text onto the anchor row and clearing follower English fragments so
 * `displaySegments` reproduces the edited sentence without duplication.
 */
export function applyLocalSegmentEdit(
  rawSegments: readonly Segment[],
  anchorId: string,
  english: string,
  chinese: string,
  clearedIds?: readonly string[],
): Segment[] {
  const anchor = rawSegments.find((row) => row.id === anchorId);
  const followerSet = new Set<string>(
    clearedIds && clearedIds.length > 0
      ? clearedIds
      : anchor?.translation_group &&
          anchor.translation_group.length > 1 &&
          anchor.translation_group[0] === anchorId
        ? anchor.translation_group.slice(1)
        : [],
  );
  followerSet.delete(anchorId);

  let changed = false;
  const next = rawSegments.map((row) => {
    if (row.id === anchorId) {
      const hasChinese = chinese.trim().length > 0;
      const nextRow: Segment = {
        ...row,
        english,
        chinese,
        ...(hasChinese
          ? { translationError: false, refinementError: false }
          : {}),
      };
      changed = true;
      return nextRow;
    }
    if (followerSet.has(row.id) && row.english !== "") {
      changed = true;
      return {
        ...row,
        english: "",
      };
    }
    return row;
  });
  return changed ? next : rawSegments.slice();
}

/**
 * Resolves the next or previous editable field/row target for Tab, Shift+Tab,
 * or Enter keyboard navigation across visible transcript segments.
 */
export function resolveNextEditableTarget(
  segments: readonly Segment[],
  currentSegmentId: string,
  currentField: EditableSegmentField,
  direction: 1 | -1,
  showTranslation: boolean,
  canEditSegment?: (segment: Segment) => boolean,
): SegmentEditTarget | null {
  const index = segments.findIndex((seg) => seg.id === currentSegmentId);
  if (index < 0) return null;

  if (direction === 1) {
    if (currentField === "english" && showTranslation) {
      return { segmentId: currentSegmentId, field: "chinese" };
    }
    for (let i = index + 1; i < segments.length; i++) {
      const candidate = segments[i];
      if (!canEditSegment || canEditSegment(candidate)) {
        return { segmentId: candidate.id, field: "english" };
      }
    }
    return null;
  }

  if (currentField === "chinese") {
    return { segmentId: currentSegmentId, field: "english" };
  }
  for (let i = index - 1; i >= 0; i--) {
    const candidate = segments[i];
    if (!canEditSegment || canEditSegment(candidate)) {
      return {
        segmentId: candidate.id,
        field: showTranslation ? "chinese" : "english",
      };
    }
  }
  return null;
}

/**
 * Returns true if the user currently has a non-empty text selection, so
 * dragging to highlight transcript text does not accidentally enter edit mode.
 */
export function hasActiveTextSelection(): boolean {
  if (typeof window === "undefined" || typeof window.getSelection !== "function") {
    return false;
  }
  const selection = window.getSelection();
  return Boolean(selection && selection.toString().length > 0);
}

/**
 * Computes a character offset inside `container` near the pointer coordinates
 * `(clientX, clientY)` so the inline textarea places the caret near the click.
 */
export function computeCaretOffsetFromClick(
  container: HTMLElement | null,
  clientX: number,
  clientY: number,
  fallbackLength: number,
): number {
  const clamp = (value: number) =>
    Math.max(0, Math.min(fallbackLength, Math.round(value)));
  if (!container || typeof document === "undefined") {
    return clamp(fallbackLength);
  }

  let targetNode: Node | null = null;
  let targetOffset = 0;

  const doc = document as Document & {
    caretPositionFromPoint?: (
      x: number,
      y: number,
    ) => { offsetNode: Node; offset: number } | null;
    caretRangeFromPoint?: (x: number, y: number) => Range | null;
  };

  if (typeof doc.caretPositionFromPoint === "function") {
    const pos = doc.caretPositionFromPoint(clientX, clientY);
    if (pos && container.contains(pos.offsetNode)) {
      targetNode = pos.offsetNode;
      targetOffset = pos.offset;
    }
  } else if (typeof doc.caretRangeFromPoint === "function") {
    const range = doc.caretRangeFromPoint(clientX, clientY);
    if (range && container.contains(range.startContainer)) {
      targetNode = range.startContainer;
      targetOffset = range.startOffset;
    }
  }

  if (!targetNode) {
    return clamp(fallbackLength);
  }

  if (targetNode === container) {
    let total = 0;
    const limit = Math.min(targetOffset, container.childNodes.length);
    for (let i = 0; i < limit; i++) {
      total += container.childNodes[i].textContent?.length ?? 0;
    }
    return clamp(total);
  }

  let offset = 0;
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  let node = walker.nextNode();
  while (node) {
    if (node === targetNode) {
      return clamp(offset + targetOffset);
    }
    offset += node.textContent?.length ?? 0;
    node = walker.nextNode();
  }
  return clamp(fallbackLength);
}

export function patchSegment(
  classroomId: string,
  segmentId: string,
  payload: SegmentEditPatchPayload,
): Promise<SegmentEditPatchResult> {
  return api<SegmentEditPatchResult>(
    `/api/classrooms/${encodeURIComponent(classroomId)}/segments/${encodeURIComponent(segmentId)}`,
    {
      method: "PATCH",
      body: JSON.stringify(payload),
    },
  );
}

export function buildRetranslateContext(
  segments: readonly Segment[],
  segmentId: string,
): { context: string; lookback: string[] } {
  const index = segments.findIndex((seg) => seg.id === segmentId);
  if (index <= 0) {
    return { context: "", lookback: [] };
  }
  const start = Math.max(0, index - 3);
  const previous = segments.slice(start, index);
  const lookback = previous
    .map((seg) => seg.english.trim())
    .filter((text) => text.length > 0);
  const contextLines: string[] = [];
  let totalLength = 0;
  for (const seg of previous) {
    const line = seg.chinese.trim()
      ? `${seg.english.trim()} => ${seg.chinese.trim()}`
      : seg.english.trim();
    if (!line) continue;
    if (totalLength + line.length > 4000) break;
    contextLines.push(line);
    totalLength += line.length + 1;
  }
  return {
    context: contextLines.join("\n"),
    lookback,
  };
}

export async function requestSegmentRetranslation({
  classroomId,
  text,
  segments,
  segmentId,
  settings,
}: {
  classroomId: string;
  text: string;
  segments: readonly Segment[];
  segmentId: string;
  settings: RetranslateSettings;
}): Promise<string> {
  const { context, lookback } = buildRetranslateContext(segments, segmentId);
  const { thinking, thinkingControl } = translationStageOptions(
    "draft",
    settings.translationThinking,
    settings.translationThinkingControl,
  );
  const keys = translationKeys(settings);
  const key = keys[0] ?? "";
  const result = await api<{ translation: string }>("/api/translate", {
    method: "POST",
    timeoutMs: thinking ? 180000 : 55000,
    headers: key ? { "x-translation-key": key } : {},
    body: JSON.stringify({
      text,
      context,
      ...(lookback.length ? { lookback } : {}),
      classroomId,
      model: settings.translationModel,
      baseUrl: settings.translationUrl,
      protocol: settings.translationProtocol,
      stream: false,
      thinking,
      thinkingControl,
    }),
  });
  return result.translation;
}
