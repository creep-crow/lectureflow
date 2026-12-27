"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { Analysis } from "@/lib/classroom-types";
import { toRecoveryError, type RecoveryError } from "@/lib/classroom-client";
import {
  hasConfiguredSummaryKey,
  isAbortError,
  summarizeClassroom,
  type SummarySettingsInput,
} from "@/lib/summary-client";
import {
  readActiveSummaryTemplateSelection,
  SUMMARY_TEMPLATES_CHANGED_EVENT,
  SUMMARY_TEMPLATES_STORAGE_KEY,
  type SummaryTemplateSelection,
} from "@/lib/summary-templates";

export type SummaryProgressState = {
  characters: number;
  thinking: boolean;
  stage?: "single" | "chunk" | "synthesize";
  chunkIndex?: number;
  chunkTotal?: number;
};

type ScopedSummaryState = {
  classroomId: string | null;
  generating: boolean;
  progress: SummaryProgressState;
  error: RecoveryError | null;
  missingKeyPrompt: boolean;
};

const EMPTY_PROGRESS: SummaryProgressState = {
  characters: 0,
  thinking: false,
};

function emptyState(classroomId: string | null): ScopedSummaryState {
  return {
    classroomId,
    generating: false,
    progress: EMPTY_PROGRESS,
    error: null,
    missingKeyPrompt: false,
  };
}

export const NOTES_SYNC_BLOCKED_CODE = "NOTES_SYNC_BLOCKED";

export const NOTES_SYNC_BLOCKED_MESSAGE =
  "未能同步个人笔记，已取消本次总结，避免将旧版或已删除的笔记发送给模型。请先在“我的笔记”中解决冲突或重新保存（若登录已过期请先重新连接登录），保存成功后再重新生成总结。";

function buildNotesSyncBlockedError(err?: unknown): RecoveryError {
  if (err === undefined) {
    return {
      code: NOTES_SYNC_BLOCKED_CODE,
      message: NOTES_SYNC_BLOCKED_MESSAGE,
    };
  }
  const base = toRecoveryError(err, "个人笔记同步失败。");
  const detail = base.message.trim();
  return {
    ...base,
    code: NOTES_SYNC_BLOCKED_CODE,
    message: detail
      ? `未能同步个人笔记（${detail}），已取消本次总结，避免将旧版或已删除的笔记发送给模型。请先在“我的笔记”中解决冲突或重新保存，保存成功后再重新生成总结。`
      : NOTES_SYNC_BLOCKED_MESSAGE,
  };
}

export interface UseClassroomSummaryOptions {
  classroomId: string | null | undefined;
  canGenerate: boolean;
  settings: SummarySettingsInput;
  configured: { deepseek: boolean };
  onBeforeGenerate?: () => Promise<boolean | void> | boolean | void;
  onAnalysisSaved: (analysis: Analysis) => void;
}

