"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toRecoveryError, type RecoveryError } from "@/lib/classroom-client";
import type { Segment } from "@/lib/classroom-types";
import {
  SEGMENT_CHINESE_MAX_LENGTH,
  SEGMENT_ENGLISH_MAX_LENGTH,
  patchSegment,
  requestSegmentRetranslation,
  resolveNextEditableTarget,
  type ActiveSegmentEdit,
  type EditableSegmentField,
  type RetranslateSettings,
  type SegmentEditPatchResult,
  type SegmentRetranslatePrompt,
} from "@/lib/segment-edit";

export type UseSegmentEditorOptions = {
  classroomId: string | null;
  visibleSegments: readonly Segment[];
  showTranslation: boolean;
  enabled: boolean;
  /** Return false to disable editing a specific row (e.g. unpersisted live row). */
  canEditSegment?: (segment: Segment) => boolean;
  /**
   * Returns the authoritative `segments_revision` if known, or `undefined`
   * when local un-polled saves may have advanced it (so text-based concurrency
   * checks are used instead).
   */
  getExpectedSegmentsRevision: () => number | undefined;
  settings: RetranslateSettings;
  /** Optimistically applies an edit scoped to `classroomId` and returns a rollback closure. */
  onApplyOptimistic: (
    classroomId: string,
    anchorId: string,
    english: string,
    chinese: string,
    clearedIds?: readonly string[],
  ) => () => void;
  /** Commits the server response scoped to `classroomId` (updates segments_revision & cleared IDs). */
  onCommitSuccess: (
    classroomId: string,
    result: SegmentEditPatchResult,
  ) => void;
  /**
   * Refreshes the latest classroom segments and `segments_revision` from the
   * server after a 409 conflict, returning the fresh segments_revision.
   */
  onRefreshOnConflict: () => Promise<{
    segmentsRevision: number | undefined;
    segments: readonly Segment[];
  } | null>;
  /** Called when entering edit mode to cancel in-flight draft translations for the target segment. */
  markSegmentEdited?: (
    classroomId: string,
    anchorId: string,
    clearedIds?: readonly string[],
  ) => void;
  /** Called when abandoning an open edit without saving (cancel, unchanged commit, or switching segments). */
  onCancelSegmentEdit?: (
    classroomId: string,
    anchorId: string,
    clearedIds?: readonly string[],
  ) => void;
  /** Called when entering edit mode (e.g. to pause live auto-follow). */
  onEditStart?: (segmentId: string) => void;
  /** Called when keyboard navigation targets a row that may need scrolling. */
  onFocusSegment?: (segmentId: string) => void;
};

export type SegmentEditorController = {
  activeEdit: ActiveSegmentEdit | null;
  retranslatePrompt: SegmentRetranslatePrompt | null;
  isSegmentEditable: (segment: Segment) => boolean;
  startEdit: (
    segment: Segment,
    field: EditableSegmentField,
    caretOffset: number | null,
  ) => void;
  updateDraft: (nextDraft: string) => void;
  cancelEdit: () => void;
  commitEdit: (options?: { advance?: 1 | -1 }) => Promise<boolean>;
  retryCommit: () => Promise<boolean>;
  dismissError: () => void;
  triggerRetranslate: () => Promise<void>;
  dismissRetranslate: () => void;
  hasActiveEdit: () => boolean;
};

