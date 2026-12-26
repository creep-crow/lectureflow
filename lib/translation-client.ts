import {
  API_TIMEOUT_MESSAGE,
  ApiError,
  type ApiRequestInit,
  api,
  createCallerAbortError,
  createStreamApiError,
  fetchApiResponse,
} from "./classroom-client";
import {
  readJsonResultStream,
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
  const attempt = await fetchApiResponse(path, {
    ...options,
    defaultTimeoutMs: STREAM_TIMEOUT_MS,
    networkErrorMessage: "流式连接失败，请检查网络后重试。",
    httpErrorMessage: "流式翻译请求失败。",
  });
  try {
    const { response, signal, didTimeout } = attempt;
    if (!response.headers.get("content-type")?.includes("text/event-stream"))
      throw new ApiError(502, "接口未返回流式内容，请关闭流式开关后重试。");
    let result: T | undefined;
    try {
      result = await readJsonResultStream<T>(response, {
        signal,
        onProgress: progress,
        onError: (event) => {
          throw createStreamApiError(event, "流式翻译失败。");
        },
      });
    } catch (error) {
      if (options.signal?.aborted) {
        throw createCallerAbortError(options.signal);
      }
      if (error instanceof ApiError) throw error;
      if (didTimeout() || (error as Error)?.name === "TimeoutError") {
        throw new ApiError(0, API_TIMEOUT_MESSAGE);
      }
      throw new ApiError(502, "流式翻译中断，原文已保留，请重试。");
    }
    if (options.signal?.aborted) {
      throw createCallerAbortError(options.signal);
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