export function useClassroomSummary({
  classroomId,
  canGenerate,
  settings,
  configured,
  onBeforeGenerate,
  onAnalysisSaved,
}: UseClassroomSummaryOptions) {
  const normalizedId = classroomId ?? null;
  const [state, setState] = useState<ScopedSummaryState>(() =>
    emptyState(normalizedId),
  );

  const abortRef = useRef<AbortController | null>(null);
  const runIdRef = useRef(0);
  const pendingTemplateRef = useRef<SummaryTemplateSelection | undefined>(
    undefined,
  );
  const onBeforeGenerateRef = useRef(onBeforeGenerate);
  const onAnalysisSavedRef = useRef(onAnalysisSaved);

  useEffect(() => {
    onBeforeGenerateRef.current = onBeforeGenerate;
    onAnalysisSavedRef.current = onAnalysisSaved;
  }, [onBeforeGenerate, onAnalysisSaved]);

  const hasKey = hasConfiguredSummaryKey(settings, configured);
  const active =
    state.classroomId === normalizedId ? state : emptyState(normalizedId);

  const stop = useCallback(() => {
    runIdRef.current += 1;
    if (abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
    }
    setState((prev) => ({
      ...prev,
      generating: false,
    }));
  }, []);

  useEffect(() => {
    return () => {
      runIdRef.current += 1;
      pendingTemplateRef.current = undefined;
      if (abortRef.current) {
        abortRef.current.abort();
        abortRef.current = null;
      }
      setState((prev) =>
        prev.classroomId === null &&
        !prev.generating &&
        prev.error === null &&
        !prev.missingKeyPrompt &&
        prev.progress.characters === 0 &&
        !prev.progress.thinking
          ? prev
          : emptyState(null),
      );
    };
  }, [normalizedId]);

  useEffect(() => {
    if (
      typeof window === "undefined" ||
      typeof window.addEventListener !== "function"
    ) {
      return;
    }
    const syncPendingTemplate = () => {
      if (pendingTemplateRef.current === undefined) return;
      pendingTemplateRef.current =
        typeof localStorage !== "undefined"
          ? readActiveSummaryTemplateSelection(localStorage)
          : undefined;
    };
    const onStorage = (event: StorageEvent) => {
      if (!event.key || event.key === SUMMARY_TEMPLATES_STORAGE_KEY) {
        syncPendingTemplate();
      }
    };
    window.addEventListener(
      SUMMARY_TEMPLATES_CHANGED_EVENT,
      syncPendingTemplate,
    );
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener(
        SUMMARY_TEMPLATES_CHANGED_EVENT,
        syncPendingTemplate,
      );
      window.removeEventListener("storage", onStorage);
    };
  }, []);

  const start = useCallback(
    async (
      settingsOverride?: SummarySettingsInput,
      templateSelection?: SummaryTemplateSelection,
    ) => {
      const effectiveSettings = settingsOverride ?? settings;
      const effectiveTemplate =
        templateSelection ?? pendingTemplateRef.current;
      const effectiveHasKey = hasConfiguredSummaryKey(
        effectiveSettings,
        configured,
      );
      if (!normalizedId || !canGenerate || active.generating) return;
      if (!effectiveHasKey) {
        pendingTemplateRef.current = effectiveTemplate;
        setState({
          classroomId: normalizedId,
          generating: false,
          progress: EMPTY_PROGRESS,
          error: null,
          missingKeyPrompt: true,
        });
        return;
      }
      pendingTemplateRef.current = undefined;

    setState({
      classroomId: normalizedId,
      generating: true,
      progress: EMPTY_PROGRESS,
      error: null,
      missingKeyPrompt: false,
    });

    const runId = ++runIdRef.current;
    const controller = new AbortController();
    abortRef.current = controller;

    try {
      if (onBeforeGenerateRef.current) {
        let flushed: boolean | void;
        try {
          flushed = await onBeforeGenerateRef.current();
        } catch (flushErr) {
          if (
            controller.signal.aborted ||
            runId !== runIdRef.current ||
            isAbortError(flushErr)
          ) {
            return;
          }
          setState((prev) =>
            prev.classroomId === normalizedId
              ? {
                  ...prev,
                  error: buildNotesSyncBlockedError(flushErr),
                }
              : prev,
          );
          return;
        }
        if (controller.signal.aborted || runId !== runIdRef.current) return;
        if (flushed === false) {
          setState((prev) =>
            prev.classroomId === normalizedId
              ? {
                  ...prev,
                  error: buildNotesSyncBlockedError(),
                }
              : prev,
          );
          return;
        }
      }

      const analysis = await summarizeClassroom({
        classroomId: normalizedId,
        settings: effectiveSettings,
        ...(effectiveTemplate?.customTemplate
          ? { customTemplate: effectiveTemplate.customTemplate }
          : effectiveTemplate?.templateId
            ? { templateId: effectiveTemplate.templateId }
            : {}),
        signal: controller.signal,
        onProgress: (event) => {
          if (controller.signal.aborted || runId !== runIdRef.current) return;
          setState((prev) => {
            if (prev.classroomId !== normalizedId) return prev;
            return {
              ...prev,
              progress: {
                characters: prev.progress.characters + event.characters,
                thinking: event.thinking,
                stage: event.stage ?? prev.progress.stage,
                chunkIndex: event.chunkIndex ?? prev.progress.chunkIndex,
                chunkTotal: event.chunkTotal ?? prev.progress.chunkTotal,
              },
            };
          });
        },
      });
      if (controller.signal.aborted || runId !== runIdRef.current) return;
      onAnalysisSavedRef.current(analysis);
    } catch (err) {
      if (
        controller.signal.aborted ||
        runId !== runIdRef.current ||
        isAbortError(err)
      ) {
        return;
      }
      setState((prev) =>
        prev.classroomId === normalizedId
          ? {
              ...prev,
              error: toRecoveryError(err, "生成课堂总结失败，请重试。"),
            }
          : prev,
      );
    } finally {
      if (runId === runIdRef.current) {
        abortRef.current = null;
        setState((prev) =>
          prev.classroomId === normalizedId
            ? { ...prev, generating: false }
            : prev,
        );
      }
    }
    },
    [normalizedId, canGenerate, active.generating, configured, settings],
  );

  return {
    generating: active.generating,
    progress: active.progress,
    error: active.error,
    missingKeyPrompt: active.missingKeyPrompt && !hasKey,
    hasKey,
    start,
    stop,
    clearError: () =>
      setState((prev) =>
        prev.classroomId === normalizedId ? { ...prev, error: null } : prev,
      ),
    clearMissingKeyPrompt: () => {
      pendingTemplateRef.current = undefined;
      setState((prev) =>
        prev.classroomId === normalizedId
          ? { ...prev, missingKeyPrompt: false }
          : prev,
      );
    },
  };
}
