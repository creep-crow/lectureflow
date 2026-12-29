import { translationKeys } from "./connection-preferences";
import type { TranslationProtocol } from "./translation-config";

export type StreamingAiSettings = {
  deepseekKey: string;
  translationKeys: string[];
  translationUrl: string;
  translationProtocol: TranslationProtocol;
  translationModel: string;
  translationThinking: boolean;
  translationThinkingControl: boolean;
};

export function buildStreamingAiRequest(
  settings: StreamingAiSettings,
  options?: {
    requestId?: string;
    body?: Record<string, unknown>;
  },
): {
  headers: Record<string, string>;
  body: string;
} {
  const key = translationKeys(settings)[0];
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(key ? { "x-translation-key": key } : {}),
  };
  const body = JSON.stringify({
    ...(options?.body ?? {}),
    requestId: options?.requestId ?? crypto.randomUUID(),
    protocol: settings.translationProtocol,
    baseUrl: settings.translationUrl,
    model: settings.translationModel,
    stream: true,
    thinking: settings.translationThinking,
    thinkingControl: settings.translationThinkingControl,
  });
  return { headers, body };
}
