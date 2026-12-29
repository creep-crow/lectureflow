import { type ApiRequestInit, api } from "./classroom-client";
import { executeSseJsonRequest } from "./streaming-client";
import type { TranslationProgress } from "./translation-stream";

const STREAM_TIMEOUT_MS = 180000;

export async function translationApi<T>(
  path: string,
  options: ApiRequestInit,
  streaming: boolean,
  progress: (event: TranslationProgress) => void,
): Promise<T> {
  if (!streaming) return api<T>(path, options);
  return executeSseJsonRequest<T>({
    path,
    request: {
      ...options,
      defaultTimeoutMs: STREAM_TIMEOUT_MS,
      networkErrorMessage: "流式连接失败，请检查网络后重试。",
      httpErrorMessage: "流式翻译请求失败。",
    },
    onProgress: progress,
    nonStreamErrorMessage: "接口未返回流式内容，请关闭流式开关后重试。",
    streamErrorMessage: "流式翻译失败。",
    streamInterruptedMessage: "流式翻译中断，原文已保留，请重试。",
    streamEndedEarlyMessage: "流式翻译提前结束，原文已保留，请重试。",
  });
}
