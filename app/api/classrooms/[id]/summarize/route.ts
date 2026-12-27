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
import { TRANSLATION_MODEL } from "@/lib/classroom-types";
import { modelId, translationFields } from "@/lib/translation-config";
import { translationConnection } from "@/lib/translation-provider";
import { translationStreamResponse } from "@/lib/translation-stream-response";
import type { TranslationProgress } from "@/lib/translation-stream";
import {
  readClassroomTranscriptForSummary,
  saveAnalysis,
} from "@/lib/classroom-store";
import { generateClassroomSummary } from "@/lib/summary-generator";
import { summaryTemplateRequestFields } from "@/lib/summary-templates";
import { scheduleProviderUsage } from "@/lib/usage-store";

const summarizeSchema = z
  .object({
    requestId: identifier.optional(),
    model: modelId.default(TRANSLATION_MODEL),
    ...translationFields,
    ...summaryTemplateRequestFields,
  })
  .strict()
  .refine(
    (value) => !(value.templateId && value.customTemplate),
    "不能同时指定内置模板和自定义模板。",
  );

export const POST = (
  req: Request,
  ctx: { params: Promise<{ id: string }> },
) =>
  handle(async () => {
    sameOrigin(req);
    const owner = user(req);
    const id = identifier.parse((await ctx.params).id);
    const input = summarizeSchema.parse(await body(req));
    const connection = translationConnection(req, input);
    const { classroom, segments } = await readClassroomTranscriptForSummary(
      owner,
      id,
    );
    if (!segments.length) {
      throw new HttpError(
        400,
        "当前课堂还没有已保存的转写内容，无法生成总结。",
      );
    }
    const requestId = input.requestId ?? crypto.randomUUID();
    const run = async (
      progress?: (event: TranslationProgress) => void,
      signal?: AbortSignal,
    ) => {
      const startedAt = Date.now();
      const generated = await generateClassroomSummary({
        classroom,
        segments,
        connection,
        protocol: input.protocol,
        model: input.model,
        stream: input.stream,
        thinking: input.thinking,
        thinkingControl: input.thinkingControl,
        ...(input.templateId ? { templateId: input.templateId } : {}),
        ...(input.customTemplate
          ? { customTemplate: input.customTemplate }
          : {}),
        progress,
        signal,
      });
      if (signal?.aborted) {
        const err = new Error("已取消生成课堂总结。");
        err.name = "AbortError";
        throw err;
      }
      if (!generated.content.trim()) {
        throw new HttpError(
          502,
          "总结接口返回的内容为空，请检查模型设置后重试。",
        );
      }
      const analysis = await saveAnalysis(
        owner,
        id,
        requestId,
        generated.title,
        generated.content,
      );
      scheduleProviderUsage({
        owner,
        classroomId: id,
        endpoint: "summarize",
        provider: input.protocol,
        model: input.model,
        usage: generated.usage,
        latencyMs: Date.now() - startedAt,
      });
      return { analysis };
    };
    return input.stream
      ? translationStreamResponse(run, "生成课堂总结未完成，请重试。")
      : json(await run());
  });
