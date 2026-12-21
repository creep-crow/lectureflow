import { db, HttpError } from "./server";
import {
  toNonNegativeInt,
  type ProviderUsageInput,
  type UsageEndpoint,
  type UsageProvider,
} from "./provider-usage";

export interface ProviderUsageRow {
  id: string;
  classroom_id: string | null;
  owner: string;
  endpoint: UsageEndpoint;
  provider: UsageProvider;
  model: string;
  prompt_tokens: number | null;
  completion_tokens: number | null;
  total_tokens: number | null;
  reasoning_tokens: number | null;
  audio_tokens: number | null;
  latency_ms: number | null;
  created_at: string;
}

export interface ClassroomUsageBreakdown {
  endpoint: string;
  provider: string;
  model: string;
  request_count: number;
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  reasoning_tokens: number;
  audio_tokens: number;
  avg_latency_ms: number | null;
}

export interface ClassroomUsageSummary {
  classroomId: string;
  totals: {
    request_count: number;
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
    reasoning_tokens: number;
    audio_tokens: number;
  };
  byEndpoint: ClassroomUsageBreakdown[];
  events: ProviderUsageRow[];
}

/**
 * Best-effort persistence of normalized provider usage into D1.
 * Never throws so telemetry persistence cannot block or fail live AI responses.
 */
export async function recordProviderUsage(
  input: ProviderUsageInput,
): Promise<boolean> {
  try {
    const d1 = db();
    let classroomId: string | null = input.classroomId ?? null;
    if (classroomId) {
      const owned = await d1
        .prepare("SELECT 1 AS ok FROM classrooms WHERE id=? AND owner=?")
        .bind(classroomId, input.owner)
        .first<{ ok: number }>();
      if (!owned) classroomId = null;
    }
    const id = crypto.randomUUID();
    const createdAt = input.createdAt ?? new Date().toISOString();
    const latencyMs = toNonNegativeInt(input.latencyMs);
    await d1
      .prepare(
        `INSERT INTO provider_usage (
          id, classroom_id, owner, endpoint, provider, model,
          prompt_tokens, completion_tokens, total_tokens,
          reasoning_tokens, audio_tokens, latency_ms, created_at
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .bind(
        id,
        classroomId,
        input.owner,
        input.endpoint,
        input.provider,
        input.model,
        toNonNegativeInt(input.usage.promptTokens),
        toNonNegativeInt(input.usage.completionTokens),
        toNonNegativeInt(input.usage.totalTokens),
        toNonNegativeInt(input.usage.reasoningTokens),
        toNonNegativeInt(input.usage.audioTokens),
        latencyMs,
        createdAt,
      )
      .run();
    return true;
  } catch {
    return false;
  }
}

export async function queryClassroomUsage(
  owner: string,
  classroomId: string,
  limit = 200,
): Promise<ClassroomUsageSummary> {
  const d1 = db();
  const owned = await d1
    .prepare(
      "SELECT 1 AS ok FROM classrooms WHERE id=? AND owner=? AND deleted_at IS NULL",
    )
    .bind(classroomId, owner)
    .first<{ ok: number }>();
  if (!owned) throw new HttpError(404, "未找到课堂。");

  const totalsRow = await d1
    .prepare(
      `SELECT
        COUNT(*) AS request_count,
        COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens,
        COALESCE(SUM(completion_tokens), 0) AS completion_tokens,
        COALESCE(SUM(total_tokens), 0) AS total_tokens,
        COALESCE(SUM(reasoning_tokens), 0) AS reasoning_tokens,
        COALESCE(SUM(audio_tokens), 0) AS audio_tokens
      FROM provider_usage
      WHERE classroom_id=? AND owner=?`,
    )
    .bind(classroomId, owner)
    .first<ClassroomUsageSummary["totals"]>();

  const breakdownRows = await d1
    .prepare(
      `SELECT
        endpoint,
        provider,
        model,
        COUNT(*) AS request_count,
        COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens,
        COALESCE(SUM(completion_tokens), 0) AS completion_tokens,
        COALESCE(SUM(total_tokens), 0) AS total_tokens,
        COALESCE(SUM(reasoning_tokens), 0) AS reasoning_tokens,
        COALESCE(SUM(audio_tokens), 0) AS audio_tokens,
        CAST(ROUND(AVG(latency_ms)) AS INTEGER) AS avg_latency_ms
      FROM provider_usage
      WHERE classroom_id=? AND owner=?
      GROUP BY endpoint, provider, model
      ORDER BY endpoint ASC, model ASC`,
    )
    .bind(classroomId, owner)
    .all<ClassroomUsageBreakdown>();

  const eventRows = await d1
    .prepare(
      `SELECT
        id, classroom_id, owner, endpoint, provider, model,
        prompt_tokens, completion_tokens, total_tokens,
        reasoning_tokens, audio_tokens, latency_ms, created_at
      FROM provider_usage
      WHERE classroom_id=? AND owner=?
      ORDER BY created_at DESC, rowid DESC
      LIMIT ?`,
    )
    .bind(classroomId, owner, Math.max(1, Math.min(limit, 500)))
    .all<ProviderUsageRow>();

  return {
    classroomId,
    totals: totalsRow ?? {
      request_count: 0,
      prompt_tokens: 0,
      completion_tokens: 0,
      total_tokens: 0,
      reasoning_tokens: 0,
      audio_tokens: 0,
    },
    byEndpoint: breakdownRows.results,
    events: eventRows.results,
  };
}
