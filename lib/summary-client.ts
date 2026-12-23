import {
  ApiError,
  isLocalOrigin,
  isSameOriginPath,
  parseUpstreamCategory,
  parseUpstreamStatus,
  refreshLocalSession,
} from "./classroom-client";
import type { Analysis } from "./classroom-types";
import { translationKeys } from "./connection-preferences";
import {
  usesDefaultTranslationKey,
  type TranslationProtocol,
} from "./translation-config";
import {
  readEventStream,
  type TranslationProgress,
} from "./translation-stream";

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
  signal?: AbortSignal;
  onProgress?: (event: TranslationProgress) => void;
  fetchImpl?: typeof fetch;
}

export async function summarizeClassroom({
  classroomId,
  settings,
  requestId,
  signal,
  onProgress,
  fetchImpl = fetch,
}: SummarizeClassroomOptions): Promise<Analysis> {
  if (signal?.aborted) throw createAbortError();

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
  });

  const performFetch = async (): Promise<Response> => {
    if (signal?.aborted) throw createAbortError();
    try {
      return await fetchImpl(path, {
        method: "POST",
        credentials: "same-origin",
        headers,
        body: payload,
        signal: signal
          ? AbortSignal.any([signal, AbortSignal.timeout(600000)])
          : AbortSignal.timeout(600000),
      });
    } catch (error) {
      if (signal?.aborted || isAbortError(error)) {
        throw createAbortError();
      }
      throw new ApiError(0, "总结连接失败，请检查网络后重试。");
    }
  };

  let response = await performFetch();
  if (
    response.status === 401 &&
    isSameOriginPath(path) &&
    isLocalOrigin() &&
    (await refreshLocalSession(fetchImpl))
  ) {
    response = await performFetch();
  }

  if (!response.ok) {
    const data: unknown = await response.json().catch(() => null);
    const record =
      data && typeof data === "object"
        ? (data as Record<string, unknown>)
        : undefined;
    const message =
      typeof record?.error === "string"
        ? record.error
        : `生成课堂总结失败（${response.status}），请重试。`;
    throw new ApiError(response.status, message, {
      retryAfter: response.headers.get("retry-after") || undefined,
      upstreamCategory: parseUpstreamCategory(record?.upstreamCategory),
      upstreamStatus: parseUpstreamStatus(record?.upstreamStatus),
    });
  }

  if (!response.headers.get("content-type")?.includes("text/event-stream")) {
    const data = (await response.json().catch(() => null)) as {
      analysis?: Analysis;
    } | null;
    if (data?.analysis) return data.analysis;
    throw new ApiError(502, "总结接口未返回有效内容，请重试。");
  }

  let analysis: Analysis | undefined;
  try {
    await readEventStream(response, (raw) => {
      if (signal?.aborted) throw createAbortError();
      const event = JSON.parse(raw) as {
        type?: string;
        status?: number;
        error?: string;
        retryAfter?: unknown;
        upstreamCategory?: unknown;
        upstreamStatus?: unknown;
        data?: { analysis?: Analysis };
        characters?: number;
        thinking?: boolean;
        stage?: "single" | "chunk" | "synthesize";
        chunkIndex?: number;
        chunkTotal?: number;
      };
      if (event.type === "error") {
        throw new ApiError(
          event.status || 502,
          event.error || "生成课堂总结失败，请重试。",
          {
            retryAfter:
              typeof event.retryAfter === "string"
                ? event.retryAfter
                : undefined,
            upstreamCategory: parseUpstreamCategory(event.upstreamCategory),
            upstreamStatus: parseUpstreamStatus(event.upstreamStatus),
          },
        );
      }
      if (event.type === "result" && event.data?.analysis) {
        analysis = event.data.analysis;
      }
      if (
        event.type === "progress" &&
        typeof event.characters === "number" &&
        Number.isFinite(event.characters) &&
        event.characters >= 0
      ) {
        onProgress?.({
          type: "progress",
          characters: event.characters,
          thinking: Boolean(event.thinking),
          ...(event.stage ? { stage: event.stage } : {}),
          ...(typeof event.chunkIndex === "number"
            ? { chunkIndex: event.chunkIndex }
            : {}),
          ...(typeof event.chunkTotal === "number"
            ? { chunkTotal: event.chunkTotal }
            : {}),
        });
      }
    });
  } catch (error) {
    if (signal?.aborted || isAbortError(error)) {
      throw createAbortError();
    }
    throw error instanceof ApiError
      ? error
      : new ApiError(502, "生成课堂总结中断，请重试。");
  }

  if (signal?.aborted) throw createAbortError();
  if (!analysis) {
    throw new ApiError(502, "生成课堂总结提前结束，请重试。");
  }
  return analysis;
}
