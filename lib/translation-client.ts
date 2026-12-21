import { ApiError, api, type UpstreamErrorCategory } from "./classroom-client";
import {
  readEventStream,
  type TranslationProgress,
} from "./translation-stream";

function isLocalStreamReauthTarget(path: string): boolean {
  if (!path.startsWith("/") || path.startsWith("//")) return false;
  if (typeof location === "undefined") return false;
  return (
    location.protocol === "http:" &&
    (location.hostname === "127.0.0.1" || location.hostname === "localhost")
  );
}

function parseUpstreamCategory(
  value: unknown,
): UpstreamErrorCategory | undefined {
  return value === "permanent" ||
    value === "rate_limit" ||
    value === "transient"
    ? value
    : undefined;
}

function parseUpstreamStatus(value: unknown): number | undefined {
  return typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 100 &&
    value <= 599
    ? value
    : undefined;
}

export async function translationApi<T>(
  path: string,
  options: RequestInit,
  streaming: boolean,
  progress: (event: TranslationProgress) => void,
): Promise<T> {
  if (!streaming) return api<T>(path, options);
  const performFetch = async (): Promise<Response> => {
    try {
      return await fetch(path, {
        ...options,
        credentials: options.credentials ?? "same-origin",
        headers: { "Content-Type": "application/json", ...options.headers },
        signal: options.signal
          ? AbortSignal.any([options.signal, AbortSignal.timeout(180000)])
          : AbortSignal.timeout(180000),
      });
    } catch {
      throw new ApiError(0, "流式连接失败，请检查网络后重试。");
    }
  };
  let response = await performFetch();
  if (response.status === 401 && isLocalStreamReauthTarget(path)) {
    const authRes = await fetch("/signin-with-chatgpt?return_to=%2F", {
      method: "GET",
      credentials: "same-origin",
      cache: "no-store",
      signal: AbortSignal.timeout(15000),
    }).catch(() => null);
    if (
      authRes &&
      (authRes.ok || (authRes.status >= 300 && authRes.status < 400))
    ) {
      response = await performFetch();
    }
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
