import {
  API_TIMEOUT_MESSAGE,
  ApiError,
  api,
  createStreamApiError,
  fetchApiResponse,
  isTimeoutAbortSignal,
} from "./classroom-client";
import type { ChatMessage } from "./classroom-types";
import { translationKeys } from "./connection-preferences";
import {
  isAbortError,
  type SummarySettingsInput,
} from "./summary-client";
import {
  readJsonResultStream,
  type TranslationProgress,
} from "./translation-stream";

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

function createChatAbortError(
  signal: AbortSignal | null | undefined,
): Error {
  if (isTimeoutAbortSignal(signal)) {
    return new ApiError(0, API_TIMEOUT_MESSAGE);
  }
  const err = new Error("已取消本次 AI 问答。");
  err.name = "AbortError";
  return err;
}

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
  const key = translationKeys(settings)[0];
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(key ? { "x-translation-key": key } : {}),
  };
  const payload = JSON.stringify({
    question: question.trim(),
    requestId: requestId ?? crypto.randomUUID(),
    protocol: settings.translationProtocol,
    baseUrl: settings.translationUrl,
    model: settings.translationModel,
    stream: true,
    thinking: settings.translationThinking,
    thinkingControl: settings.translationThinkingControl,
  });

  const attempt = await fetchApiResponse(path, {
    method: "POST",
    headers,
    body: payload,
    signal,
    timeoutMs,
    defaultTimeoutMs: CHAT_TIMEOUT_MS,
    fetchImpl,
    networkErrorMessage: "AI 问答连接失败，请检查网络后重试。",
    httpErrorMessage: (status) => `AI 问答请求失败（${status}），请重试。`,
    createAbortError: createChatAbortError,
    isAbortError,
  });

  try {
    const { response, signal: composedSignal, didTimeout } = attempt;

    if (!response.headers.get("content-type")?.includes("text/event-stream")) {
      let data: Partial<ChatTurnResult> | null = null;
      try {
        data = (await response.json()) as Partial<ChatTurnResult> | null;
      } catch (error) {
        if (signal?.aborted) throw createChatAbortError(signal);
        if (didTimeout() || (error as Error)?.name === "TimeoutError") {
          throw new ApiError(0, API_TIMEOUT_MESSAGE);
        }
        if (isAbortError(error)) {
          throw createChatAbortError(null);
        }
      }
      if (data?.userMessage && data?.assistantMessage) {
        return {
          userMessage: data.userMessage,
          assistantMessage: data.assistantMessage,
          contextMeta: data.contextMeta,
        };
      }
      throw new ApiError(502, "问答接口未返回有效内容，请重试。");
    }

    let result: Partial<ChatTurnResult> | undefined;
    try {
      result = await readJsonResultStream<Partial<ChatTurnResult>>(response, {
        signal: composedSignal,
        onProgress: (event) => {
          onProgress?.(event);
          if (event.delta) {
            onDelta?.(event.delta);
          }
        },
        onError: (event) => {
          throw createStreamApiError(event, "AI 问答失败，请重试。");
        },
      });
    } catch (error) {
      if (signal?.aborted) throw createChatAbortError(signal);
      if (error instanceof ApiError) throw error;
      if (didTimeout() || (error as Error)?.name === "TimeoutError") {
        throw new ApiError(0, API_TIMEOUT_MESSAGE);
      }
      if (isAbortError(error)) {
        throw createChatAbortError(null);
      }
      throw new ApiError(502, "AI 问答连接中断，请重试。");
    }

    if (signal?.aborted) throw createChatAbortError(signal);
    if (didTimeout()) throw new ApiError(0, API_TIMEOUT_MESSAGE);
    if (!result?.userMessage || !result?.assistantMessage) {
      throw new ApiError(502, "AI 问答提前结束，请重试。");
    }
    return {
      userMessage: result.userMessage,
      assistantMessage: result.assistantMessage,
      contextMeta: result.contextMeta,
    };
  } finally {
    attempt.cleanup();
  }
}
