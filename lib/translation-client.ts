import {
  API_TIMEOUT_MESSAGE,
  ApiError,
  type ApiRequestInit,
  api,
  composeFetchSignal,
  createCallerAbortError,
  isLocalOrigin,
  isSameOriginPath,
  parseUpstreamCategory,
  parseUpstreamStatus,
  refreshLocalSession,
  resolveTimeoutMs,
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
  const streamTimeoutMs = resolveTimeoutMs(rawTimeoutMs, STREAM_TIMEOUT_MS);
  type StreamFetchAttempt = {
    response: Response;
    signal: AbortSignal;
    didTimeout: () => boolean;
    cleanup: () => void;
  };
  const performFetch = async (): Promise<StreamFetchAttempt> => {
    if (fetchOptions.signal?.aborted) {
      throw createCallerAbortError(fetchOptions.signal);
    }
    const { signal, didTimeout, cleanup } = composeFetchSignal(
      fetchOptions.signal,
      streamTimeoutMs,
    );
    try {
      const response = await fetch(path, {
        ...fetchOptions,
        credentials: fetchOptions.credentials ?? "same-origin",
        headers: {
          "Content-Type": "application/json",
          ...fetchOptions.headers,
        },
        signal,
      });
      return { response, signal, didTimeout, cleanup };
    } catch (e) {
      cleanup();
      if (fetchOptions.signal?.aborted) {
        throw createCallerAbortError(fetchOptions.signal);
      }
      throw new ApiError(
        0,
        didTimeout() || (e as Error)?.name === "TimeoutError"
          ? API_TIMEOUT_MESSAGE
          : "流式连接失败，请检查网络后重试。",
      );
    }
  };
  let attempt = await performFetch();
  try {
    if (
      attempt.response.status === 401 &&
      isSameOriginPath(path) &&
      isLocalOrigin() &&
      (await refreshLocalSession())
    ) {
      attempt.cleanup();
      attempt = await performFetch();
    }
    if (fetchOptions.signal?.aborted) {
      throw createCallerAbortError(fetchOptions.signal);
    }
    const { response, signal, didTimeout } = attempt;
    if (didTimeout()) {
      throw new ApiError(0, API_TIMEOUT_MESSAGE);
    }
    if (!response.ok) {
      let body: unknown = null;
      try {
        body = await response.json();
      } catch (e) {
        if (fetchOptions.signal?.aborted) {
          throw createCallerAbortError(fetchOptions.signal);
        }
        if (didTimeout() || (e as Error)?.name === "TimeoutError") {
          throw new ApiError(0, API_TIMEOUT_MESSAGE);
        }
      }
      const record =
        body && typeof body === "object"
          ? (body as Record<string, unknown>)
          : undefined;
      const message =
        typeof record?.error === "string"
          ? record.error
          : "流式翻译请求失败。";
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
      await readEventStream(
        response,
        (raw) => {
          const event = JSON.parse(raw);
          if (event.type === "error")
            throw new ApiError(
              event.status || 502,
              event.error || "流式翻译失败。",
              {
                retryAfter:
                  typeof event.retryAfter === "string"
                    ? event.retryAfter
                    : undefined,
                upstreamCategory: parseUpstreamCategory(event.upstreamCategory),
                upstreamStatus: parseUpstreamStatus(event.upstreamStatus),
              },
            );
          if (event.type === "result") result = event.data;
          if (
            event.type === "progress" &&
            Number.isFinite(event.characters) &&
            event.characters >= 0
          )
            progress(event);
        },
        signal,
      );
    } catch (error) {
      if (fetchOptions.signal?.aborted) {
        throw createCallerAbortError(fetchOptions.signal);
      }
      if (error instanceof ApiError) throw error;
      if (didTimeout() || (error as Error)?.name === "TimeoutError") {
        throw new ApiError(0, API_TIMEOUT_MESSAGE);
      }
      throw new ApiError(502, "流式翻译中断，原文已保留，请重试。");
    }
    if (fetchOptions.signal?.aborted) {
      throw createCallerAbortError(fetchOptions.signal);
    }
    if (didTimeout()) {
      throw new ApiError(0, API_TIMEOUT_MESSAGE);
    }
    if (result === undefined)
      throw new ApiError(502, "流式翻译提前结束，原文已保留，请重试。");
    return result;
  } finally {
    attempt.cleanup();
  }
}
