export type UsageEndpoint =
  | "translate_draft"
  | "translate_refine"
  | "summarize"
  | "chat"
  | "gemini_transcribe"
  | "gemini_live";

export type UsageProvider = "deepseek" | "openai" | "gemini";

export interface NormalizedTokenUsage {
  promptTokens: number | null;
  completionTokens: number | null;
  totalTokens: number | null;
  reasoningTokens: number | null;
  audioTokens: number | null;
}

export interface ProviderUsageInput {
  owner: string;
  classroomId?: string | null;
  endpoint: UsageEndpoint;
  provider: UsageProvider;
  model: string;
  usage: NormalizedTokenUsage;
  latencyMs?: number | null;
  createdAt?: string;
}

export function emptyTokenUsage(): NormalizedTokenUsage {
  return {
    promptTokens: null,
    completionTokens: null,
    totalTokens: null,
    reasoningTokens: null,
    audioTokens: null,
  };
}

export function toNonNegativeInt(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return null;
  }
  return Math.round(value);
}

export function hasAnyTokenUsage(usage: NormalizedTokenUsage): boolean {
  return (
    usage.promptTokens !== null ||
    usage.completionTokens !== null ||
    usage.totalTokens !== null ||
    usage.reasoningTokens !== null ||
    usage.audioTokens !== null
  );
}

function addNullable(a: number | null, b: number | null): number | null {
  if (a === null && b === null) return null;
  return (a ?? 0) + (b ?? 0);
}

export function mergeTokenUsage(
  a: NormalizedTokenUsage,
  b: NormalizedTokenUsage,
): NormalizedTokenUsage {
  return {
    promptTokens: addNullable(a.promptTokens, b.promptTokens),
    completionTokens: addNullable(a.completionTokens, b.completionTokens),
    totalTokens: addNullable(a.totalTokens, b.totalTokens),
    reasoningTokens: addNullable(a.reasoningTokens, b.reasoningTokens),
    audioTokens: addNullable(a.audioTokens, b.audioTokens),
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

/**
 * Extracts normalized token usage from OpenAI/DeepSeek completion JSON or SSE
 * payloads. Missing or malformed usage fields degrade gracefully to null.
 */
export function extractOpenAiUsage(data: unknown): NormalizedTokenUsage {
  const root = asRecord(data);
  if (!root) return emptyTokenUsage();
  const raw = asRecord(root.usage) ?? root;
  const promptTokens = toNonNegativeInt(raw.prompt_tokens);
  const completionTokens = toNonNegativeInt(raw.completion_tokens);
  const totalTokens = toNonNegativeInt(raw.total_tokens);
  const completionDetails = asRecord(raw.completion_tokens_details);
  const reasoningTokens =
    toNonNegativeInt(completionDetails?.reasoning_tokens) ??
    toNonNegativeInt(raw.reasoning_tokens);
  return {
    promptTokens,
    completionTokens,
    totalTokens,
    reasoningTokens,
    audioTokens: null,
  };
}

function sumAudioModalityTokens(details: unknown): number | null {
  if (!Array.isArray(details)) return null;
  let total = 0;
  let found = false;
  for (const item of details) {
    const entry = asRecord(item);
    if (!entry) continue;
    const modality =
      typeof entry.modality === "string" ? entry.modality.toUpperCase() : "";
    if (modality !== "AUDIO") continue;
    const count = toNonNegativeInt(entry.tokenCount);
    if (count !== null) {
      total += count;
      found = true;
    }
  }
  return found ? total : null;
}

/**
 * Extracts normalized token usage from Gemini REST or Live API usageMetadata
 * payloads. Missing or malformed fields degrade gracefully to null.
 */
export function extractGeminiUsage(metadata: unknown): NormalizedTokenUsage {
  const raw = asRecord(metadata);
  if (!raw) return emptyTokenUsage();
  const promptTokens = toNonNegativeInt(raw.promptTokenCount);
  const completionTokens =
    toNonNegativeInt(raw.candidatesTokenCount) ??
    toNonNegativeInt(raw.responseTokenCount);
  const totalTokens = toNonNegativeInt(raw.totalTokenCount);
  const reasoningTokens = toNonNegativeInt(raw.thoughtsTokenCount);
  const promptAudio = sumAudioModalityTokens(raw.promptTokensDetails);
  const responseAudio =
    sumAudioModalityTokens(raw.candidatesTokensDetails) ??
    sumAudioModalityTokens(raw.responseTokensDetails);
  const audioTokens = addNullable(promptAudio, responseAudio);
  return {
    promptTokens,
    completionTokens,
    totalTokens,
    reasoningTokens,
    audioTokens,
  };
}
