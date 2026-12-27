import { z } from "zod";
import {
  body,
  handle,
  HttpError,
  identifier,
  json,
  sameOrigin,
  user,
} from "@/lib/server";
import { modelId } from "@/lib/translation-config";
import { queryClassroomUsage, recordProviderUsage } from "@/lib/usage-store";

const nullableTokenCount = z.number().int().min(0).max(100_000_000).nullable();

const usageIngestSchema = z
  .object({
    classroomId: identifier.optional(),
    endpoint: z
      .enum([
        "translate_draft",
        "translate_refine",
        "summarize",
        "chat",
        "gemini_transcribe",
        "gemini_live",
      ])
      .default("gemini_live"),
    provider: z.enum(["deepseek", "openai", "gemini"]).default("gemini"),
    model: modelId,
    promptTokens: nullableTokenCount.optional().default(null),
    completionTokens: nullableTokenCount.optional().default(null),
    totalTokens: nullableTokenCount.optional().default(null),
    reasoningTokens: nullableTokenCount.optional().default(null),
    audioTokens: nullableTokenCount.optional().default(null),
    latencyMs: z.number().int().min(0).max(86_400_000).nullish(),
  })
  .strict();

export const POST = (req: Request) =>
  handle(async () => {
    sameOrigin(req);
    const owner = user(req);
    const input = usageIngestSchema.parse(await body(req, 16000));
    const recorded = await recordProviderUsage({
      owner,
      classroomId: input.classroomId,
      endpoint: input.endpoint,
      provider: input.provider,
      model: input.model,
      usage: {
        promptTokens: input.promptTokens,
        completionTokens: input.completionTokens,
        totalTokens: input.totalTokens,
        reasoningTokens: input.reasoningTokens,
        audioTokens: input.audioTokens,
      },
      latencyMs: input.latencyMs ?? null,
    });
    return json({ recorded });
  });

export const GET = (req: Request) =>
  handle(async () => {
    const owner = user(req);
    const url = new URL(req.url);
    const classroomId = url.searchParams.get("classroomId");
    const parsedId = identifier.safeParse(classroomId);
    if (!parsedId.success) {
      throw new HttpError(400, "请提供有效的 classroomId。");
    }
    const rawLimit = url.searchParams.get("limit");
    const limit = rawLimit ? Number(rawLimit) : 200;
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
      throw new HttpError(400, "limit 参数无效。");
    }
    return json(await queryClassroomUsage(owner, parsedId.data, limit));
  });
