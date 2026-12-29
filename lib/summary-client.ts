import type { Analysis } from "./classroom-types";
import { translationKeys } from "./connection-preferences";
import {
  buildStreamingAiRequest,
  createScopedAbortError,
  executeSseJsonRequest,
  isAbortError,
} from "./streaming-client";
import {
  usesDefaultTranslationKey,
  type TranslationProtocol,
} from "./translation-config";
import type { TranslationProgress } from "./translation-stream";
import type {
  BuiltInSummaryTemplateId,
  CustomSummaryTemplateInput,
} from "./summary-templates";

const SUMMARY_TIMEOUT_MS = 600000;

export { isAbortError };

export type SummarySettingsInput = {
  deepseekKey: string;
  translationKeys: string[];
  translationUrl: string;
  translationProtocol: TranslationProtocol;
  translationModel: string;
  translationThinking: boolean;
  translationThinkingControl: boolean;
};

export function hasConfiguredSummaryKey(
  settings: Pick<
    SummarySettingsInput,
    "deepseekKey" | "translationKeys" | "translationUrl" | "translationProtocol"
  >,
  configured: { deepseek: boolean },
): boolean {
  if (translationKeys(settings).length > 0) return true;
  if (!configured.deepseek) return false;
  try {
    return usesDefaultTranslationKey(
      settings.translationProtocol,
      settings.translationUrl,
    );
  } catch {
    return false;
  }
}

const createSummaryAbortError = createScopedAbortError("已取消生成课堂总结。");

export interface SummarizeClassroomOptions {
  classroomId: string;
  settings: SummarySettingsInput;
  requestId?: string;
  templateId?: BuiltInSummaryTemplateId;
  customTemplate?: CustomSummaryTemplateInput;
  signal?: AbortSignal;
  timeoutMs?: number;
  onProgress?: (event: TranslationProgress) => void;
  fetchImpl?: typeof fetch;
}

export async function summarizeClassroom({
  classroomId,
  settings,
  requestId,
  templateId,
  customTemplate,
  signal,
  timeoutMs,
  onProgress,
  fetchImpl = fetch,
}: SummarizeClassroomOptions): Promise<Analysis> {
  if (signal?.aborted) throw createSummaryAbortError(signal);

  const path = `/api/classrooms/${encodeURIComponent(classroomId)}/summarize`;
  const { headers, body } = buildStreamingAiRequest(settings, {
    requestId,
    body: customTemplate
      ? { customTemplate }
      : templateId
        ? { templateId }
        : undefined,
  });

  return executeSseJsonRequest<{ analysis?: Analysis }, Analysis>({
    path,
    request: {
      method: "POST",
      headers,
      body,
      signal,
      timeoutMs,
      defaultTimeoutMs: SUMMARY_TIMEOUT_MS,
      fetchImpl,
      networkErrorMessage: "总结连接失败，请检查网络后重试。",
      httpErrorMessage: (status) => `生成课堂总结失败（${status}），请重试。`,
      createAbortError: createSummaryAbortError,
      isAbortError,
    },
    onProgress,
    jsonFallbackErrorMessage: "总结接口未返回有效内容，请重试。",
    streamErrorMessage: "生成课堂总结失败，请重试。",
    streamInterruptedMessage: "生成课堂总结中断，请重试。",
    streamEndedEarlyMessage: "生成课堂总结提前结束，请重试。",
    parseResult: (data) => data?.analysis || undefined,
  });
}
