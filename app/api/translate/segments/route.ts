import { z } from "zod";
import {
  body,
  handle,
  json,
  sameOrigin,
  user,
  HttpError,
  identifier,
} from "@/lib/server";
import { SPEAKER_ID_RE, TRANSLATION_MODEL } from "@/lib/classroom-types";
import {
  validateGroups,
  validateTranslationFidelity,
} from "@/lib/semantic-translation";
import {
  translationFields,
  translationContext,
  normalizeTranslationContext,
  SEGMENT_EDIT_SYSTEM_PROMPT,
  SEGMENT_TRANSLATE_SYSTEM_PROMPT,
  buildTranslationSystemPrompt,
  modelId,
  completionOptions,
} from "@/lib/translation-config";
import {
  translationConnection,
  translationFetch,
  completionResult,
  parseJsonObject,
} from "@/lib/translation-provider";
import { translationStreamResponse } from "@/lib/translation-stream-response";
import type { TranslationProgress } from "@/lib/translation-stream";
import { scheduleProviderUsage } from "@/lib/usage-store";

export const POST = (req: Request) =>
  handle(async () => {
    sameOrigin(req);
    const owner = user(req);
    const input = z
      .object({
        fragments: z
          .array(
            z
              .object({
                id: identifier,
                text: z.string().trim().min(1).max(12000),
                speaker: z
                  .string()
                  .trim()
                  .regex(SPEAKER_ID_RE)
                  .nullable()
                  .optional(),
              })
              .strict(),
          )
          .min(1)
          .max(20),
        context: translationContext,
        classroomId: identifier.optional(),
        force: z.boolean().default(false),
        drafts: z
          .array(
            z
              .object({
                id: identifier,
                translation: z.string().trim().min(1).max(16000),
                ids: z.array(identifier).min(1).max(20),
              })
              .strict(),
          )
          .max(20)
          .default([]),
        glossary: z.string().max(1024).optional(),
        model: modelId.default(TRANSLATION_MODEL),
        ...translationFields,
      })
      .strict()
      .parse(await body(req));
    if (
      input.fragments.reduce((sum, f) => sum + f.text.length, 0) > 12000 ||
      new Set(input.fragments.map((f) => f.id)).size !== input.fragments.length
    )
      throw new HttpError(400, "转写片段过长或包含重复标识。");
    const editing = input.drafts.length > 0;
    if (
      editing &&
      (new Set(input.drafts.map((d) => d.id)).size !== input.drafts.length ||
        input.drafts.some((d) => d.ids[0] !== d.id) ||
        input.drafts.reduce((n, d) => n + d.translation.length, 0) > 32000)
    )
      throw new HttpError(400, "已完成译文与原文片段不匹配。");
    if (editing) {
      try {
        validateGroups(
          input.fragments,
          input.drafts.map((d) => ({ ids: d.ids, translation: d.translation })),
          true,
        );
      } catch {
        throw new HttpError(400, "已完成译文须覆盖全部相邻原文。");
      }
    }
    const connection = translationConnection(req, input);
    const normalizedContext = normalizeTranslationContext(input.context);
    const glossary = input.glossary?.trim() || "";
    const systemPrompt = buildTranslationSystemPrompt(
      editing ? SEGMENT_EDIT_SYSTEM_PROMPT : SEGMENT_TRANSLATE_SYSTEM_PROMPT,
      glossary,
    );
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
              content: systemPrompt,
            },
            {
              role: "user",
              content: JSON.stringify({
                CONTEXT: normalizedContext,
                ...(glossary ? { GLOSSARY: glossary } : {}),
                FRAGMENTS: input.fragments,
                FORCE: input.force,
                ...(editing ? { DRAFTS: input.drafts } : {}),
              }),
            },
          ],
          ...completionOptions(
            input.protocol,
            connection.baseUrl,
            true,
            input.stream,
            input.thinking,
            input.thinkingControl,
          ),
        },
        progress,
        signal,
      );
      const { text: content, usage } = completionResult(data);
      let validated: { groups: { ids: string[]; translation: string }[] };
      try {
        const result = z
          .object({
            groups: z
              .array(
                z
                  .object({
                    ids: z.array(identifier).min(1).max(20),
                    translation: z.string().trim().min(1).max(16000),
                  })
                  .strict(),
              )
              .max(20),
          })
          .strict()
          .parse(parseJsonObject(content));
        validateGroups(input.fragments, result.groups, editing || input.force);
        validateTranslationFidelity(input.fragments, result.groups);
        validated = result;
      } catch {
        throw new HttpError(
          502,
          "翻译接口的断句结果不完整或与原文不匹配，原文已保留，请重试。",
        );
      }
      scheduleProviderUsage({
        owner,
        classroomId: input.classroomId,
        endpoint: "translate_refine",
        provider: input.protocol,
        model: input.model,
        usage,
        latencyMs: Date.now() - startedAt,
      });
      return validated;
    };
    return input.stream ? translationStreamResponse(run) : json(await run());
  });
