import {
  API_TIMEOUT_MESSAGE,
  ApiError,
  createStreamApiError,
  fetchApiResponse,
  isTimeoutAbortSignal,
} from "./classroom-client";
import type { Analysis } from "./classroom-types";
import { translationKeys } from "./connection-preferences";
import {
  usesDefaultTranslationKey,
  type TranslationProtocol,
} from "./translation-config";
import {
  readJsonResultStream,
  type TranslationProgress,
} from "./translation-stream";
import type {
  BuiltInSummaryTemplateId,
  CustomSummaryTemplateInput,
} from "./summary-templates";

const SUMMARY_TIMEOUT_MS = 600000;

export type SummarySettingsInput = {
  deepseekKey: string;
  translationKeys: string[];
  translationUrl: string;
  translationProtocol: TranslationProtocol;
  translationModel: string;
  translationThinking: boolean;
  translationThinkingControl: boolean;
};

export function hasConfiguredSummaryKey(
  settings: Pick<
    SummarySettingsInput,
    "deepseekKey" | "translationKeys" | "translationUrl" | "translationProtocol"
  >,
  configured: { deepseek: boolean },
): boolean {
  if (translationKeys(settings).length > 0) return true;
  if (!configured.deepseek) return false;
  try {
    return usesDefaultTranslationKey(
      settings.translationProtocol,
      settings.translationUrl,
    );
  } catch {
    return false;
  }
}

function createAbortError(): Error {
  const err = new Error("已取消生成课堂总结。");
  err.name = "AbortError";
  return err;
}

function createSummaryAbortError(
  signal: AbortSignal | null | undefined,
): Error {
  return isTimeoutAbortSignal(signal)
    ? new ApiError(0, API_TIMEOUT_MESSAGE)
    : createAbortError();
}

export function isAbortError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === "AbortError" || error.name === "CanceledError")
  );
}

export interface SummarizeClassroomOptions {
  classroomId: string;
  settings: SummarySettingsInput;
  requestId?: string;
  templateId?: BuiltInSummaryTemplateId;
  customTemplate?: CustomSummaryTemplateInput;
  signal?: AbortSignal;
  timeoutMs?: number;
  onProgress?: (event: TranslationProgress) => void;
  fetchImpl?: typeof fetch;
}

export async function summarizeClassroom({
  classroomId,
  settings,
  requestId,
  templateId,
  customTemplate,
  signal,
  timeoutMs,
  onProgress,
  fetchImpl = fetch,
}: SummarizeClassroomOptions): Promise<Analysis> {
  if (signal?.aborted) throw createSummaryAbortError(signal);

  const path = `/api/classrooms/${encodeURIComponent(classroomId)}/summarize`;
  const key = translationKeys(settings)[0];
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(key ? { "x-translation-key": key } : {}),
  };
  const payload = JSON.stringify({
    requestId: requestId ?? crypto.randomUUID(),
    protocol: settings.translationProtocol,
    baseUrl: settings.translationUrl,
    model: settings.translationModel,
    stream: true,
    thinking: settings.translationThinking,
    thinkingControl: settings.translationThinkingControl,
    ...(customTemplate
      ? { customTemplate }
      : templateId
        ? { templateId }
        : {}),
  });

  const attempt = await fetchApiResponse(path, {
    method: "POST",
    headers,
    body: payload,
    signal,
    timeoutMs,
    defaultTimeoutMs: SUMMARY_TIMEOUT_MS,
    fetchImpl,
    networkErrorMessage: "总结连接失败，请检查网络后重试。",
    httpErrorMessage: (status) => `生成课堂总结失败（${status}），请重试。`,
    createAbortError: createSummaryAbortError,
    isAbortError,
  });

  try {
    const { response, signal: composedSignal, didTimeout } = attempt;

    if (!response.headers.get("content-type")?.includes("text/event-stream")) {
      let data: { analysis?: Analysis } | null = null;
      try {
        data = (await response.json()) as { analysis?: Analysis } | null;
      } catch (error) {
        if (signal?.aborted) {
          throw createSummaryAbortError(signal);
        }
        if (didTimeout() || (error as Error)?.name === "TimeoutError") {
          throw new ApiError(0, API_TIMEOUT_MESSAGE);
        }
        if (isAbortError(error)) {
          throw createAbortError();
        }
      }
      if (data?.analysis) return data.analysis;
      throw new ApiError(502, "总结接口未返回有效内容，请重试。");
    }

    let analysis: Analysis | undefined;
    try {
      const result = await readJsonResultStream<{ analysis?: Analysis }>(
        response,
        {
          signal: composedSignal,
          onProgress,
          onError: (event) => {
            throw createStreamApiError(event, "生成课堂总结失败，请重试。");
          },
        },
      );
      analysis = result?.analysis;
    } catch (error) {
      if (signal?.aborted) {
        throw createSummaryAbortError(signal);
      }
      if (error instanceof ApiError) {
        throw error;
      }
      if (didTimeout() || (error as Error)?.name === "TimeoutError") {
        throw new ApiError(0, API_TIMEOUT_MESSAGE);
      }
      if (isAbortError(error)) {
        throw createAbortError();
      }
      throw new ApiError(502, "生成课堂总结中断，请重试。");
    }

    if (signal?.aborted) throw createSummaryAbortError(signal);
    if (didTimeout()) throw new ApiError(0, API_TIMEOUT_MESSAGE);
    if (!analysis) {
      throw new ApiError(502, "生成课堂总结提前结束，请重试。");
    }
    return analysis;
  } finally {
    attempt.cleanup();
  }
}
