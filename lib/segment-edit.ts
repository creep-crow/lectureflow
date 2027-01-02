import { api, type RecoveryError } from "./classroom-client";
import { translationKeys } from "./connection-preferences";
import {
  translationStageOptions,
  type TranslationProtocol,
} from "./translation-config";
import type { Classroom, Segment, SpeakerLabels } from "./classroom-types";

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
  customVocabulary?: string;
};

export const SEGMENT_ENGLISH_MAX_LENGTH = 12000;
export const SEGMENT_CHINESE_MAX_LENGTH = 16000;

export type SegmentEditOptimisticPatch = {
  classroomId: string;
  anchorId: string;
  previousEnglish: string;
  previousChinese: string;
  previousTranslationError: boolean | undefined;
  previousRefinementError: boolean | undefined;
  appliedEnglish: string;
  appliedChinese: string;
  clearedErrorFlags: boolean;
  clearedFollowers: ReadonlyArray<{
    id: string;
    previousEnglish: string;
  }>;
};

/**
 * Applies a segment edit optimistically to the raw segment array and returns a
 * scoped patch descriptor recording only the anchor fields and cleared follower
 * rows modified by this operation so a later rollback never overwrites newer
 * segments, intervening translations, or another classroom's state.
 */
export function applyOptimisticSegmentEdit(
  rawSegments: readonly Segment[],
  classroomId: string,
  anchorId: string,
  english: string,
  chinese: string,
  clearedIds?: readonly string[],
): {
  segments: Segment[];
  patch: SegmentEditOptimisticPatch | null;
} {
  const anchor = rawSegments.find((row) => row.id === anchorId);
  if (!anchor) {
    return { segments: rawSegments.slice(), patch: null };
  }

  const followerSet = new Set<string>(
    clearedIds && clearedIds.length > 0
      ? clearedIds
      : anchor.translation_group &&
          anchor.translation_group.length > 1 &&
          anchor.translation_group[0] === anchorId
        ? anchor.translation_group.slice(1)
        : [],
  );
  followerSet.delete(anchorId);

  const clearedErrorFlags = chinese.trim().length > 0;
  const clearedFollowers: Array<{ id: string; previousEnglish: string }> = [];

  const next = rawSegments.map((row) => {
    if (row.id === anchorId) {
      return {
        ...row,
        english,
        chinese,
        ...(clearedErrorFlags
          ? { translationError: false, refinementError: false }
          : {}),
      };
    }
    if (followerSet.has(row.id) && row.english !== "") {
      clearedFollowers.push({ id: row.id, previousEnglish: row.english });
      return {
        ...row,
        english: "",
      };
    }
    return row;
  });

  return {
    segments: next,
    patch: {
      classroomId,
      anchorId,
      previousEnglish: anchor.english,
      previousChinese: anchor.chinese,
      previousTranslationError: anchor.translationError,
      previousRefinementError: anchor.refinementError,
      appliedEnglish: english,
      appliedChinese: chinese,
      clearedErrorFlags,
      clearedFollowers,
    },
  };
}

/**
 * Reverts only the anchor fields and cleared follower rows still holding the
 * values written by `patch`, scoped to `patch.classroomId`. Newer rows and any
 * fields already updated by concurrent arrivals or translations are preserved.
 */
