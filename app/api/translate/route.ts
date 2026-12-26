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
  buildTranslationSystemPrompt,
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
import { checkTranslationFidelity } from "@/lib/semantic-translation";
import { mergeTokenUsage } from "@/lib/provider-usage";
import { scheduleProviderUsage } from "@/lib/usage-store";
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
        glossary: z.string().max(1024).optional(),
        model: modelId.default(TRANSLATION_MODEL),
        ...translationFields,
      })
      .strict()
      .parse(await body(req));
    const glossary = input.glossary?.trim() || "";
    const contextSize =
      typeof input.context === "string"
        ? input.context.length
        : JSON.stringify(input.context).length;
    const lookbackSize = input.lookback.length
      ? JSON.stringify(input.lookback).length
      : 0;
    const glossarySize = glossary ? JSON.stringify(glossary).length : 0;
    if (contextSize + lookbackSize + glossarySize > 12000)
      throw new HttpError(400, "翻译上下文过长。");
    const connection = translationConnection(req, input);
    const draftThinking = translationStageOptions(
      "draft",
      input.thinking,
      input.thinkingControl,
    );
    const normalizedContext = normalizeTranslationContext(input.context);
    const systemPrompt = buildTranslationSystemPrompt(
      TRANSLATE_SYSTEM_PROMPT,
      glossary,
    );
    const baseUserPayload = {
      CONTEXT: normalizedContext,
      ...(input.lookback.length ? { LOOKBACK: input.lookback } : {}),
      ...(glossary ? { GLOSSARY: glossary } : {}),
      CURRENT: input.text,
    };
    const requestOptions = completionOptions(
      input.protocol,
      connection.baseUrl,
      false,
      input.stream,
      draftThinking.thinking,
      draftThinking.thinkingControl,
    );
    const run = async (
      progress?: (event: TranslationProgress) => void,
      signal?: AbortSignal,
    ) => {
      const startedAt = Date.now();
      const firstData = await translationFetch(
        connection,
        "/chat/completions",
        {
          model: input.model,
          messages: [
            {
              role: "system",
              content: systemPrompt,
            },
            {
              role: "user",
              content: JSON.stringify(baseUserPayload),
            },
          ],
          ...requestOptions,
        },
        progress,
        signal,
      );
      const firstResult = completionResult(firstData);
      let totalUsage = firstResult.usage;
      try {
        if (firstResult.text.length > 16000)
          throw new Error("Translation too long");

        let finalText = firstResult.text;
        let finalIssues = checkTranslationFidelity(
          [{ id: "draft", text: input.text }],
          [{ ids: ["draft"], translation: finalText }],
        );

        if (finalIssues.length > 0) {
          const retryData = await translationFetch(
            connection,
            "/chat/completions",
            {
              model: input.model,
              messages: [
                {
                  role: "system",
                  content:
                    systemPrompt +
                    " Your previous draft failed fidelity validation. Fix every issue listed in FIDELITY_ISSUES—preserving exact numbers, signs, measurement units, and negation polarity—and return only the corrected Simplified Chinese translation of CURRENT.",
                },
                {
                  role: "user",
                  content: JSON.stringify({
                    ...baseUserPayload,
                    PREVIOUS_DRAFT: finalText,
                    FIDELITY_ISSUES: finalIssues.map((issue) => ({
                      code: issue.code,
                      detail: issue.detail,
                    })),
                  }),
                },
              ],
              ...requestOptions,
            },
            progress,
            signal,
          );
          const retryResult = completionResult(retryData);
          totalUsage = mergeTokenUsage(totalUsage, retryResult.usage);
          if (retryResult.text.length > 16000)
            throw new Error("Translation too long");
          finalText = retryResult.text;
          finalIssues = checkTranslationFidelity(
            [{ id: "draft", text: input.text }],
            [{ ids: ["draft"], translation: finalText }],
          );
        }

        if (finalIssues.length > 0) {
          return {
            translation: finalText,
            fidelityPassed: false,
            fidelityIssues: finalIssues.map((issue) => ({
              code: issue.code,
              detail: issue.detail,
            })),
          };
        }
        return { translation: finalText };
      } finally {
        scheduleProviderUsage({
          owner,
          classroomId: input.classroomId,
          endpoint: "translate_draft",
          provider: input.protocol,
          model: input.model,
          usage: totalUsage,
          latencyMs: Date.now() - startedAt,
        });
      }
    };
    return input.stream ? translationStreamResponse(run) : json(await run());
  });
