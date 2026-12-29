import { api } from "./classroom-client";
import type { ChatMessage } from "./classroom-types";
import { buildStreamingAiRequest } from "./streaming-ai-request";
import {
  createScopedAbortError,
  executeSseJsonRequest,
  isAbortError,
} from "./streaming-client";
import type { SummarySettingsInput } from "./summary-client";
import type { TranslationProgress } from "./translation-stream";

const CHAT_TIMEOUT_MS = 300000;

export interface ChatTurnResult {
  userMessage: ChatMessage;
  assistantMessage: ChatMessage;
  contextMeta?: {
    truncated: boolean;
    selectedSegments: number;
    totalSegments: number;
  };
}

const createChatAbortError = createScopedAbortError("已取消本次 AI 问答。");

export async function fetchClassroomChat(
  classroomId: string,
  options?: { signal?: AbortSignal },
): Promise<ChatMessage[]> {
  const path = `/api/classrooms/${encodeURIComponent(classroomId)}/chat`;
  const data = await api<{ messages?: ChatMessage[] }>(path, {
    method: "GET",
    signal: options?.signal,
  });
  return Array.isArray(data?.messages) ? data.messages : [];
}

export async function clearClassroomChat(
  classroomId: string,
  options?: { signal?: AbortSignal },
): Promise<{ deleted: number }> {
  const path = `/api/classrooms/${encodeURIComponent(classroomId)}/chat`;
  const data = await api<{ deleted?: number }>(path, {
    method: "DELETE",
    signal: options?.signal,
  });
  return { deleted: Number(data?.deleted ?? 0) };
}

export interface SendClassroomChatOptions {
  classroomId: string;
  question: string;
  settings: SummarySettingsInput;
  requestId?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  onProgress?: (event: TranslationProgress) => void;
  onDelta?: (delta: string) => void;
  fetchImpl?: typeof fetch;
}

export async function sendClassroomChatMessage({
  classroomId,
  question,
  settings,
  requestId,
  signal,
  timeoutMs,
  onProgress,
  onDelta,
  fetchImpl = fetch,
}: SendClassroomChatOptions): Promise<ChatTurnResult> {
  if (signal?.aborted) throw createChatAbortError(signal);

  const path = `/api/classrooms/${encodeURIComponent(classroomId)}/chat`;
  const { headers, body } = buildStreamingAiRequest(settings, {
    requestId,
    body: { question: question.trim() },
  });

  return executeSseJsonRequest<Partial<ChatTurnResult>, ChatTurnResult>({
    path,
    request: {
      method: "POST",
      headers,
      body,
      signal,
      timeoutMs,
      defaultTimeoutMs: CHAT_TIMEOUT_MS,
      fetchImpl,
      networkErrorMessage: "AI 问答连接失败，请检查网络后重试。",
      httpErrorMessage: (status) => `AI 问答请求失败（${status}），请重试。`,
      createAbortError: createChatAbortError,
      isAbortError,
    },
    onProgress: (event) => {
      onProgress?.(event);
      if (event.delta) {
        onDelta?.(event.delta);
      }
    },
    jsonFallbackErrorMessage: "问答接口未返回有效内容，请重试。",
    streamErrorMessage: "AI 问答失败，请重试。",
    streamInterruptedMessage: "AI 问答连接中断，请重试。",
    streamEndedEarlyMessage: "AI 问答提前结束，请重试。",
    parseResult: (data) =>
      data?.userMessage && data?.assistantMessage
        ? {
            userMessage: data.userMessage,
            assistantMessage: data.assistantMessage,
            contextMeta: data.contextMeta,
          }
        : undefined,
  });
}
