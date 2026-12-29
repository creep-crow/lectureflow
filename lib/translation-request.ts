import type {
  CompletedTranslation,
  DraftTranslationResult,
  RefinementWindow,
} from "./fast-translation";
import type { Fragment, TranslationGroup } from "./semantic-translation";
import { translationApi } from "./translation-client";
import {
  translationStageOptions,
  type TranslationProtocol,
  type TranslationStage,
} from "./translation-config";
import type { TranslationProgress } from "./translation-stream";

export type TranslationRequestConfig = {
  translationModel: string;
  translationUrl: string;
  translationProtocol: TranslationProtocol;
  translationStream: boolean;
  translationThinking: boolean;
  translationThinkingControl: boolean;
  customVocabulary?: string;
};

export type TranslationRequestPool = {
  run: <T>(task: (key: string) => Promise<T>) => Promise<T>;
};

export type CreateTranslationCallbacksOptions<
  TConfig extends TranslationRequestConfig = TranslationRequestConfig,
> = {
  classroomId: string;
  getConfig: () => TConfig;
  getPool: (config: TConfig) => TranslationRequestPool;
  getSignal?: () => AbortSignal | undefined;
  onProgress?: (event: TranslationProgress) => void;
};

export function createTranslationCallbacks<
  TConfig extends TranslationRequestConfig,
>({
  classroomId,
  getConfig,
  getPool,
  getSignal,
  onProgress = () => {},
}: CreateTranslationCallbacksOptions<TConfig>): {
  translate: (
    fragment: Fragment,
    context: CompletedTranslation[],
    lookback: string[],
    glossary?: string,
  ) => Promise<DraftTranslationResult>;
  refine: (window: RefinementWindow) => Promise<TranslationGroup[]>;
} {
  function requestTranslation<T>(
    path: string,
    payload: Record<string, unknown>,
    stage: TranslationStage,
    glossaryOverride?: string,
  ) {
    const config = getConfig();
    const { thinking, thinkingControl } = translationStageOptions(
      stage,
      config.translationThinking,
      config.translationThinkingControl,
    );
    const signal = getSignal?.();
    const glossary = (
      glossaryOverride !== undefined ? glossaryOverride : config.customVocabulary
    )?.trim();
    return getPool(config).run((key) =>
      translationApi<T>(
        path,
        {
          method: "POST",
          signal,
          timeoutMs: config.translationStream || thinking ? 180000 : 55000,
          headers: key ? { "x-translation-key": key } : {},
          body: JSON.stringify({
            ...payload,
            ...(glossary ? { glossary } : {}),
            classroomId,
            model: config.translationModel,
            baseUrl: config.translationUrl,
            protocol: config.translationProtocol,
            stream: config.translationStream,
            thinking,
            thinkingControl,
          }),
        },
        config.translationStream,
        onProgress,
      ),
    );
  }

  return {
    translate: async (fragment, context, lookback, glossary) => {
      const result = await requestTranslation<{
        translation: string;
        fidelityPassed?: boolean;
      }>(
        "/api/translate",
        {
          text: fragment.text,
          context,
          ...(lookback.length ? { lookback } : {}),
        },
        "draft",
        glossary,
      );
      return result.fidelityPassed === false
        ? { translation: result.translation, fidelityPassed: false }
        : result.translation;
    },
    refine: async (window) => {
      const result = await requestTranslation<{
        groups: TranslationGroup[];
      }>(
        "/api/translate/segments",
        {
          fragments: window.fragments,
          drafts: window.drafts,
          context: window.context,
          force: true,
        },
        "refine",
      );
      return result.groups;
    },
  };
}
