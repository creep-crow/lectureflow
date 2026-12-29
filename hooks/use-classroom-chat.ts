"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { ChatMessage } from "@/lib/classroom-types";
import { toRecoveryError, type RecoveryError } from "@/lib/classroom-client";
import {
  hasConfiguredSummaryKey,
  isAbortError,
  type SummarySettingsInput,
} from "@/lib/summary-client";
import {
  clearClassroomChat,
  fetchClassroomChat,
  sendClassroomChatMessage,
} from "@/lib/chat-client";
import { NOTES_SYNC_BLOCKED_CODE } from "./use-classroom-summary";

type ScopedChatState = {
  classroomId: string | null;
  messages: ChatMessage[];
  loadingHistory: boolean;
  historyError: RecoveryError | null;
  sending: boolean;
  clearing: boolean;
  pendingQuestion: string | null;
  streamingContent: string;
  thinking: boolean;
  error: RecoveryError | null;
  missingKeyPrompt: boolean;
};

function emptyChatState(classroomId: string | null): ScopedChatState {
  return {
    classroomId,
    messages: [],
    loadingHistory: false,
    historyError: null,
    sending: false,
    clearing: false,
    pendingQuestion: null,
    streamingContent: "",
    thinking: false,
    error: null,
    missingKeyPrompt: false,
  };
}

function buildChatNotesSyncBlockedError(err?: unknown): RecoveryError {
  const detail =
    err !== undefined
      ? toRecoveryError(err, "个人笔记同步失败。").message.trim()
      : "";
  return {
    code: NOTES_SYNC_BLOCKED_CODE,
    message: detail
      ? `未能同步个人笔记（${detail}），已取消本次问答。请先在“我的笔记”中解决冲突或重新保存后再提问。`
      : "未能同步个人笔记，已取消本次问答。请先在“我的笔记”中解决冲突或重新保存后再提问。",
  };
}

export type ChatSendOutcome = "sent" | "failed" | "aborted";

export interface UseClassroomChatOptions {
  classroomId: string | null | undefined;
  canChat: boolean;
  settings: SummarySettingsInput;
  configured: { deepseek: boolean };
  onBeforeSend?: () => Promise<boolean | void> | boolean | void;
}

