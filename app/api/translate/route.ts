import { z } from "zod";
import { body, handle, json, sameOrigin, user } from "@/lib/server";
import { TRANSLATION_MODEL } from "@/lib/classroom-types";
import {
  translationFields,
  translationContext,
  normalizeTranslationContext,
  TRANSLATE_SYSTEM_PROMPT,
  modelId,
  completionOptions,
} from "@/lib/translation-config";
import {
  translationConnection,
  translationFetch,
  completionText,
} from "@/lib/translation-provider";
import { translationStreamResponse } from "@/lib/translation-stream-response";
import type { TranslationProgress } from "@/lib/translation-stream";
export const POST = (req: Request) =>
  handle(async () => {
    sameOrigin(req);
    user(req);
    const input = z
      .object({
        text: z.string().trim().min(1).max(12000),
        context: translationContext,
        model: modelId.default(TRANSLATION_MODEL),
        ...translationFields,
      })
      .strict()
      .parse(await body(req));
    const connection = translationConnection(req, input);
    const normalizedContext = normalizeTranslationContext(input.context);
    const run = async (
      progress?: (event: TranslationProgress) => void,
      signal?: AbortSignal,
    ) => {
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
                CURRENT: input.text,
              }),
            },
          ],
          ...completionOptions(
            input.protocol,
            connection.baseUrl,
            false,
            input.stream,
            input.thinking,
            input.thinkingControl,
          ),
        },
        progress,
        signal,
      );
      const text = completionText(data);
      if (text.length > 16000) throw new Error("Translation too long");
      return { translation: text };
    };
    return input.stream ? translationStreamResponse(run) : json(await run());
  });
