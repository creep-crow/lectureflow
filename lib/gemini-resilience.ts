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

export type DiarizedTranscriptTurn = {
  text: string;
  speaker?: string;
};

const DIARIZED_SPEAKER_ID_RE = /^[a-zA-Z0-9_-]{1,32}$/;

function canonicalizeDiarizedSpeaker(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const numbered = /^(?:speaker[\s_-]*|s)(\d{1,3})$/i.exec(trimmed);
  if (numbered) {
    const num = Number.parseInt(numbered[1], 10);
    if (Number.isFinite(num) && num >= 1 && num <= 99) {
      return `speaker_${num}`;
    }
  }
  const bareNum = /^(\d{1,2})$/.exec(trimmed);
  if (bareNum) {
    const num = Number.parseInt(bareNum[1], 10);
    if (Number.isFinite(num) && num >= 1 && num <= 99) {
      return `speaker_${num}`;
    }
  }
  if (DIARIZED_SPEAKER_ID_RE.test(trimmed)) {
    return trimmed;
  }
  return undefined;
}

function mergeAdjacentSameSpeakerTurns(
  turns: DiarizedTranscriptTurn[],
): DiarizedTranscriptTurn[] {
  const merged: DiarizedTranscriptTurn[] = [];
  for (const turn of turns) {
    const text = turn.text.replace(/\s+/g, " ").trim();
    if (!text) continue;
    const prev = merged.at(-1);
    if (prev && (prev.speaker ?? "") === (turn.speaker ?? "")) {
      prev.text = `${prev.text} ${text}`;
    } else {
      merged.push(turn.speaker ? { speaker: turn.speaker, text } : { text });
    }
  }
  return merged;
}

function tryParseJsonTurns(raw: string): DiarizedTranscriptTurn[] | null {
  const stripped = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  if (!stripped.startsWith("{") && !stripped.startsWith("[")) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripped);
  } catch {
    return null;
  }
  const list = Array.isArray(parsed)
    ? parsed
    : parsed &&
        typeof parsed === "object" &&
        Array.isArray((parsed as { turns?: unknown }).turns)
      ? ((parsed as { turns: unknown[] }).turns as unknown[])
      : null;
  if (!list) return null;
  const turns: DiarizedTranscriptTurn[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const rec = item as { speaker?: unknown; text?: unknown };
    if (typeof rec.text !== "string") continue;
    const text = rec.text.replace(/\s+/g, " ").trim();
    if (!text) continue;
    const speaker = canonicalizeDiarizedSpeaker(rec.speaker);
    turns.push(speaker ? { speaker, text } : { text });
  }
  return mergeAdjacentSameSpeakerTurns(turns);
}

const LABELED_LINE_RE =
  /^\s*(?:\[?(?:Speaker[\s_-]*(\d{1,2})|S(\d{1,2}))\]?)\s*[:：-]\s*(.+)$/i;

function tryParseLabeledLines(raw: string): DiarizedTranscriptTurn[] | null {
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (!lines.length) return null;
  const turns: DiarizedTranscriptTurn[] = [];
  let matchedAny = false;
  for (const line of lines) {
    const m = LABELED_LINE_RE.exec(line);
    if (m) {
      matchedAny = true;
      const num = Number.parseInt(m[1] || m[2], 10);
      const speaker =
        Number.isFinite(num) && num >= 1 && num <= 99
          ? `speaker_${num}`
          : undefined;
      const text = m[3].trim();
      if (text) {
        turns.push(speaker ? { speaker, text } : { text });
      }
    } else if (matchedAny && turns.length > 0) {
      turns[turns.length - 1].text = `${turns[turns.length - 1].text} ${line}`;
    } else {
      return null;
    }
  }
  return matchedAny ? mergeAdjacentSameSpeakerTurns(turns) : null;
}

export function parseDiarizedTranscribeText(rawText: string): {
  text: string;
  turns: DiarizedTranscriptTurn[];
} {
  const trimmed = rawText.trim();
  if (!trimmed) {
    return { text: "", turns: [] };
  }
  const fromJson = tryParseJsonTurns(trimmed);
  if (fromJson !== null) {
    return {
      text: fromJson.map((t) => t.text).join(" ").trim(),
      turns: fromJson,
    };
  }
  const fromLines = tryParseLabeledLines(trimmed);
  if (fromLines !== null) {
    return {
      text: fromLines.map((t) => t.text).join(" ").trim(),
      turns: fromLines,
    };
  }
  return {
    text: trimmed,
    turns: [{ text: trimmed }],
  };
}
