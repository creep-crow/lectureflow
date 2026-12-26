import type { Settings } from "../hooks/use-classroom";
import { usesDefaultTranslationKey } from "./translation-config";

export const CONNECTION_STORAGE_KEY = "lectureflow.connections.v1";
export const MAX_CUSTOM_VOCABULARY_LENGTH = 1024;
type StorageAccess = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export function translationKeys(
  settings: Pick<Settings, "deepseekKey" | "translationKeys">,
) {
  return [
    ...new Set(
      [settings.deepseekKey, ...settings.translationKeys]
        .flatMap((k) => k.split(/[\r\n,，;；]+/).map((value) => value.trim()))
        .filter(Boolean),
    ),
  ];
}
export function readConnectionSettings(
  storage: StorageAccess,
  defaults: Settings,
): Settings {
  try {
    const parsed = JSON.parse(
      storage.getItem(CONNECTION_STORAGE_KEY) || "null",
    );
    if (
      parsed?.version !== 1 ||
      !parsed.settings ||
      typeof parsed.settings !== "object"
    )
      return { ...defaults };
    const saved = parsed.settings;
    const result = { ...defaults };
    for (const key of Object.keys(defaults) as (keyof Settings)[]) {
      const maxLength =
        key === "deepseekKey"
          ? 16384
          : key === "customVocabulary"
            ? MAX_CUSTOM_VOCABULARY_LENGTH
            : 1000;
      const allowMultiline =
        key === "deepseekKey" || key === "customVocabulary";
      if (
        typeof defaults[key] === "string" &&
        typeof saved[key] === "string" &&
        saved[key].length <= maxLength &&
        (allowMultiline || !/[\r\n]/.test(saved[key]))
      )
        Object.assign(result, { [key]: saved[key] });
    }
    if (!["deepseek", "openai"].includes(result.translationProtocol))
      result.translationProtocol = defaults.translationProtocol;
    if (!["live", "chunks"].includes(result.mode)) result.mode = defaults.mode;
    if (Array.isArray(saved.translationKeys))
      result.translationKeys = [
        ...new Set<string>(
          saved.translationKeys
            .filter(
              (key: unknown) =>
                typeof key === "string" &&
                key.length <= 512 &&
                !/[\r\n]/.test(key),
            )
            .slice(0, 15),
        ),
      ];
    if (
      Number.isInteger(saved.translationConcurrency) &&
      saved.translationConcurrency >= 1 &&
      saved.translationConcurrency <= 6
    )
      result.translationConcurrency = saved.translationConcurrency;
    for (const key of [
      "translationStream",
      "translationThinking",
      "translationThinkingControl",
      "retainLocalAudio",
    ] as const) {
      if (key in defaults && typeof saved[key] === "boolean")
        result[key] = saved[key];
    }
    return result;
  } catch {
    return { ...defaults };
  }
}
export function saveConnectionSettings(
  storage: StorageAccess,
  settings: Settings,
) {
  storage.setItem(
    CONNECTION_STORAGE_KEY,
    JSON.stringify({ version: 1, settings }),
  );
}
export function clearConnectionSettings(storage: StorageAccess) {
  storage.removeItem(CONNECTION_STORAGE_KEY);
}
export type MissingConnectionKeys = {
  gemini: boolean;
  translation: boolean;
};
export function missingConnectionKeys(
  settings: Pick<Settings, "geminiKey" | "deepseekKey" | "translationKeys">,
  configured: { gemini: boolean; hasServerTranslationKey: boolean },
): MissingConnectionKeys | null {
  const gemini = !settings.geminiKey.trim() && !configured.gemini;
  const translation =
    !translationKeys(settings).length && !configured.hasServerTranslationKey;
  return gemini || translation ? { gemini, translation } : null;
}
export function resolveMissingConnectionKeys(
  settings: Pick<
    Settings,
    | "geminiKey"
    | "deepseekKey"
    | "translationKeys"
    | "translationProtocol"
    | "translationUrl"
  >,
  configured: { gemini: boolean; deepseek: boolean },
): MissingConnectionKeys | null {
  let hasServerTranslationKey = false;
  if (configured.deepseek) {
    try {
      hasServerTranslationKey = usesDefaultTranslationKey(
        settings.translationProtocol,
        settings.translationUrl,
      );
    } catch {
      hasServerTranslationKey = false;
    }
  }
  return missingConnectionKeys(settings, {
    gemini: configured.gemini,
    hasServerTranslationKey,
  });
}
export function applyTranslationPreset(
  draft: Settings,
  preset: "deepseek" | "openai",
  urls: { deepseek: string; openai: string },
): Settings {
  if (preset === "deepseek") {
    return {
      ...draft,
      translationProtocol: "deepseek",
      translationUrl: urls.deepseek,
      translationModel: "deepseek-flash",
    };
  }
  return {
    ...draft,
    translationProtocol: "openai",
    translationUrl: urls.openai,
    translationModel:
      draft.translationModel && draft.translationModel !== "deepseek-flash"
        ? draft.translationModel
        : "gpt-4o-mini",
  };
}
export function applyTranslationProtocol(
  draft: Settings,
  protocol: Settings["translationProtocol"],
  urls: { deepseek: string; openai: string },
): Settings {
  const isPresetUrl = [urls.deepseek, urls.openai].includes(
    draft.translationUrl,
  );
  if (!isPresetUrl) {
    return {
      ...draft,
      translationProtocol: protocol,
    };
  }
  return applyTranslationPreset(draft, protocol, urls);
}