export function revertOptimisticSegmentEdit(
  rawSegments: readonly Segment[],
  currentClassroomId: string | null | undefined,
  patch: SegmentEditOptimisticPatch | null,
): Segment[] {
  if (!patch || !currentClassroomId || currentClassroomId !== patch.classroomId) {
    return rawSegments as Segment[];
  }

  const followerPrevById = new Map<string, string>();
  for (const follower of patch.clearedFollowers) {
    followerPrevById.set(follower.id, follower.previousEnglish);
  }

  let changed = false;
  const next = rawSegments.map((row) => {
    if (row.id === patch.anchorId) {
      let rowChanged = false;
      const reverted: Segment = { ...row };

      const shouldRevertEnglish =
        patch.appliedEnglish !== patch.previousEnglish &&
        row.english === patch.appliedEnglish;
      if (shouldRevertEnglish) {
        reverted.english = patch.previousEnglish;
        rowChanged = true;
      }

      const shouldRevertChinese =
        patch.appliedChinese !== patch.previousChinese &&
        row.chinese === patch.appliedChinese;
      if (shouldRevertChinese) {
        reverted.chinese = patch.previousChinese;
        rowChanged = true;
      }

      if (patch.clearedErrorFlags && row.chinese === patch.appliedChinese) {
        if (
          row.translationError === false &&
          patch.previousTranslationError !== false
        ) {
          if (patch.previousTranslationError === undefined) {
            delete reverted.translationError;
          } else {
            reverted.translationError = patch.previousTranslationError;
          }
          rowChanged = true;
        }
        if (
          row.refinementError === false &&
          patch.previousRefinementError !== false
        ) {
          if (patch.previousRefinementError === undefined) {
            delete reverted.refinementError;
          } else {
            reverted.refinementError = patch.previousRefinementError;
          }
          rowChanged = true;
        }
      }

      if (rowChanged) {
        changed = true;
        return reverted;
      }
      return row;
    }

    const previousFollowerEnglish = followerPrevById.get(row.id);
    if (previousFollowerEnglish !== undefined && row.english === "") {
      changed = true;
      return {
        ...row,
        english: previousFollowerEnglish,
      };
    }

    return row;
  });

  return changed ? next : (rawSegments as Segment[]);
}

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
  translationGroup?: readonly string[],
  manuallyEdited?: boolean,
): Segment[] {
  const { segments } = applyOptimisticSegmentEdit(
    rawSegments,
    "",
    anchorId,
    english,
    chinese,
    clearedIds,
  );
  if (translationGroup !== undefined && translationGroup.length === 0) {
    const removedIds = new Set<string>(clearedIds ?? []);
    removedIds.delete(anchorId);
    const next: Segment[] = [];
    for (const row of segments) {
      if (removedIds.has(row.id)) continue;
      if (row.id === anchorId) {
        next.push({
          ...row,
          translation_group: [],
          ...(manuallyEdited ? { manually_edited: true } : {}),
        });
      } else {
        next.push(row);
      }
    }
    return next;
  }
  if (!manuallyEdited) return segments;
  return segments.map((row) =>
    row.id === anchorId ? { ...row, manually_edited: true } : row,
  );
}

/**
 * Reconciles only the conflicted segment and its translation_group members
 * (across both local and server snapshots) without touching other active live
 * segments, running reload translation error flagging, or discarding live
 * segments absent from the fetched server snapshot.
 */
