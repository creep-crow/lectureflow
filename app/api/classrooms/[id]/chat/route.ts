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
  clearChatMessages,
  listChatMessages,
  readClassroomContextForChat,
  saveChatTurn,
} from "@/lib/classroom-store";
import {
  generateLectureChatReply,
  MAX_CHAT_HISTORY_MESSAGES,
  MAX_CHAT_QUESTION_CHARS,
} from "@/lib/lecture-chat";
import { scheduleProviderUsage } from "@/lib/usage-store";

const chatPostSchema = z
  .object({
    question: z
      .string()
      .trim()
      .min(1, "请输入问题。")
      .max(MAX_CHAT_QUESTION_CHARS, `问题长度不能超过 ${MAX_CHAT_QUESTION_CHARS} 字。`),
    requestId: identifier.optional(),
    model: modelId.default(TRANSLATION_MODEL),
    ...translationFields,
  })
  .strict();

export const GET = (
  req: Request,
  ctx: { params: Promise<{ id: string }> },
) =>
  handle(async () => {
    const owner = user(req);
    const id = identifier.parse((await ctx.params).id);
    const messages = await listChatMessages(owner, id);
    return json({ messages });
  });

export const POST = (
  req: Request,
  ctx: { params: Promise<{ id: string }> },
) =>
  handle(async () => {
    sameOrigin(req);
    const owner = user(req);
    const id = identifier.parse((await ctx.params).id);
    const input = chatPostSchema.parse(await body(req));
    const connection = translationConnection(req, input);
    const { classroom, segments, latestAnalysis, history } =
      await readClassroomContextForChat(owner, id, MAX_CHAT_HISTORY_MESSAGES);
    if (!segments.length) {
      throw new HttpError(
        400,
        "当前课堂还没有已保存的转写内容，暂时无法进行 AI 问答。",
      );
    }

    const userCreatedAt = new Date().toISOString();
    const userMessageId = input.requestId
      ? `${input.requestId}:user`
      : crypto.randomUUID();
    const assistantMessageId = input.requestId
      ? `${input.requestId}:assistant`
      : crypto.randomUUID();

    const run = async (
      progress?: (event: TranslationProgress) => void,
      signal?: AbortSignal,
    ) => {
      const startedAt = Date.now();
      const generated = await generateLectureChatReply({
        classroom,
        segments,
        latestAnalysis,
        history,
        question: input.question,
        connection,
        protocol: input.protocol,
        model: input.model,
        stream: input.stream,
        thinking: input.thinking,
        thinkingControl: input.thinkingControl,
        progress,
        signal,
      });
      if (signal?.aborted) {
        const err = new Error("已取消本次 AI 问答。");
        err.name = "AbortError";
        throw err;
      }
      if (!generated.content.trim()) {
        throw new HttpError(
          502,
          "问答接口返回的内容为空，请检查模型设置后重试。",
        );
      }
      const assistantCreatedAt = new Date().toISOString();
      const saved = await saveChatTurn(owner, id, {
        userMessageId,
        userContent: input.question,
        userCreatedAt,
        assistantMessageId,
        assistantContent: generated.content,
        assistantCreatedAt,
        model: input.model,
      });
      scheduleProviderUsage({
        owner,
        classroomId: id,
        endpoint: "chat",
        provider: input.protocol,
        model: input.model,
        usage: generated.usage,
        latencyMs: Date.now() - startedAt,
      });
      return {
        userMessage: saved.userMessage,
        assistantMessage: saved.assistantMessage,
        contextMeta: {
          truncated: generated.truncated,
          selectedSegments: generated.selectedSegments,
          totalSegments: generated.totalSegments,
        },
      };
    };

    return input.stream
      ? translationStreamResponse(run, "AI 问答未完成，请重试。")
      : json(await run());
  });

export const DELETE = (
  req: Request,
  ctx: { params: Promise<{ id: string }> },
) =>
  handle(async () => {
    sameOrigin(req);
    const owner = user(req);
    const id = identifier.parse((await ctx.params).id);
    const result = await clearChatMessages(owner, id);
    return json(result);
  });
