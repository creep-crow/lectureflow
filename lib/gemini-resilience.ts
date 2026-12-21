export type TranscribeCandidate = {
  finishReason?: string;
  finishMessage?: string;
  content?: {
    parts?: { text?: string; audioTranscription?: { text?: string } }[];
  };
};

export type TranscribeApiResponse = {
  promptFeedback?: {
    blockReason?: string;
    blockReasonMessage?: string;
  };
  candidates?: TranscribeCandidate[];
  usageMetadata?: unknown;
};

export type ParsedTranscribeResult =
  | { ok: true; text: string }
  | {
      ok: false;
      status: number;
      message: string;
      reason: string;
      retryable: boolean;
    };

const BLOCKED_FINISH_REASONS = new Set([
  "SAFETY",
  "RECITATION",
  "PROHIBITED_CONTENT",
  "BLOCKLIST",
  "SPII",
  "IMAGE_SAFETY",
  "LANGUAGE",
]);

export function parseTranscribeResponse(
  data: TranscribeApiResponse | null | undefined,
): ParsedTranscribeResult {
  const blockReason = data?.promptFeedback?.blockReason;
  if (blockReason && blockReason !== "BLOCK_REASON_UNSPECIFIED") {
    return {
      ok: false,
      status: 422,
      reason: blockReason,
      retryable: false,
      message: `音频转写请求被安全策略拦截（${blockReason}），已跳过该片段。`,
    };
  }

  const result = data?.candidates?.[0];
  if (!result) {
    return {
      ok: false,
      status: 502,
      reason: "NO_CANDIDATE",
      retryable: true,
      message: "音频未能完整转写，请重试。",
    };
  }

  const finishReason = result.finishReason;
  if (finishReason === "MAX_TOKENS") {
    return {
      ok: false,
      status: 502,
      reason: "MAX_TOKENS",
      retryable: true,
      message: "音频未能完整转写，请重试。",
    };
  }

  if (finishReason && BLOCKED_FINISH_REASONS.has(finishReason)) {
    return {
      ok: false,
      status: 422,
      reason: finishReason,
      retryable: false,
      message: `音频转写被内容策略拦截（${finishReason}），已跳过该片段。`,
    };
  }

  const parts = result.content?.parts;
  const transcript = (parts || [])
    .map((p) => p.audioTranscription?.text)
    .filter(Boolean)
    .join(" ") ||
    (parts || [])
      .map((p) => p.text)
      .filter(Boolean)
      .join(" ");

  if (finishReason && finishReason !== "STOP") {
    return {
      ok: false,
      status: 502,
      reason: finishReason,
      retryable: true,
      message: `音频转写异常中止（${finishReason}），请重试。`,
    };
  }

  // Distinguish normal silence (finishReason === "STOP" or explicit empty text part)
  // from malformed/empty error states with neither finishReason nor content parts.
  if (!finishReason && (!parts || parts.length === 0)) {
    return {
      ok: false,
      status: 502,
      reason: "EMPTY_RESPONSE",
      retryable: true,
      message: "音频转写返回空结果，请重试。",
    };
  }

  return { ok: true, text: transcript.trim() };
}