export function reconcileConflictSegment(
  currentSegments: readonly Segment[],
  serverSegments: readonly Segment[],
  conflictSegmentId?: string,
): Segment[] {
  if (!conflictSegmentId) {
    return currentSegments.slice();
  }

  const affectedIds = new Set<string>([conflictSegmentId]);
  const expandGroup = (rows: readonly Segment[]) => {
    let grew = true;
    while (grew) {
      grew = false;
      for (const row of rows) {
        const group = row.translation_group;
        if (!group?.length) continue;
        if (
          affectedIds.has(row.id) ||
          group.some((memberId) => affectedIds.has(memberId))
        ) {
          if (!affectedIds.has(row.id)) {
            affectedIds.add(row.id);
            grew = true;
          }
          for (const memberId of group) {
            if (!affectedIds.has(memberId)) {
              affectedIds.add(memberId);
              grew = true;
            }
          }
        }
      }
    }
  };
  expandGroup(currentSegments);
  expandGroup(serverSegments);
  expandGroup(currentSegments);

  const serverById = new Map<string, Segment>();
  for (const row of serverSegments) {
    if (affectedIds.has(row.id)) {
      serverById.set(row.id, row);
    }
  }

  const seen = new Set<string>();
  const next: Segment[] = [];
  for (const row of currentSegments) {
    if (!affectedIds.has(row.id)) {
      next.push(row);
      continue;
    }
    seen.add(row.id);
    const serverRow = serverById.get(row.id);
    if (serverRow) {
      next.push({ ...serverRow });
    }
  }

  const missingServerMembers: Segment[] = [];
  for (const row of serverSegments) {
    if (affectedIds.has(row.id) && !seen.has(row.id)) {
      seen.add(row.id);
      missingServerMembers.push({ ...row });
    }
  }

  if (!missingServerMembers.length) {
    return next;
  }

  missingServerMembers.sort((a, b) => a.offset_ms - b.offset_ms);
  const combined: Segment[] = [];
  let nIdx = 0;
  let mIdx = 0;
  while (nIdx < next.length && mIdx < missingServerMembers.length) {
    if (next[nIdx].offset_ms <= missingServerMembers[mIdx].offset_ms) {
      combined.push(next[nIdx++]);
    } else {
      combined.push(missingServerMembers[mIdx++]);
    }
  }
  while (nIdx < next.length) {
    combined.push(next[nIdx++]);
  }
  while (mIdx < missingServerMembers.length) {
    combined.push(missingServerMembers[mIdx++]);
  }
  return combined;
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

export const SEGMENT_BOOKMARK_PATCH_ERROR = "更新收藏状态失败。";
export const SEGMENT_SPEAKER_PATCH_ERROR = "更新发言人失败。";

export type PendingSegmentPatchEntry = {
  classroomId: string;
  targetIds: readonly string[];
  token: number;
};

export function patchRowBookmark(row: Segment, nextBookmarked: boolean): Segment {
  if (nextBookmarked) {
    return row.bookmarked ? row : { ...row, bookmarked: true };
  }
  if (!row.bookmarked) return row;
  const rest = { ...row };
  delete rest.bookmarked;
  return rest;
}

export function patchRowSpeaker(
  row: Segment,
  nextSpeaker: string | null | undefined,
): Segment {
  const cleaned = nextSpeaker?.trim() || null;
  if (cleaned) {
    return row.speaker === cleaned ? row : { ...row, speaker: cleaned };
  }
  if (row.speaker === undefined) return row;
  const rest = { ...row };
  delete rest.speaker;
  return rest;
}

export function resolveSegmentGroupTargetIds(
  segment: Pick<Segment, "id" | "translation_group">,
  currentSegments?: readonly Pick<Segment, "id" | "translation_group">[],
): string[] {
  const currentAnchor = currentSegments?.find((row) => row.id === segment.id);
  return [
    ...new Set<string>([
      segment.id,
      ...(segment.translation_group ?? []),
      ...(currentAnchor?.translation_group ?? []),
    ]),
  ];
}

export function patchSegmentRows(
  rows: readonly Segment[],
  targetIds: ReadonlySet<string>,
  patchRow: (row: Segment) => Segment,
): Segment[] {
  let changed = false;
  const next = rows.map((row) => {
    if (!targetIds.has(row.id)) return row;
    const updated = patchRow(row);
    if (updated !== row) changed = true;
    return updated;
  });
  return changed ? next : (rows as Segment[]);
}

export function applyTokenGuardedSegmentPatch(
  rows: readonly Segment[],
  classroomId: string,
  targetIds: ReadonlySet<string>,
  token: number,
  tokenBySegKey: ReadonlyMap<string, number>,
  patchRow: (row: Segment) => Segment,
): Segment[] {
  let changed = false;
  const next = rows.map((row) => {
    if (
      !targetIds.has(row.id) ||
      tokenBySegKey.get(`${classroomId}:${row.id}`) !== token
    ) {
      return row;
    }
    const updated = patchRow(row);
    if (updated !== row) changed = true;
    return updated;
  });
  return changed ? next : (rows as Segment[]);
}

export function snapshotConfirmedSegmentValues<T>(
  classroomId: string,
  targetIds: readonly string[],
  confirmedBySegKey: ReadonlyMap<string, T>,
): Map<string, T> {
  const snapshot = new Map<string, T>();
  for (const segId of targetIds) {
    const segKey = `${classroomId}:${segId}`;
    if (confirmedBySegKey.has(segKey)) {
      snapshot.set(segKey, confirmedBySegKey.get(segKey) as T);
    }
  }
  return snapshot;
}

export function rollbackTokenGuardedSegmentPatch<T>(
  rows: readonly Segment[],
  classroomId: string,
  targetIds: ReadonlySet<string>,
  token: number,
  tokenBySegKey: ReadonlyMap<string, number>,
  confirmedBySegKey: ReadonlyMap<string, T>,
  patchRow: (row: Segment, confirmedValue: T) => Segment,
): Segment[] {
  let changed = false;
  const next = rows.map((row) => {
    const segKey = `${classroomId}:${row.id}`;
    if (
      !targetIds.has(row.id) ||
      tokenBySegKey.get(segKey) !== token ||
      !confirmedBySegKey.has(segKey)
    ) {
      return row;
    }
    const reverted = patchRow(row, confirmedBySegKey.get(segKey) as T);
    if (reverted !== row) changed = true;
    return reverted;
  });
  return changed ? next : (rows as Segment[]);
}

export function pruneSupersededPendingEntries<
  T extends PendingSegmentPatchEntry,
>(
  pendingMap: Map<string, T>,
  classroomId: string,
  targetIds: ReadonlySet<string>,
  tokenBySegKey: ReadonlyMap<string, number>,
): T[] {
  const removed: T[] = [];
  for (const [key, existing] of [...pendingMap]) {
    if (existing.classroomId !== classroomId) continue;
    if (
      existing.targetIds.some((id) => targetIds.has(id)) &&
      !existing.targetIds.some(
        (id) => tokenBySegKey.get(`${classroomId}:${id}`) === existing.token,
      )
    ) {
      pendingMap.delete(key);
      removed.push(existing);
    }
  }
  return removed;
}

export function patchSegmentBookmark(
  classroomId: string,
  segmentId: string,
  bookmarked: boolean,
  expectedSegmentsRevision?: number,
): Promise<SegmentEditPatchResult> {
  return api<SegmentEditPatchResult>(
    `/api/classrooms/${encodeURIComponent(classroomId)}/segments/${encodeURIComponent(segmentId)}`,
    {
      method: "PATCH",
      body: JSON.stringify({
        bookmarked,
        ...(expectedSegmentsRevision !== undefined
          ? { expected_segments_revision: expectedSegmentsRevision }
          : {}),
      }),
      httpErrorMessage: SEGMENT_BOOKMARK_PATCH_ERROR,
    },
  );
}

export function patchSegmentSpeaker(
  classroomId: string,
  segmentId: string,
  speaker: string | null,
  expectedSegmentsRevision?: number,
): Promise<SegmentEditPatchResult> {
  return api<SegmentEditPatchResult>(
    `/api/classrooms/${encodeURIComponent(classroomId)}/segments/${encodeURIComponent(segmentId)}`,
    {
      method: "PATCH",
      body: JSON.stringify({
        speaker,
        ...(expectedSegmentsRevision !== undefined
          ? { expected_segments_revision: expectedSegmentsRevision }
          : {}),
      }),
      httpErrorMessage: SEGMENT_SPEAKER_PATCH_ERROR,
    },
  );
}

export function saveClassroomSpeakerLabels(
  classroomId: string,
  speakerLabels: SpeakerLabels,
  speakerLabelsRevision: number,
): Promise<Classroom> {
  return api<Classroom>(
    `/api/classrooms/${encodeURIComponent(classroomId)}/speakers`,
    {
      method: "PATCH",
      body: JSON.stringify({
        speaker_labels: speakerLabels,
        speaker_labels_revision: speakerLabelsRevision,
      }),
    },
  );
}

export const RETRANSLATE_CONTEXT_BUDGET = 11000;

export type RetranslateApiResponse = {
  translation: string;
  fidelityPassed?: boolean;
  fidelityIssues?: Array<{ code: string; detail: string }>;
};

export function buildRetranslateContext(
  segments: readonly Segment[],
  segmentId: string,
  glossary?: string,
): { context: string; lookback: string[] } {
  const index = segments.findIndex((seg) => seg.id === segmentId);
  if (index <= 0) {
    return { context: "", lookback: [] };
  }
  const trimmedGlossary = glossary?.trim() || "";
  const glossarySize = trimmedGlossary
    ? JSON.stringify(trimmedGlossary).length
    : 0;
  const budget = Math.max(0, RETRANSLATE_CONTEXT_BUDGET - glossarySize);
  const start = Math.max(0, index - 3);
  const contextLines: string[] = [];
  const lookback: string[] = [];
  for (let i = index - 1; i >= start; i--) {
    const seg = segments[i];
    const english = seg.english.trim();
    if (!english) continue;
    const chinese = seg.chinese.trim();
    if (chinese) {
      const candidateContextLines = [...contextLines, `${english} => ${chinese}`];
      const nextSize =
        candidateContextLines.join("\n").length +
        JSON.stringify(lookback).length;
      if (nextSize > budget) continue;
      contextLines.push(`${english} => ${chinese}`);
    } else {
      const candidateLookback = [...lookback, english];
      const nextSize =
        contextLines.join("\n").length +
        JSON.stringify(candidateLookback).length;
      if (nextSize > budget) continue;
      lookback.push(english);
    }
  }
  contextLines.reverse();
  lookback.reverse();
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
  const glossary = settings.customVocabulary?.trim();
  const { context, lookback } = buildRetranslateContext(
    segments,
    segmentId,
    glossary,
  );
  const { thinking, thinkingControl } = translationStageOptions(
    "draft",
    settings.translationThinking,
    settings.translationThinkingControl,
  );
  const keys = translationKeys(settings);
  const key = keys[0] ?? "";
  const result = await api<RetranslateApiResponse>("/api/translate", {
    method: "POST",
    timeoutMs: thinking ? 180000 : 55000,
    headers: key ? { "x-translation-key": key } : {},
    body: JSON.stringify({
      text,
      context,
      ...(lookback.length ? { lookback } : {}),
      ...(glossary ? { glossary } : {}),
      classroomId,
      model: settings.translationModel,
      baseUrl: settings.translationUrl,
      protocol: settings.translationProtocol,
      stream: false,
      thinking,
      thinkingControl,
    }),
  });
  if (result.fidelityPassed === false) {
    throw new Error("重新翻译未通过忠实度校验，请重试或手动修改译文。");
  }
  const translation =
    typeof result.translation === "string" ? result.translation : "";
  if (!translation.trim() || translation.length > SEGMENT_CHINESE_MAX_LENGTH) {
    throw new Error("重新翻译结果为空或过长，请重试或手动修改译文。");
  }
  return translation;
}