export function useSegmentEditor(
  options: UseSegmentEditorOptions,
): SegmentEditorController {
  const {
    classroomId,
    visibleSegments,
    showTranslation,
    enabled,
    canEditSegment,
    getExpectedSegmentsRevision,
    settings,
    onApplyOptimistic,
    onCommitSuccess,
    onRefreshOnConflict,
    markSegmentEdited,
    onCancelSegmentEdit,
    onEditStart,
    onFocusSegment,
  } = options;

  const [activeEdit, setActiveEdit] = useState<ActiveSegmentEdit | null>(null);
  const [retranslatePrompt, setRetranslatePrompt] =
    useState<SegmentRetranslatePrompt | null>(null);

  const activeEditRef = useRef<ActiveSegmentEdit | null>(null);
  const activeEditClearedIdsRef = useRef<readonly string[] | undefined>(
    undefined,
  );
  const retranslateRef = useRef<SegmentRetranslatePrompt | null>(null);
  const classroomIdRef = useRef<string | null>(classroomId);
  const operationEpochRef = useRef<number>(0);
  const visibleSegmentsRef = useRef<readonly Segment[]>(visibleSegments);
  const settingsRef = useRef<RetranslateSettings>(settings);
  const enabledRef = useRef<boolean>(enabled);
  const showTranslationRef = useRef<boolean>(showTranslation);
  const canEditSegmentRef = useRef(canEditSegment);

  useEffect(() => {
    activeEditRef.current = activeEdit;
  }, [activeEdit]);

  useEffect(() => {
    retranslateRef.current = retranslatePrompt;
  }, [retranslatePrompt]);

  useEffect(() => {
    visibleSegmentsRef.current = visibleSegments;
  }, [visibleSegments]);

  useEffect(() => {
    settingsRef.current = settings;
  }, [settings]);

  useEffect(() => {
    enabledRef.current = enabled;
  }, [enabled]);

  useEffect(() => {
    showTranslationRef.current = showTranslation;
  }, [showTranslation]);

  useEffect(() => {
    canEditSegmentRef.current = canEditSegment;
  }, [canEditSegment]);

  // Reset active editor state when switching classrooms.
  useEffect(() => {
    if (classroomIdRef.current !== classroomId) {
      classroomIdRef.current = classroomId;
      operationEpochRef.current += 1;
      activeEditRef.current = null;
      activeEditClearedIdsRef.current = undefined;
      retranslateRef.current = null;
      setActiveEdit(null);
      setRetranslatePrompt(null);
    }
  }, [classroomId]);

  const isSegmentEditable = useCallback(
    (segment: Segment) => {
      if (!enabled || !classroomId) return false;
      if (canEditSegment && !canEditSegment(segment)) return false;
      return true;
    },
    [enabled, classroomId, canEditSegment],
  );

  const openEditorFor = useCallback(
    (
      segment: Segment,
      field: EditableSegmentField,
      caretOffset: number | null,
    ) => {
      const activeClassroomId = classroomIdRef.current;
      const prevEdit = activeEditRef.current;
      const prevClearedIds = activeEditClearedIdsRef.current;
      if (
        activeClassroomId &&
        prevEdit &&
        !prevEdit.saving &&
        prevEdit.segmentId !== segment.id
      ) {
        onCancelSegmentEdit?.(
          activeClassroomId,
          prevEdit.segmentId,
          prevClearedIds,
        );
      }
      const value = field === "english" ? segment.english : segment.chinese;
      const next: ActiveSegmentEdit = {
        segmentId: segment.id,
        field,
        draft: value,
        initialCaretOffset: caretOffset,
        originalEnglish: segment.english,
        originalChinese: segment.chinese,
        saving: false,
        error: null,
        pendingCommit: null,
      };
      const clearedIds =
        segment.translation_group &&
        segment.translation_group.length > 1 &&
        segment.translation_group[0] === segment.id
          ? segment.translation_group.slice(1)
          : undefined;
      activeEditRef.current = next;
      activeEditClearedIdsRef.current = clearedIds;
      setActiveEdit(next);
      if (activeClassroomId) {
        markSegmentEdited?.(activeClassroomId, segment.id, clearedIds);
      }
      onEditStart?.(segment.id);
    },
    [markSegmentEdited, onCancelSegmentEdit, onEditStart],
  );

  const startEdit = useCallback(
    (
      segment: Segment,
      field: EditableSegmentField,
      caretOffset: number | null,
    ) => {
      if (!isSegmentEditable(segment)) return;
      const current = activeEditRef.current;
      if (current?.saving) return;
      if (
        current &&
        current.segmentId === segment.id &&
        current.field === field
      ) {
        return;
      }
      if (
        retranslateRef.current &&
        retranslateRef.current.segmentId === segment.id &&
        !retranslateRef.current.running
      ) {
        retranslateRef.current = null;
        setRetranslatePrompt(null);
      }
      openEditorFor(segment, field, caretOffset);
    },
    [isSegmentEditable, openEditorFor],
  );

  const updateDraft = useCallback((nextDraft: string) => {
    setActiveEdit((prev) => {
      if (!prev || prev.saving) return prev;
      const next: ActiveSegmentEdit = {
        ...prev,
        draft: nextDraft,
        error: prev.error?.status === 409 ? prev.error : null,
      };
      activeEditRef.current = next;
      return next;
    });
  }, []);

  const cancelEdit = useCallback(() => {
    const current = activeEditRef.current;
    if (!current || current.saving) return;
    const activeClassroomId = classroomIdRef.current;
    const clearedIds = activeEditClearedIdsRef.current;
    activeEditRef.current = null;
    activeEditClearedIdsRef.current = undefined;
    setActiveEdit(null);
    if (activeClassroomId) {
      onCancelSegmentEdit?.(activeClassroomId, current.segmentId, clearedIds);
    }
  }, [onCancelSegmentEdit]);

  const persistValues = useCallback(
    async (
      edit: ActiveSegmentEdit,
      nextEnglish: string,
      nextChinese: string,
      options?: {
        expectedSegmentsRevision?: number;
        expectedEnglish?: string;
        expectedChinese?: string;
        advance?: 1 | -1;
      },
    ): Promise<boolean> => {
      const activeClassroomId = classroomIdRef.current;
      if (!activeClassroomId) return false;
      const epoch = operationEpochRef.current;

      const savingState: ActiveSegmentEdit = {
        ...edit,
        saving: true,
        error: null,
        pendingCommit: { english: nextEnglish, chinese: nextChinese },
      };
      activeEditRef.current = savingState;
      setActiveEdit(savingState);

      const rollback = onApplyOptimistic(
        activeClassroomId,
        edit.segmentId,
        nextEnglish,
        nextChinese,
      );

      try {
        const result = await patchSegment(activeClassroomId, edit.segmentId, {
          english: nextEnglish,
          chinese: nextChinese,
          ...(options?.expectedSegmentsRevision !== undefined
            ? { expected_segments_revision: options.expectedSegmentsRevision }
            : {}),
          ...(options?.expectedEnglish !== undefined
            ? { expected_english: options.expectedEnglish }
            : {}),
          ...(options?.expectedChinese !== undefined
            ? { expected_chinese: options.expectedChinese }
            : {}),
        });
        if (
          classroomIdRef.current !== activeClassroomId ||
          operationEpochRef.current !== epoch
        ) {
          return false;
        }
        onCommitSuccess(activeClassroomId, result);

        const englishChanged = nextEnglish !== edit.originalEnglish;
        if (englishChanged && showTranslationRef.current) {
          const prompt: SegmentRetranslatePrompt = {
            segmentId: edit.segmentId,
            english: nextEnglish,
            running: false,
            error: null,
          };
          retranslateRef.current = prompt;
          setRetranslatePrompt(prompt);
        } else if (retranslateRef.current?.segmentId === edit.segmentId) {
          retranslateRef.current = null;
          setRetranslatePrompt(null);
        }

        if (options?.advance) {
          const target = resolveNextEditableTarget(
            visibleSegmentsRef.current,
            edit.segmentId,
            edit.field,
            options.advance,
            showTranslationRef.current,
            (seg) =>
              enabledRef.current &&
              (!canEditSegmentRef.current || canEditSegmentRef.current(seg)),
          );
          if (target) {
            const targetSeg = visibleSegmentsRef.current.find(
              (seg) => seg.id === target.segmentId,
            );
            if (targetSeg) {
              const updatedSeg =
                targetSeg.id === edit.segmentId
                  ? { ...targetSeg, english: nextEnglish, chinese: nextChinese }
                  : targetSeg;
              const nextValue =
                target.field === "english"
                  ? updatedSeg.english
                  : updatedSeg.chinese;
              openEditorFor(updatedSeg, target.field, nextValue.length);
              if (target.segmentId !== edit.segmentId) {
                onFocusSegment?.(target.segmentId);
              }
              return true;
            }
          }
        }

        activeEditRef.current = null;
        activeEditClearedIdsRef.current = undefined;
        setActiveEdit(null);
        return true;
      } catch (err) {
        if (
          classroomIdRef.current !== activeClassroomId ||
          operationEpochRef.current !== epoch
        ) {
          return false;
        }
        rollback();
        const recoveryError: RecoveryError = toRecoveryError(
          err,
          "保存片段修改失败，请重试。",
        );
        const failedState: ActiveSegmentEdit = {
          ...edit,
          saving: false,
          error: recoveryError,
          pendingCommit: { english: nextEnglish, chinese: nextChinese },
        };
        activeEditRef.current = failedState;
        setActiveEdit(failedState);
        return false;
      }
    },
    [onApplyOptimistic, onCommitSuccess, onFocusSegment, openEditorFor],
  );

  const commitEdit = useCallback(
    async (commitOptions?: { advance?: 1 | -1 }): Promise<boolean> => {
      const current = activeEditRef.current;
      if (!current || current.saving) return false;

      const nextEnglish =
        current.field === "english"
          ? current.draft.trim()
          : current.originalEnglish.trim();
      const nextChinese =
        current.field === "chinese" ? current.draft : current.originalChinese;

      if (nextEnglish.length < 1) {
        const validationError: RecoveryError = {
          message: "英文原文不能为空。",
        };
        const invalidState: ActiveSegmentEdit = {
          ...current,
          error: validationError,
        };
        activeEditRef.current = invalidState;
        setActiveEdit(invalidState);
        return false;
      }
      if (nextEnglish.length > SEGMENT_ENGLISH_MAX_LENGTH) {
        const validationError: RecoveryError = {
          message: `英文原文不能超过 ${SEGMENT_ENGLISH_MAX_LENGTH} 字符。`,
        };
        const invalidState: ActiveSegmentEdit = {
          ...current,
          error: validationError,
        };
        activeEditRef.current = invalidState;
        setActiveEdit(invalidState);
        return false;
      }
      if (nextChinese.length > SEGMENT_CHINESE_MAX_LENGTH) {
        const validationError: RecoveryError = {
          message: `中文译文不能超过 ${SEGMENT_CHINESE_MAX_LENGTH} 字符。`,
        };
        const invalidState: ActiveSegmentEdit = {
          ...current,
          error: validationError,
        };
        activeEditRef.current = invalidState;
        setActiveEdit(invalidState);
        return false;
      }

      const unchanged =
        nextEnglish === current.originalEnglish &&
        nextChinese === current.originalChinese;
      if (unchanged) {
        if (commitOptions?.advance) {
          const target = resolveNextEditableTarget(
            visibleSegmentsRef.current,
            current.segmentId,
            current.field,
            commitOptions.advance,
            showTranslationRef.current,
            (seg) =>
              enabledRef.current &&
              (!canEditSegmentRef.current || canEditSegmentRef.current(seg)),
          );
          if (target) {
            const targetSeg = visibleSegmentsRef.current.find(
              (seg) => seg.id === target.segmentId,
            );
            if (targetSeg) {
              const nextValue =
                target.field === "english"
                  ? targetSeg.english
                  : targetSeg.chinese;
              openEditorFor(targetSeg, target.field, nextValue.length);
              if (target.segmentId !== current.segmentId) {
                onFocusSegment?.(target.segmentId);
              }
              return true;
            }
          }
        }
        const activeClassroomId = classroomIdRef.current;
        const clearedIds = activeEditClearedIdsRef.current;
        activeEditRef.current = null;
        activeEditClearedIdsRef.current = undefined;
        setActiveEdit(null);
        if (activeClassroomId) {
          onCancelSegmentEdit?.(
            activeClassroomId,
            current.segmentId,
            clearedIds,
          );
        }
        return true;
      }

      const targetSegment =
        visibleSegmentsRef.current.find(
          (seg) => seg.id === current.segmentId,
        ) ?? {
          id: current.segmentId,
          offset_ms: 0,
          english: current.originalEnglish,
          chinese: current.originalChinese,
        };
      if (
        !enabledRef.current ||
        !classroomIdRef.current ||
        (canEditSegmentRef.current && !canEditSegmentRef.current(targetSegment))
      ) {
        const blockedError: RecoveryError = {
          message: "当前片段正在同步、整理或暂不可保存，请稍后重试。",
        };
        const blockedState: ActiveSegmentEdit = {
          ...current,
          error: blockedError,
        };
        activeEditRef.current = blockedState;
        setActiveEdit(blockedState);
        return false;
      }

      return persistValues(current, nextEnglish, nextChinese, {
        expectedSegmentsRevision: getExpectedSegmentsRevision(),
        expectedEnglish: current.originalEnglish,
        expectedChinese: current.originalChinese,
        advance: commitOptions?.advance,
      });
    },
    [
      getExpectedSegmentsRevision,
      onCancelSegmentEdit,
      onFocusSegment,
      openEditorFor,
      persistValues,
    ],
  );

  const retryCommit = useCallback(async (): Promise<boolean> => {
    const current = activeEditRef.current;
    if (!current || current.saving) return false;
    const activeClassroomId = classroomIdRef.current;
    if (!activeClassroomId) return false;

    const nextEnglish =
      current.field === "english"
        ? current.draft.trim()
        : current.originalEnglish.trim();
    const nextChinese =
      current.field === "chinese" ? current.draft : current.originalChinese;

    if (current.error?.status === 409) {
      const currentSeg = visibleSegmentsRef.current.find(
        (seg) => seg.id === current.segmentId,
      );
      const locked =
        !enabledRef.current ||
        (currentSeg !== undefined &&
          canEditSegmentRef.current !== undefined &&
          !canEditSegmentRef.current(currentSeg));
      if (locked) {
        const lockedError: RecoveryError = {
          message: "当前片段正在整理或暂不可保存，请稍后重试。",
        };
        const lockedState: ActiveSegmentEdit = {
          ...current,
          error: lockedError,
        };
        activeEditRef.current = lockedState;
        setActiveEdit(lockedState);
        return false;
      }
      const epoch = operationEpochRef.current;
      const refreshingState: ActiveSegmentEdit = {
        ...current,
        saving: true,
        error: null,
      };
      activeEditRef.current = refreshingState;
      setActiveEdit(refreshingState);
      try {
        const refreshed = await onRefreshOnConflict();
        if (
          classroomIdRef.current !== activeClassroomId ||
          operationEpochRef.current !== epoch
        ) {
          return false;
        }
        if (!refreshed) {
          throw new Error("刷新课堂数据失败，请重试。");
        }
        const latestSeg = refreshed.segments.find(
          (seg) => seg.id === current.segmentId,
        );
        if (!latestSeg) {
          throw new Error("该片段已不存在或已合并，请复制草稿后刷新页面。");
        }
        const mergedEnglish =
          current.field === "english" ? nextEnglish : latestSeg.english;
        const mergedChinese =
          current.field === "chinese" ? nextChinese : latestSeg.chinese;
        const updatedEdit: ActiveSegmentEdit = {
          ...current,
          originalEnglish: latestSeg.english,
          originalChinese: latestSeg.chinese,
          saving: false,
          error: null,
        };
        return persistValues(updatedEdit, mergedEnglish, mergedChinese, {
          expectedSegmentsRevision: refreshed.segmentsRevision,
          expectedEnglish: latestSeg.english,
          expectedChinese: latestSeg.chinese,
        });
      } catch (err) {
        if (
          classroomIdRef.current !== activeClassroomId ||
          operationEpochRef.current !== epoch
        ) {
          return false;
        }
        const failedState: ActiveSegmentEdit = {
          ...current,
          saving: false,
          error: toRecoveryError(err, "刷新并重试保存失败，请重试。"),
        };
        activeEditRef.current = failedState;
        setActiveEdit(failedState);
        return false;
      }
    }

    return commitEdit();
  }, [commitEdit, onRefreshOnConflict, persistValues]);

  const dismissError = useCallback(() => {
    setActiveEdit((prev) => {
      if (!prev || prev.saving) return prev;
      const next = { ...prev, error: null };
      activeEditRef.current = next;
      return next;
    });
  }, []);

  const triggerRetranslate = useCallback(async () => {
    const prompt = retranslateRef.current;
    const activeClassroomId = classroomIdRef.current;
    if (!prompt || prompt.running || !activeClassroomId) return;
    const epoch = operationEpochRef.current;
    const seg = visibleSegmentsRef.current.find(
      (item) => item.id === prompt.segmentId,
    );
    if (!seg) {
      retranslateRef.current = null;
      setRetranslatePrompt(null);
      return;
    }
    const runningPrompt: SegmentRetranslatePrompt = {
      ...prompt,
      running: true,
      error: null,
    };
    retranslateRef.current = runningPrompt;
    setRetranslatePrompt(runningPrompt);
    try {
      const translated = await requestSegmentRetranslation({
        classroomId: activeClassroomId,
        text: seg.english,
        segments: visibleSegmentsRef.current,
        segmentId: seg.id,
        settings: settingsRef.current,
      });
      if (
        classroomIdRef.current !== activeClassroomId ||
        operationEpochRef.current !== epoch
      ) {
        return;
      }
      const rollback = onApplyOptimistic(
        activeClassroomId,
        seg.id,
        seg.english,
        translated,
      );
      try {
        const result = await patchSegment(activeClassroomId, seg.id, {
          english: seg.english,
          chinese: translated,
          ...(getExpectedSegmentsRevision() !== undefined
            ? { expected_segments_revision: getExpectedSegmentsRevision() }
            : {}),
          expected_english: seg.english,
          expected_chinese: seg.chinese,
        });
        if (
          classroomIdRef.current !== activeClassroomId ||
          operationEpochRef.current !== epoch
        ) {
          return;
        }
        onCommitSuccess(activeClassroomId, result);
        retranslateRef.current = null;
        setRetranslatePrompt(null);
      } catch (saveErr) {
        if (
          classroomIdRef.current !== activeClassroomId ||
          operationEpochRef.current !== epoch
        ) {
          return;
        }
        rollback();
        throw saveErr;
      }
    } catch (err) {
      if (
        classroomIdRef.current !== activeClassroomId ||
        operationEpochRef.current !== epoch
      ) {
        return;
      }
      const failedPrompt: SegmentRetranslatePrompt = {
        ...prompt,
        running: false,
        error: toRecoveryError(err, "重新翻译失败，请重试。"),
      };
      retranslateRef.current = failedPrompt;
      setRetranslatePrompt(failedPrompt);
    }
  }, [getExpectedSegmentsRevision, onApplyOptimistic, onCommitSuccess]);

  const dismissRetranslate = useCallback(() => {
    if (retranslateRef.current?.running) return;
    retranslateRef.current = null;
    setRetranslatePrompt(null);
  }, []);

  const hasActiveEdit = useCallback(() => {
    const current = activeEditRef.current;
    if (!current) return false;
    if (current.saving || current.error) return true;
    const currentOriginal =
      current.field === "english"
        ? current.originalEnglish
        : current.originalChinese;
    const currentDraft =
      current.field === "english" ? current.draft.trim() : current.draft;
    return currentDraft !== currentOriginal;
  }, []);

  return useMemo(
    () => ({
      activeEdit,
      retranslatePrompt,
      isSegmentEditable,
      startEdit,
      updateDraft,
      cancelEdit,
      commitEdit,
      retryCommit,
      dismissError,
      triggerRetranslate,
      dismissRetranslate,
      hasActiveEdit,
    }),
    [
      activeEdit,
      retranslatePrompt,
      isSegmentEditable,
      startEdit,
      updateDraft,
      cancelEdit,
      commitEdit,
      retryCommit,
      dismissError,
      triggerRetranslate,
      dismissRetranslate,
      hasActiveEdit,
    ],
  );
}
