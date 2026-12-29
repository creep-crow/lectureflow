import {
  API_TIMEOUT_MESSAGE,
  ApiError,
  type FetchApiResponseOptions,
  createCallerAbortError,
  createStreamApiError,
  fetchApiResponse,
  isTimeoutAbortSignal,
} from "./classroom-client";
import { translationKeys } from "./connection-preferences";
import type { TranslationProtocol } from "./translation-config";
import {
  readJsonResultStream,
  type TranslationProgress,
} from "./translation-stream";

export type StreamingAiSettings = {
  deepseekKey: string;
  translationKeys: string[];
  translationUrl: string;
  translationProtocol: TranslationProtocol;
  translationModel: string;
  translationThinking: boolean;
  translationThinkingControl: boolean;
};

export function isAbortError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === "AbortError" || error.name === "CanceledError")
  );
}

export function createScopedAbortError(
  message: string,
): (signal: AbortSignal | null | undefined) => Error {
  return (signal) => {
    if (isTimeoutAbortSignal(signal)) {
      return new ApiError(0, API_TIMEOUT_MESSAGE);
    }
    const err = new Error(message);
    err.name = "AbortError";
    return err;
  };
}

export function buildStreamingAiRequest(
  settings: StreamingAiSettings,
  options?: {
    requestId?: string;
    body?: Record<string, unknown>;
  },
): {
  headers: Record<string, string>;
  body: string;
} {
  const key = translationKeys(settings)[0];
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(key ? { "x-translation-key": key } : {}),
  };
  const body = JSON.stringify({
    ...(options?.body ?? {}),
    requestId: options?.requestId ?? crypto.randomUUID(),
    protocol: settings.translationProtocol,
    baseUrl: settings.translationUrl,
    model: settings.translationModel,
    stream: true,
    thinking: settings.translationThinking,
    thinkingControl: settings.translationThinkingControl,
  });
  return { headers, body };
}

export type ExecuteSseJsonRequestOptions<TRaw, TResult = TRaw> = {
  path: string;
  request: FetchApiResponseOptions;
  onProgress?: (event: TranslationProgress) => void;
  streamErrorMessage: string;
  streamInterruptedMessage: string;
  streamEndedEarlyMessage: string;
  jsonFallbackErrorMessage?: string;
  nonStreamErrorMessage?: string;
  parseResult?: (raw: TRaw | null | undefined) => TResult | undefined;
};

export async function executeSseJsonRequest<TRaw, TResult = TRaw>({
  path,
  request,
  onProgress,
  streamErrorMessage,
  streamInterruptedMessage,
  streamEndedEarlyMessage,
  jsonFallbackErrorMessage,
  nonStreamErrorMessage,
  parseResult,
}: ExecuteSseJsonRequestOptions<TRaw, TResult>): Promise<TResult> {
  const callerSignal = request.signal;
  const makeAbortError = request.createAbortError ?? createCallerAbortError;
  const checkAbortError = request.isAbortError;

  const attempt = await fetchApiResponse(path, request);

  try {
    const { response, signal: composedSignal, didTimeout } = attempt;

    if (!response.headers.get("content-type")?.includes("text/event-stream")) {
      if (jsonFallbackErrorMessage === undefined) {
        throw new ApiError(
          502,
          nonStreamErrorMessage ?? streamInterruptedMessage,
        );
      }
      let data: TRaw | null = null;
      try {
        data = (await response.json()) as TRaw | null;
      } catch (error) {
        if (callerSignal?.aborted) throw makeAbortError(callerSignal);
        if (didTimeout() || (error as Error)?.name === "TimeoutError") {
          throw new ApiError(0, API_TIMEOUT_MESSAGE);
        }
        if (checkAbortError?.(error)) {
          throw makeAbortError(null);
        }
      }
      const parsed = parseResult
        ? parseResult(data)
        : (data as unknown as TResult | undefined);
      if (parsed !== undefined) {
        return parsed;
      }
      throw new ApiError(502, jsonFallbackErrorMessage);
    }

    let rawResult: TRaw | undefined;
    try {
      rawResult = await readJsonResultStream<TRaw>(response, {
        signal: composedSignal,
        onProgress,
        onError: (event) => {
          throw createStreamApiError(event, streamErrorMessage);
        },
      });
    } catch (error) {
      if (callerSignal?.aborted) throw makeAbortError(callerSignal);
      if (error instanceof ApiError) throw error;
      if (didTimeout() || (error as Error)?.name === "TimeoutError") {
        throw new ApiError(0, API_TIMEOUT_MESSAGE);
      }
      if (checkAbortError?.(error)) {
        throw makeAbortError(null);
      }
      throw new ApiError(502, streamInterruptedMessage);
    }

    if (callerSignal?.aborted) throw makeAbortError(callerSignal);
    if (didTimeout()) throw new ApiError(0, API_TIMEOUT_MESSAGE);

    const parsed = parseResult
      ? parseResult(rawResult)
      : (rawResult as unknown as TResult | undefined);
    if (parsed === undefined) {
      throw new ApiError(502, streamEndedEarlyMessage);
    }
    return parsed;
  } finally {
    attempt.cleanup();
  }
}
