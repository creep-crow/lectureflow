import { db, HttpError } from "./server";
import { getExecutionContext } from "./execution-context";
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
    const id = crypto.randomUUID();
    const createdAt = input.createdAt ?? new Date().toISOString();
    const latencyMs = toNonNegativeInt(input.latencyMs);
    const classroomId = input.classroomId ?? null;
    await d1
      .prepare(
        `INSERT INTO provider_usage (
          id, classroom_id, owner, endpoint, provider, model,
          prompt_tokens, completion_tokens, total_tokens,
          reasoning_tokens, audio_tokens, latency_ms, created_at
        ) VALUES (
          ?,
          CASE WHEN ? IS NULL THEN NULL ELSE (SELECT id FROM classrooms WHERE id=? AND owner=?) END,
          ?,?,?,?,?,?,?,?,?,?,?
        )`,
      )
      .bind(
        id,
        classroomId,
        classroomId,
        input.owner,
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

/**
 * Schedules best-effort provider usage persistence via Cloudflare waitUntil
 * when an ExecutionContext is active, or runs the promise directly otherwise.
 */
export function scheduleProviderUsage(input: ProviderUsageInput): void {
  const task = recordProviderUsage(input).catch(() => false);
  const ctx = getExecutionContext();
  if (ctx) {
    try {
      ctx.waitUntil(task);
    } catch {
      // Ignore waitUntil registration errors so telemetry cannot disrupt live responses.
    }
  }
}

export async function queryClassroomUsage(
  owner: string,
  classroomId: string,
  limit = 200,
): Promise<ClassroomUsageSummary> {
  const d1 = db();
  const ownedStmt = d1
    .prepare(
      "SELECT 1 AS ok FROM classrooms WHERE id=? AND owner=? AND deleted_at IS NULL",
    )
    .bind(classroomId, owner);

  const breakdownStmt = d1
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
      WHERE owner=? AND classroom_id=?
      GROUP BY endpoint, provider, model
      ORDER BY endpoint ASC, model ASC`,
    )
    .bind(owner, classroomId);

  const eventStmt = d1
    .prepare(
      `SELECT
        id, classroom_id, owner, endpoint, provider, model,
        prompt_tokens, completion_tokens, total_tokens,
        reasoning_tokens, audio_tokens, latency_ms, created_at
      FROM provider_usage
      WHERE owner=? AND classroom_id=?
      ORDER BY created_at DESC, rowid DESC
      LIMIT ?`,
    )
    .bind(owner, classroomId, Math.max(1, Math.min(limit, 500)));

  const [ownedResult, breakdownResult, eventResult] = await d1.batch([
    ownedStmt,
    breakdownStmt,
    eventStmt,
  ]);

  if (!ownedResult.results[0]) {
    throw new HttpError(404, "未找到课堂。");
  }

  const byEndpoint = breakdownResult.results as ClassroomUsageBreakdown[];
  const events = eventResult.results as ProviderUsageRow[];
  const totals = {
    request_count: 0,
    prompt_tokens: 0,
    completion_tokens: 0,
    total_tokens: 0,
    reasoning_tokens: 0,
    audio_tokens: 0,
  };
  for (const row of byEndpoint) {
    totals.request_count += Number(row.request_count) || 0;
    totals.prompt_tokens += Number(row.prompt_tokens) || 0;
    totals.completion_tokens += Number(row.completion_tokens) || 0;
    totals.total_tokens += Number(row.total_tokens) || 0;
    totals.reasoning_tokens += Number(row.reasoning_tokens) || 0;
    totals.audio_tokens += Number(row.audio_tokens) || 0;
  }

  return {
    classroomId,
    totals,
    byEndpoint,
    events,
  };
}
