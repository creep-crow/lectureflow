import {
  ApiError,
  type ApiRequestInit,
  api,
  isLocalOrigin,
  isSameOriginPath,
  parseUpstreamCategory,
  parseUpstreamStatus,
  refreshLocalSession,
} from "./classroom-client";
import {
  readEventStream,
  type TranslationProgress,
} from "./translation-stream";

const STREAM_TIMEOUT_MS = 180000;

export async function translationApi<T>(
  path: string,
  options: ApiRequestInit,
  streaming: boolean,
  progress: (event: TranslationProgress) => void,
): Promise<T> {
  if (!streaming) return api<T>(path, options);
  const { timeoutMs: rawTimeoutMs, ...fetchOptions } = options;
  const streamTimeoutMs =
    typeof rawTimeoutMs === "number" &&
    Number.isFinite(rawTimeoutMs) &&
    rawTimeoutMs > 0
      ? rawTimeoutMs
      : STREAM_TIMEOUT_MS;
  const performFetch = async (): Promise<Response> => {
    try {
      return await fetch(path, {
        ...fetchOptions,
        credentials: fetchOptions.credentials ?? "same-origin",
        headers: {
          "Content-Type": "application/json",
          ...fetchOptions.headers,
        },
        signal: fetchOptions.signal
          ? AbortSignal.any([
              fetchOptions.signal,
              AbortSignal.timeout(streamTimeoutMs),
            ])
          : AbortSignal.timeout(streamTimeoutMs),
      });
    } catch {
      throw new ApiError(0, "流式连接失败，请检查网络后重试。");
    }
  };
  let response = await performFetch();
  if (
    response.status === 401 &&
    isSameOriginPath(path) &&
    isLocalOrigin() &&
    (await refreshLocalSession())
  ) {
    response = await performFetch();
  }
  if (!response.ok) {
    const body: unknown = await response.json().catch(() => null);
    const record =
      body && typeof body === "object"
        ? (body as Record<string, unknown>)
        : undefined;
    const message =
      typeof record?.error === "string" ? record.error : "流式翻译请求失败。";
    throw new ApiError(response.status, message, {
      retryAfter: response.headers.get("retry-after") || undefined,
      upstreamCategory: parseUpstreamCategory(record?.upstreamCategory),
      upstreamStatus: parseUpstreamStatus(record?.upstreamStatus),
    });
  }
  if (!response.headers.get("content-type")?.includes("text/event-stream"))
    throw new ApiError(502, "接口未返回流式内容，请关闭流式开关后重试。");
  let result: T | undefined;
  try {
    await readEventStream(response, (raw) => {
      const event = JSON.parse(raw);
      if (event.type === "error")
        throw new ApiError(event.status || 502, event.error || "流式翻译失败。", {
          retryAfter:
            typeof event.retryAfter === "string" ? event.retryAfter : undefined,
          upstreamCategory: parseUpstreamCategory(event.upstreamCategory),
          upstreamStatus: parseUpstreamStatus(event.upstreamStatus),
        });
      if (event.type === "result") result = event.data;
      if (
        event.type === "progress" &&
        Number.isFinite(event.characters) &&
        event.characters >= 0
      )
        progress(event);
    });
  } catch (error) {
    throw error instanceof ApiError
      ? error
      : new ApiError(502, "流式翻译中断，原文已保留，请重试。");
  }
  if (result === undefined)
    throw new ApiError(502, "流式翻译提前结束，原文已保留，请重试。");
  return result;
}
