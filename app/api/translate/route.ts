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
import {
  translationFields,
  translationContext,
  normalizeTranslationContext,
  TRANSLATE_SYSTEM_PROMPT,
  modelId,
  completionOptions,
  translationStageOptions,
} from "@/lib/translation-config";
import {
  translationConnection,
  translationFetch,
  completionResult,
} from "@/lib/translation-provider";
import { translationStreamResponse } from "@/lib/translation-stream-response";
import type { TranslationProgress } from "@/lib/translation-stream";
import { recordProviderUsage } from "@/lib/usage-store";
export const POST = (req: Request) =>
  handle(async () => {
    sameOrigin(req);
    const owner = user(req);
    const input = z
      .object({
        text: z.string().trim().min(1).max(12000),
        context: translationContext,
        classroomId: identifier.optional(),
        lookback: z
          .array(z.string().trim().min(1).max(12000))
          .max(8)
          .default([]),
        model: modelId.default(TRANSLATION_MODEL),
        ...translationFields,
      })
      .strict()
      .parse(await body(req));
    const contextSize =
      typeof input.context === "string"
        ? input.context.length
        : JSON.stringify(input.context).length;
    const lookbackSize = input.lookback.length
      ? JSON.stringify(input.lookback).length
      : 0;
    if (contextSize + lookbackSize > 12000)
      throw new HttpError(400, "翻译上下文过长。");
    const connection = translationConnection(req, input);
    const draftThinking = translationStageOptions(
      "draft",
      input.thinking,
      input.thinkingControl,
    );
    const normalizedContext = normalizeTranslationContext(input.context);
    const run = async (
      progress?: (event: TranslationProgress) => void,
      signal?: AbortSignal,
    ) => {
      const startedAt = Date.now();
      const data = await translationFetch(
        connection,
        "/chat/completions",
        {
          model: input.model,
          messages: [
            {
              role: "system",
              content: TRANSLATE_SYSTEM_PROMPT,
            },
            {
              role: "user",
              content: JSON.stringify({
                CONTEXT: normalizedContext,
                ...(input.lookback.length ? { LOOKBACK: input.lookback } : {}),
                CURRENT: input.text,
              }),
            },
          ],
          ...completionOptions(
            input.protocol,
            connection.baseUrl,
            false,
            input.stream,
            draftThinking.thinking,
            draftThinking.thinkingControl,
          ),
        },
        progress,
        signal,
      );
      const { text, usage } = completionResult(data);
      if (text.length > 16000) throw new Error("Translation too long");
      await recordProviderUsage({
        owner,
        classroomId: input.classroomId,
        endpoint: "translate_draft",
        provider: input.protocol,
        model: input.model,
        usage,
        latencyMs: Date.now() - startedAt,
      });
      return { translation: text };
    };
    return input.stream ? translationStreamResponse(run) : json(await run());
  });