export function useClassroomChat({
  classroomId,
  canChat,
  settings,
  configured,
  onBeforeSend,
}: UseClassroomChatOptions) {
  const normalizedId = classroomId ?? null;
  const [state, setState] = useState<ScopedChatState>(() =>
    emptyChatState(normalizedId),
  );

  const historyAbortRef = useRef<AbortController | null>(null);
  const sendAbortRef = useRef<AbortController | null>(null);
  const clearAbortRef = useRef<AbortController | null>(null);
  const historyRunIdRef = useRef(0);
  const runIdRef = useRef(0);
  const clearRunIdRef = useRef(0);
  const sendingRef = useRef(false);
  const clearingRef = useRef(false);
  const onBeforeSendRef = useRef(onBeforeSend);

  useEffect(() => {
    onBeforeSendRef.current = onBeforeSend;
  }, [onBeforeSend]);

  const hasKey = hasConfiguredSummaryKey(settings, configured);
  const active =
    state.classroomId === normalizedId ? state : emptyChatState(normalizedId);

  const reloadHistory = useCallback(async () => {
    if (!normalizedId) {
      setState(emptyChatState(null));
      return;
    }

    if (historyAbortRef.current) {
      historyAbortRef.current.abort();
      historyAbortRef.current = null;
    }

    const historyRunId = ++historyRunIdRef.current;
    const controller = new AbortController();
    historyAbortRef.current = controller;

    setState((prev) =>
      prev.classroomId === normalizedId
        ? { ...prev, loadingHistory: true, historyError: null }
        : { ...emptyChatState(normalizedId), loadingHistory: true },
    );

    try {
      const messages = await fetchClassroomChat(normalizedId, {
        signal: controller.signal,
      });
      if (
        controller.signal.aborted ||
        historyRunId !== historyRunIdRef.current
      ) {
        return;
      }
      setState((prev) =>
        prev.classroomId === normalizedId
          ? {
              ...prev,
              messages,
              loadingHistory: false,
              historyError: null,
            }
          : prev,
      );
    } catch (err) {
      if (
        controller.signal.aborted ||
        historyRunId !== historyRunIdRef.current ||
        isAbortError(err)
      ) {
        return;
      }
      setState((prev) =>
        prev.classroomId === normalizedId
          ? {
              ...prev,
              loadingHistory: false,
              historyError: toRecoveryError(err, "加载课堂对话记录失败。"),
            }
          : prev,
      );
    } finally {
      if (historyRunId === historyRunIdRef.current) {
        historyAbortRef.current = null;
      }
    }
  }, [normalizedId]);

  // Load persisted chat history whenever classroomId changes.
  useEffect(() => {
    if (!normalizedId) {
      setState(emptyChatState(null));
    } else {
      setState({
        ...emptyChatState(normalizedId),
        loadingHistory: true,
      });
      void reloadHistory();
    }

    return () => {
      historyRunIdRef.current += 1;
      if (historyAbortRef.current) {
        historyAbortRef.current.abort();
        historyAbortRef.current = null;
      }
      runIdRef.current += 1;
      clearRunIdRef.current += 1;
      sendingRef.current = false;
      clearingRef.current = false;
      if (sendAbortRef.current) {
        sendAbortRef.current.abort();
        sendAbortRef.current = null;
      }
      if (clearAbortRef.current) {
        clearAbortRef.current.abort();
        clearAbortRef.current = null;
      }
    };
  }, [normalizedId, reloadHistory]);

  const stop = useCallback(() => {
    runIdRef.current += 1;
    sendingRef.current = false;
    if (sendAbortRef.current) {
      sendAbortRef.current.abort();
      sendAbortRef.current = null;
    }
    setState((prev) =>
      prev.classroomId === normalizedId
        ? {
            ...prev,
            sending: false,
            pendingQuestion: null,
            streamingContent: "",
            thinking: false,
          }
        : prev,
    );
  }, [normalizedId]);

  const send = useCallback(
    async (
      rawQuestion: string,
      settingsOverride?: SummarySettingsInput,
    ): Promise<ChatSendOutcome> => {
      const question = rawQuestion.trim();
      if (
        !normalizedId ||
        !canChat ||
        !question ||
        active.sending ||
        active.clearing ||
        sendingRef.current ||
        clearingRef.current
      ) {
        return "aborted";
      }
      const effectiveSettings = settingsOverride ?? settings;
      const effectiveHasKey = hasConfiguredSummaryKey(
        effectiveSettings,
        configured,
      );
      if (!effectiveHasKey) {
        setState((prev) =>
          prev.classroomId === normalizedId
            ? {
                ...prev,
                error: null,
                missingKeyPrompt: true,
              }
            : prev,
        );
        return "failed";
      }

      const runId = ++runIdRef.current;
      const controller = new AbortController();
      sendAbortRef.current = controller;
      sendingRef.current = true;

      setState((prev) =>
        prev.classroomId === normalizedId
          ? {
              ...prev,
              sending: true,
              pendingQuestion: question,
              streamingContent: "",
              thinking: false,
              error: null,
              missingKeyPrompt: false,
            }
          : prev,
      );

      try {
        if (onBeforeSendRef.current) {
          let flushed: boolean | void;
          try {
            flushed = await onBeforeSendRef.current();
          } catch (flushErr) {
            if (
              controller.signal.aborted ||
              runId !== runIdRef.current ||
              isAbortError(flushErr)
            ) {
              return "aborted";
            }
            setState((prev) =>
              prev.classroomId === normalizedId
                ? {
                    ...prev,
                    sending: false,
                    pendingQuestion: null,
                    streamingContent: "",
                    thinking: false,
                    error: buildChatNotesSyncBlockedError(flushErr),
                  }
                : prev,
            );
            return "failed";
          }
          if (controller.signal.aborted || runId !== runIdRef.current) {
            return "aborted";
          }
          if (flushed === false) {
            setState((prev) =>
              prev.classroomId === normalizedId
                ? {
                    ...prev,
                    sending: false,
                    pendingQuestion: null,
                    streamingContent: "",
                    thinking: false,
                    error: buildChatNotesSyncBlockedError(),
                  }
                : prev,
            );
            return "failed";
          }
        }

        const result = await sendClassroomChatMessage({
          classroomId: normalizedId,
          question,
          settings: effectiveSettings,
          signal: controller.signal,
          onProgress: (event) => {
            if (controller.signal.aborted || runId !== runIdRef.current) return;
            setState((prev) => {
              if (prev.classroomId !== normalizedId) return prev;
              const nextContent = event.delta
                ? prev.streamingContent + event.delta
                : prev.streamingContent;
              if (
                prev.thinking === event.thinking &&
                nextContent === prev.streamingContent
              ) {
                return prev;
              }
              return {
                ...prev,
                thinking: event.thinking,
                streamingContent: nextContent,
              };
            });
          },
        });

        if (controller.signal.aborted || runId !== runIdRef.current) {
          return "aborted";
        }

        setState((prev) => {
          if (prev.classroomId !== normalizedId) return prev;
          const existingIds = new Set(prev.messages.map((m) => m.id));
          const appended = [...prev.messages];
          if (!existingIds.has(result.userMessage.id)) {
            appended.push(result.userMessage);
          }
          if (!existingIds.has(result.assistantMessage.id)) {
            appended.push(result.assistantMessage);
          }
          return {
            ...prev,
            messages: appended,
            historyError: null,
            sending: false,
            pendingQuestion: null,
            streamingContent: "",
            thinking: false,
            error: null,
          };
        });
        return "sent";
      } catch (err) {
        if (
          controller.signal.aborted ||
          runId !== runIdRef.current ||
          isAbortError(err)
        ) {
          return "aborted";
        }
        setState((prev) =>
          prev.classroomId === normalizedId
            ? {
                ...prev,
                sending: false,
                pendingQuestion: null,
                streamingContent: "",
                thinking: false,
                error: toRecoveryError(err, "AI 问答失败，请重试。"),
              }
            : prev,
        );
        return "failed";
      } finally {
        if (runId === runIdRef.current) {
          sendAbortRef.current = null;
          sendingRef.current = false;
        }
      }
    },
    [normalizedId, canChat, active.sending, active.clearing, settings, configured],
  );

  const clear = useCallback(async () => {
    if (
      !normalizedId ||
      active.sending ||
      active.clearing ||
      sendingRef.current ||
      clearingRef.current
    ) {
      return;
    }
    const clearRunId = ++clearRunIdRef.current;
    const controller = new AbortController();
    clearAbortRef.current = controller;
    clearingRef.current = true;
    setState((prev) =>
      prev.classroomId === normalizedId
        ? { ...prev, clearing: true, error: null }
        : prev,
    );
    try {
      await clearClassroomChat(normalizedId, { signal: controller.signal });
      if (controller.signal.aborted || clearRunId !== clearRunIdRef.current) {
        return;
      }
      setState((prev) =>
        prev.classroomId === normalizedId
          ? {
              ...prev,
              messages: [],
              historyError: null,
              clearing: false,
              pendingQuestion: null,
              streamingContent: "",
              thinking: false,
              error: null,
            }
          : prev,
      );
    } catch (err) {
      if (
        controller.signal.aborted ||
        clearRunId !== clearRunIdRef.current ||
        isAbortError(err)
      ) {
        return;
      }
      setState((prev) =>
        prev.classroomId === normalizedId
          ? {
              ...prev,
              clearing: false,
              error: toRecoveryError(err, "清空对话记录失败，请重试。"),
            }
          : prev,
      );
    } finally {
      if (clearRunId === clearRunIdRef.current) {
        clearAbortRef.current = null;
        clearingRef.current = false;
      }
    }
  }, [normalizedId, active.sending, active.clearing]);

  return {
    messages: active.messages,
    loadingHistory: active.loadingHistory,
    historyError: active.historyError,
    sending: active.sending,
    clearing: active.clearing,
    pendingQuestion: active.pendingQuestion,
    streamingContent: active.streamingContent,
    thinking: active.thinking,
    error: active.error,
    missingKeyPrompt: active.missingKeyPrompt && !hasKey,
    hasKey,
    send,
    stop,
    clear,
    reloadHistory,
    clearError: () =>
      setState((prev) =>
        prev.classroomId === normalizedId ? { ...prev, error: null } : prev,
      ),
  };
}
