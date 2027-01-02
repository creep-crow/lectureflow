"use client";
import { useState, useRef, useEffect, useId } from "react";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  Eye,
  EyeOff,
  Info,
  Lock,
  Play,
  RefreshCw,
  SlidersHorizontal,
  Sparkles,
  Trash2,
} from "lucide-react";
import { DialogTitle, DialogDescription } from "@/components/ui/dialog";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Button, buttonVariants } from "@/components/ui/button";
import {
  Field,
  FieldLabel,
  FieldDescription,
  FieldError,
} from "@/components/ui/field";
import type { Settings } from "@/hooks/use-classroom";
import {
  MAX_CUSTOM_VOCABULARY_LENGTH,
  applyTranslationPreset,
  applyTranslationProtocol,
  translationKeys,
  type MissingConnectionKeys,
} from "@/lib/connection-preferences";
import { TranslationKeyPool } from "@/lib/translation-key-pool";
import { api } from "@/lib/classroom-client";
import {
  DEEPSEEK_URL,
  OPENAI_URL,
  normalizeTranslationUrl,
  usesDefaultTranslationKey,
  type TranslationProtocol,
} from "@/lib/translation-config";

const PRESET_URLS = {
  deepseek: DEEPSEEK_URL,
  openai: OPENAI_URL,
};

export type ProviderLockReason = "translation" | "summary" | null;
export type ConnectionSettingsScope = "live" | "summary" | "import";
export type SettingsEntryIntent =
  | "live-start"
  | "import"
  | "summary"
  | "chat"
  | "manual";

type FieldErrorKey =
  | "geminiKey"
  | "translationUrl"
  | "deepseekKey"
  | "translationModel"
  | "customVocabulary";

type SettingsIntentIcon = "play" | "sparkles" | "check";

type SettingsIntentConfig = {
  bannerMessage: string | null;
  submitLabel: string;
  submitIcon: SettingsIntentIcon;
  shouldContinue: boolean;
};

function missingKeyLabels(missing?: MissingConnectionKeys | null): string[] {
  if (!missing) return [];
  const items: string[] = [];
  if (missing.gemini) items.push("Google AI Studio API Key（Gemini 转写）");
  if (missing.translation) items.push("翻译与总结 API Key");
  return items;
}

function resolveSettingsIntentConfig(
  entryIntent: SettingsEntryIntent,
  missing?: MissingConnectionKeys | null,
): SettingsIntentConfig {
  const missingItems = missingKeyLabels(missing);
  switch (entryIntent) {
    case "live-start":
      return {
        bannerMessage: missingItems.length
          ? `开始听讲前，请先填写 ${missingItems.join(" 和 ")}。保存后将立即开始听讲。`
          : "开始听讲前，请先填写所需 API Key。保存后将立即开始听讲。",
        submitLabel: "保存并开始听讲",
        submitIcon: "play",
        shouldContinue: true,
      };
    case "import":
      return {
        bannerMessage: missingItems.length
          ? `导入音视频前，请先填写 ${missingItems.join(" 和 ")}。保存后将返回导入窗口。`
          : "导入音视频前，请先填写所需 API Key。保存后将返回导入窗口。",
        submitLabel: "保存并返回导入",
        submitIcon: "check",
        shouldContinue: false,
      };
    case "summary":
      return {
        bannerMessage:
          "生成课堂总结前，请先填写翻译与总结 API Key。保存后将立即开始生成总结。",
        submitLabel: "保存并生成总结",
        submitIcon: "sparkles",
        shouldContinue: true,
      };
    case "chat":
      return {
        bannerMessage:
          "使用课堂 AI 问答前，请先填写翻译与总结 API Key。保存后将返回 AI 问答。",
        submitLabel: "保存并返回问答",
        submitIcon: "check",
        shouldContinue: false,
      };
    case "manual":
      return {
        bannerMessage: null,
        submitLabel: "保存并应用",
        submitIcon: "check",
        shouldContinue: false,
      };
  }
}

function joinDescribedBy(...ids: Array<string | false | undefined>) {
  const joined = ids.filter(Boolean).join(" ");
  return joined || undefined;
}

function formatUrlError(err: unknown) {
  return err instanceof Error && !(err instanceof TypeError) && err.message
    ? err.message
    : "请填写公开的 HTTPS 接口网址，不含查询参数或账号密码。";
}

export function ConnectionSettings({
  settings,
  configured,
  missingKeys,
  entryIntent = "manual",
  scope = "live",
  devices,
  locked,
  providerLockReason = null,
  geminiKeyRecovery,
  onApply,
  onClear,
}: {
  settings: Settings;
  configured: { gemini: boolean; deepseek: boolean };
  missingKeys?: MissingConnectionKeys | null;
  entryIntent?: SettingsEntryIntent;
  scope?: ConnectionSettingsScope;
  devices: MediaDeviceInfo[];
  locked: boolean;
  providerLockReason?: ProviderLockReason;
  geminiKeyRecovery?: boolean;
  onApply: (settings: Settings, shouldContinue?: boolean) => void;
  onClear: () => Settings;
}) {
  const recoveryMode = Boolean(geminiKeyRecovery && locked);
  const showGeminiKeyField = scope !== "summary" || recoveryMode;
  const showLiveControls = scope === "live";
  const dialogTitle = scope === "live" ? "连接课堂模型" : "连接设置";
  const dialogDescription =
    scope === "summary"
      ? "配置当前浏览器用于课堂总结与片段重译的模型服务参数及术语提示。"
      : scope === "import"
        ? "Gemini 负责音视频转写，所选模型服务负责中文翻译与课堂总结。"
        : "Gemini 负责实时转写，所选模型服务同时负责实时翻译与内置课堂总结。";
  const advancedHint = showLiveControls
    ? "转写模式、自定义接口、流式、思考与并发"
    : "自定义接口、流式、思考与并发";
  const geminiKeyDisabled = locked && !recoveryMode;
  const effectiveProviderLockReason: ProviderLockReason = locked
    ? null
    : providerLockReason;
  const translationDisabled = locked || effectiveProviderLockReason !== null;
  const intentConfig = resolveSettingsIntentConfig(entryIntent, missingKeys);
  const submitLabel = recoveryMode
    ? "保存密钥并重试实时转写"
    : intentConfig.submitLabel;
  const idPrefix = useId();
  const geminiKeyId = `${idPrefix}-gemini-key`;
  const geminiKeyErrorId = `${idPrefix}-gemini-key-error`;
  const modeId = `${idPrefix}-mode`;
  const modeHelpId = `${idPrefix}-mode-help`;
  const geminiModelId = `${idPrefix}-gemini-model`;
  const protocolId = `${idPrefix}-protocol`;
  const urlId = `${idPrefix}-url`;
  const urlHelpId = `${idPrefix}-url-help`;
  const urlErrorId = `${idPrefix}-url-error`;
  const keysId = `${idPrefix}-keys`;
  const keysErrorId = `${idPrefix}-keys-error`;
  const thinkingId = `${idPrefix}-thinking`;
  const thinkingHelpId = `${idPrefix}-thinking-help`;
  const concurrencyId = `${idPrefix}-concurrency`;
  const concurrencyHelpId = `${idPrefix}-concurrency-help`;
  const availableModelsId = `${idPrefix}-available-models`;
  const availableModelsHelpId = `${idPrefix}-available-models-help`;
  const modelId = `${idPrefix}-model`;
  const modelErrorId = `${idPrefix}-model-error`;
  const deviceId = `${idPrefix}-device`;
  const customVocabId = `${idPrefix}-custom-vocabulary`;
  const customVocabHelpId = `${idPrefix}-custom-vocabulary-help`;
  const customVocabErrorId = `${idPrefix}-custom-vocabulary-error`;

  const geminiKeyInputRef = useRef<HTMLInputElement>(null);
  const urlInputRef = useRef<HTMLInputElement>(null);
  const keyInputRef = useRef<HTMLTextAreaElement>(null);
  const modelInputRef = useRef<HTMLInputElement>(null);
  const customVocabInputRef = useRef<HTMLTextAreaElement>(null);

  const [draft, setDraft] = useState<Settings>(() => ({
      ...settings,
      customVocabulary: settings.customVocabulary ?? "",
      deepseekKey: [settings.deepseekKey, ...settings.translationKeys]
        .filter(Boolean)
        .join("\n"),
      translationKeys: [],
    })),
    [models, setModels] = useState<string[]>([]),
    [fetching, setFetching] = useState(false),
    [error, setError] = useState(""),
    [fieldErrors, setFieldErrors] = useState<
      Partial<Record<FieldErrorKey, string>>
    >({}),
    [showKeys, setShowKeys] = useState(false),
    [showGeminiKey, setShowGeminiKey] = useState(false),
    [advancedOpen, setAdvancedOpen] = useState(false),
    [clearConfirmOpen, setClearConfirmOpen] = useState(false);
  const requestVersion = useRef(0);
  const pendingUrlFocusRef = useRef(false);

  useEffect(() => {
    if (recoveryMode) {
      geminiKeyInputRef.current?.focus();
    }
  }, [recoveryMode]);

  useEffect(() => {
    if (advancedOpen && pendingUrlFocusRef.current) {
      pendingUrlFocusRef.current = false;
      urlInputRef.current?.focus();
    }
  }, [advancedOpen]);

  function focusUrlField() {
    if (advancedOpen) {
      urlInputRef.current?.focus();
    } else {
      pendingUrlFocusRef.current = true;
      setAdvancedOpen(true);
    }
  }
  const serverKey = (() => {
    try {
      return (
        usesDefaultTranslationKey(
          draft.translationProtocol,
          draft.translationUrl,
        ) && configured.deepseek
      );
    } catch {
      return false;
    }
  })();
  const activePreset =
    draft.translationProtocol === "deepseek" &&
    draft.translationUrl === DEEPSEEK_URL
      ? "deepseek"
      : draft.translationProtocol === "openai" &&
          draft.translationUrl === OPENAI_URL
        ? "openai"
        : null;

  function clearFieldError(field: FieldErrorKey) {
    setFieldErrors((prev) => {
      if (!prev[field]) return prev;
      const next = { ...prev };
      delete next[field];
      return next;
    });
  }

  function updateConnection(next: Settings) {
    requestVersion.current++;
    setDraft(next);
    setModels([]);
    setError("");
    setFieldErrors({});
    setFetching(false);
  }

  function changeConnection(update: Partial<Settings>) {
    updateConnection({ ...draft, ...update });
  }

  async function getModels() {
    const version = ++requestVersion.current;
    setFetching(true);
    setError("");
    let baseUrl = "";
    try {
      baseUrl = normalizeTranslationUrl(
        draft.translationUrl,
        draft.translationProtocol,
      );
      clearFieldError("translationUrl");
    } catch (e) {
      if (version === requestVersion.current) {
        setFetching(false);
        setFieldErrors((prev) => ({
          ...prev,
          translationUrl: formatUrlError(e),
        }));
        focusUrlField();
      }
      return;
    }
    try {
      const pool = new TranslationKeyPool(
        translationKeys(draft),
        draft.translationConcurrency,
      );
      const data = await pool.run((key) =>
        api<{ models: string[] }>("/api/translate/models", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(key ? { "x-translation-key": key } : {}),
          },
          body: JSON.stringify({
            protocol: draft.translationProtocol,
            baseUrl,
          }),
          timeoutMs: 25000,
        }),
      );
      if (version !== requestVersion.current) return;
      setModels(data.models);
      clearFieldError("translationModel");
      setDraft((d) => ({
        ...d,
        translationUrl: baseUrl,
        translationModel: data.models.includes(d.translationModel)
          ? d.translationModel
          : data.models[0],
      }));
    } catch (e) {
      if (version === requestVersion.current)
        setError(e instanceof Error ? e.message : "获取模型失败，请重试。");
    } finally {
      if (version === requestVersion.current) setFetching(false);
    }
  }

  return (
    <>
      <DialogTitle>{dialogTitle}</DialogTitle>
      <DialogDescription>{dialogDescription}</DialogDescription>
      {recoveryMode ? (
        <div className="setup-banner recovery-banner" role="status">
          <Info size={16} aria-hidden="true" />
          <span>
            当前正在分段转写录音中。可在此更新 Google AI Studio API
            Key，保存后将立即重试 Gemini Live 实时转写，无需停止听讲。
          </span>
        </div>
      ) : intentConfig.bannerMessage ? (
        <div className="setup-banner" role="alert">
          <AlertTriangle size={16} aria-hidden="true" />
          <span>{intentConfig.bannerMessage}</span>
        </div>
      ) : null}
      <form
        className="connection-form"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          const nextErrors: Partial<Record<FieldErrorKey, string>> = {};
          const geminiKey = draft.geminiKey.trim();
          if (recoveryMode) {
            if (!geminiKey && !configured.gemini) {
              nextErrors.geminiKey = "请填写 Google AI Studio API Key（Gemini）。";
              setFieldErrors(nextErrors);
              setError("");
              geminiKeyInputRef.current?.focus();
              return;
            }
            setFieldErrors({});
            setError("");
            try {
              onApply(
                {
                  ...settings,
                  geminiKey,
                },
                false,
              );
            } catch {
              setError(
                "浏览器未允许保存设置，请检查浏览器存储权限。当前填写内容仍保留在页面。",
              );
            }
            return;
          }
          const requiresGeminiKey =
            showGeminiKeyField &&
            (Boolean(missingKeys?.gemini) ||
              entryIntent === "live-start" ||
              entryIntent === "import");
          if (requiresGeminiKey && !geminiKey && !configured.gemini) {
            nextErrors.geminiKey = "请填写 Google AI Studio API Key（Gemini）。";
          }

          let translationUrl = "";
          try {
            translationUrl = normalizeTranslationUrl(
              draft.translationUrl,
              draft.translationProtocol,
            );
          } catch (err) {
            nextErrors.translationUrl = formatUrlError(err);
          }

          const keys = translationKeys(draft);
          if (
            keys.length > 16 ||
            keys.some((key) => key.length > 512 || /[\r\n]/.test(key))
          ) {
            nextErrors.deepseekKey =
              "最多填写 16 个有效 API Key，每个不超过 512 字符。";
          } else if (!serverKey && !keys.length) {
            nextErrors.deepseekKey = "请为翻译与总结模型服务填写 API Key。";
          }

          if (!draft.translationModel.trim()) {
            nextErrors.translationModel = "请选择或填写翻译与总结模型。";
          }

          const customVocabulary = draft.customVocabulary ?? "";
          if (customVocabulary.length > MAX_CUSTOM_VOCABULARY_LENGTH) {
            nextErrors.customVocabulary = `自定义词汇提示不能超过 ${MAX_CUSTOM_VOCABULARY_LENGTH} 个字符。`;
          }

          if (Object.keys(nextErrors).length > 0) {
            setFieldErrors(nextErrors);
            setError("");
            if (nextErrors.translationUrl) {
              setAdvancedOpen(true);
            }
            if (nextErrors.geminiKey) {
              geminiKeyInputRef.current?.focus();
            } else if (nextErrors.deepseekKey) {
              keyInputRef.current?.focus();
            } else if (nextErrors.translationModel) {
              modelInputRef.current?.focus();
            } else if (nextErrors.customVocabulary) {
              customVocabInputRef.current?.focus();
            } else if (nextErrors.translationUrl) {
              focusUrlField();
            }
            return;
          }

          setFieldErrors({});
          setError("");
          try {
            const preservedLiveFields = showLiveControls
              ? {
                  deviceId: draft.deviceId,
                  mode: draft.mode,
                  liveModel: draft.liveModel,
                  chunkModel: draft.chunkModel,
                }
              : {
                  deviceId: settings.deviceId,
                  mode: settings.mode,
                  liveModel: settings.liveModel,
                  chunkModel: settings.chunkModel,
                };
            onApply(
              {
                ...draft,
                ...preservedLiveFields,
                customVocabulary,
                geminiKey: showGeminiKeyField ? geminiKey : settings.geminiKey,
                translationUrl,
                translationModel: draft.translationModel.trim(),
                deepseekKey: keys[0] || "",
                translationKeys: keys.slice(1),
              },
              intentConfig.shouldContinue,
            );
          } catch {
            setError(
              "浏览器未允许保存设置，请检查浏览器存储权限。当前填写内容仍保留在页面。",
            );
          }
        }}
      >
        {showGeminiKeyField && (
          <Field
            className="field"
            data-invalid={Boolean(fieldErrors.geminiKey) || undefined}
          >
            <FieldLabel htmlFor={geminiKeyId}>
              Google AI Studio API Key
            </FieldLabel>
            <div
              className={
                "gemini-key-input-wrap" + (recoveryMode ? " is-recovery" : "")
              }
            >
              <input
                ref={geminiKeyInputRef}
                id={geminiKeyId}
                type={showGeminiKey ? "text" : "password"}
                autoComplete="off"
                disabled={geminiKeyDisabled}
                aria-invalid={Boolean(fieldErrors.geminiKey) || undefined}
                aria-describedby={
                  fieldErrors.geminiKey ? geminiKeyErrorId : undefined
                }
                placeholder={
                  configured.gemini ? "服务端已配置，可留空" : "输入 Gemini API Key"
                }
                value={draft.geminiKey}
                onChange={(e) => {
                  clearFieldError("geminiKey");
                  setDraft({ ...draft, geminiKey: e.target.value });
                }}
              />
              <button
                type="button"
                className="key-visibility-btn"
                disabled={geminiKeyDisabled}
                aria-label={
                  showGeminiKey ? "隐藏 Gemini API Key" : "显示 Gemini API Key"
                }
                aria-pressed={showGeminiKey}
                onClick={() => setShowGeminiKey((prev) => !prev)}
              >
                {showGeminiKey ? (
                  <EyeOff size={16} aria-hidden="true" />
                ) : (
                  <Eye size={16} aria-hidden="true" />
                )}
              </button>
            </div>
            <FieldError id={geminiKeyErrorId} className="form-error">
              {fieldErrors.geminiKey}
            </FieldError>
          </Field>
        )}
        <fieldset
          className="translation-settings"
          disabled={translationDisabled}
        >
          <legend>
            <span>翻译与总结模型服务</span>
            {recoveryMode && (
              <span className="locked-badge">
                <Lock size={11} aria-hidden="true" />
                已锁定
              </span>
            )}
          </legend>
          <div className="preset-row">
            <span className="preset-label">服务预设</span>
            <div className="provider-presets">
              <button
                type="button"
                className={
                  "preset-chip" + (activePreset === "deepseek" ? " active" : "")
                }
                aria-pressed={activePreset === "deepseek"}
                onClick={() =>
                  updateConnection(
                    applyTranslationPreset(draft, "deepseek", PRESET_URLS),
                  )
                }
              >
                DeepSeek 官方
              </button>
              <button
                type="button"
                className={
                  "preset-chip" + (activePreset === "openai" ? " active" : "")
                }
                aria-pressed={activePreset === "openai"}
                onClick={() =>
                  updateConnection(
                    applyTranslationPreset(draft, "openai", PRESET_URLS),
                  )
                }
              >
                OpenAI 官方
              </button>
            </div>
          </div>
          <Field
            className="field"
            data-invalid={Boolean(fieldErrors.deepseekKey) || undefined}
          >
            <div className="field-header">
              <FieldLabel htmlFor={keysId}>
                翻译与总结 API Key（支持换行或逗号填写多个）
              </FieldLabel>
              <label className="settings-toggle">
                <input
                  type="checkbox"
                  checked={showKeys}
                  onChange={(e) => {
                    const checked = e.target.checked;
                    setShowKeys(checked);
                    if (showGeminiKeyField) setShowGeminiKey(checked);
                  }}
                />
                显示密钥
              </label>
            </div>
            <textarea
              ref={keyInputRef}
              id={keysId}
              rows={2}
              maxLength={16384}
              className={"key-list-input" + (showKeys ? "" : " masked")}
              autoComplete="off"
              aria-invalid={Boolean(fieldErrors.deepseekKey) || undefined}
              aria-describedby={
                fieldErrors.deepseekKey ? keysErrorId : undefined
              }
              value={draft.deepseekKey}
              placeholder={
                serverKey
                  ? "服务端 DeepSeek 已配置，可留空"
                  : "输入翻译与总结服务对应的 API Key"
              }
              onChange={(e) =>
                changeConnection({
                  deepseekKey: e.target.value,
                  translationKeys: [],
                })
              }
            />
            <FieldError id={keysErrorId} className="form-error">
              {fieldErrors.deepseekKey}
            </FieldError>
          </Field>
          <div className="model-row">
            <Field
              className="field"
              data-invalid={Boolean(fieldErrors.translationModel) || undefined}
            >
              <FieldLabel htmlFor={modelId}>翻译与总结模型名称</FieldLabel>
              <input
                ref={modelInputRef}
                id={modelId}
                required
                maxLength={200}
                aria-invalid={
                  Boolean(fieldErrors.translationModel) || undefined
                }
                aria-describedby={
                  fieldErrors.translationModel ? modelErrorId : undefined
                }
                value={draft.translationModel}
                placeholder="获取后选择，也可手动填写"
                onChange={(e) => {
                  clearFieldError("translationModel");
                  setDraft({ ...draft, translationModel: e.target.value });
                }}
              />
              <FieldError id={modelErrorId} className="form-error">
                {fieldErrors.translationModel}
              </FieldError>
            </Field>
            <button
              type="button"
              className="outline-btn"
              disabled={
                fetching || (!translationKeys(draft).length && !serverKey)
              }
              onClick={() => void getModels()}
            >
              <RefreshCw
                size={15}
                aria-hidden="true"
                className={fetching ? "spin" : ""}
              />
              {fetching ? "获取中…" : "获取模型列表"}
            </button>
          </div>
          {models.length > 0 && (
            <Field className="field">
              <FieldLabel htmlFor={availableModelsId}>可用模型</FieldLabel>
              <select
                id={availableModelsId}
                aria-describedby={availableModelsHelpId}
                value={
                  models.includes(draft.translationModel)
                    ? draft.translationModel
                    : ""
                }
                onChange={(e) => {
                  clearFieldError("translationModel");
                  setDraft({ ...draft, translationModel: e.target.value });
                }}
              >
                <option value="" disabled>
                  请选择模型
                </option>
                {models.map((id) => (
                  <option key={id} value={id}>
                    {id}
                  </option>
                ))}
              </select>
              <FieldDescription
                id={availableModelsHelpId}
                className="settings-help"
              >
                已获取 {models.length} 个模型，请选择支持文本对话和 JSON
                输出的模型。
              </FieldDescription>
            </Field>
          )}
        </fieldset>
        {showLiveControls && (
          <Field className="field">
            <FieldLabel htmlFor={deviceId}>麦克风设备</FieldLabel>
            <select
              id={deviceId}
              disabled={locked}
              value={draft.deviceId}
              onChange={(e) => setDraft({ ...draft, deviceId: e.target.value })}
            >
              <option value="">系统默认麦克风</option>
              {devices
                .filter((d) => d.deviceId && d.deviceId !== "default")
                .map((d, i) => (
                  <option value={d.deviceId} key={d.deviceId}>
                    {d.label || "麦克风 " + (i + 1)}
                  </option>
                ))}
            </select>
          </Field>
        )}
        <Field
          className="field"
          data-invalid={Boolean(fieldErrors.customVocabulary) || undefined}
        >
          <div className="field-header">
            <FieldLabel htmlFor={customVocabId}>
              自定义词汇与术语提示（可选）
            </FieldLabel>
            <span className="vocab-counter" aria-live="polite">
              {(draft.customVocabulary ?? "").length} /{" "}
              {MAX_CUSTOM_VOCABULARY_LENGTH}
            </span>
          </div>
          <textarea
            ref={customVocabInputRef}
            id={customVocabId}
            rows={3}
            maxLength={MAX_CUSTOM_VOCABULARY_LENGTH}
            className="vocab-input"
            disabled={locked}
            aria-invalid={Boolean(fieldErrors.customVocabulary) || undefined}
            aria-describedby={joinDescribedBy(
              customVocabHelpId,
              fieldErrors.customVocabulary ? customVocabErrorId : undefined,
            )}
            placeholder="例如：CUDA, backpropagation = 反向传播&#10;eigenvalue = 特征值, Transformer"
            value={draft.customVocabulary ?? ""}
            onChange={(e) => {
              clearFieldError("customVocabulary");
              setDraft({ ...draft, customVocabulary: e.target.value });
            }}
          />
          <FieldDescription id={customVocabHelpId} className="settings-help">
            可按行或逗号列出课程缩写、专有名词及期望译法（如 CUDA,
            backpropagation = 反向传播），将仅作为只读术语参考用于实时转写、导入转写与中文翻译；留空则不发送。
          </FieldDescription>
          <FieldError id={customVocabErrorId} className="form-error">
            {fieldErrors.customVocabulary}
          </FieldError>
        </Field>
        {scope !== "summary" && (
          <Field className="field">
            <label className="settings-toggle">
              <input
                type="checkbox"
                disabled={locked}
                checked={draft.retainLocalAudio}
                onChange={(e) =>
                  setDraft({ ...draft, retainLocalAudio: e.target.checked })
                }
              />
              在浏览器本地保留录音与导入音频（用于详情页回放）
            </label>
            <FieldDescription className="settings-help">
              默认关闭。开启后，实时听讲录音与导入的音视频会保存在当前浏览器本地存储中，不会上传到远端；可随时在课堂详情页底部播放器点击“删除本地录音”或清除站点数据来清理。
            </FieldDescription>
          </Field>
        )}
        <Collapsible
          open={advancedOpen}
          onOpenChange={setAdvancedOpen}
          className="advanced-settings"
        >
          <CollapsibleTrigger asChild>
            <button type="button" className="advanced-trigger">
              <span>
                <SlidersHorizontal size={15} aria-hidden="true" />
                高级设置
              </span>
              <span className="advanced-trigger-hint">
                {advancedHint}
                <ChevronDown
                  size={15}
                  className={
                    "advanced-chevron" + (advancedOpen ? " open" : "")
                  }
                  aria-hidden="true"
                />
              </span>
            </button>
          </CollapsibleTrigger>
          <CollapsibleContent className="advanced-content">
            {showLiveControls && (
              <>
                <div className="settings-grid">
                  <Field className="field">
                    <FieldLabel htmlFor={modeId}>转写方式</FieldLabel>
                    <select
                      id={modeId}
                      disabled={locked}
                      aria-describedby={modeHelpId}
                      value={draft.mode}
                      onChange={(e) =>
                        setDraft({
                          ...draft,
                          mode: e.target.value as Settings["mode"],
                        })
                      }
                    >
                      <option value="live">Live 实时流式（默认推荐）</option>
                      <option value="chunks">
                        兼容分段（不推荐）· 最长约 6 秒
                      </option>
                    </select>
                  </Field>
                  <Field className="field">
                    <FieldLabel htmlFor={geminiModelId}>
                      Gemini 转写模型
                    </FieldLabel>
                    <input
                      id={geminiModelId}
                      disabled={locked}
                      value={
                        draft.mode === "live"
                          ? draft.liveModel
                          : draft.chunkModel
                      }
                      onChange={(e) =>
                        setDraft({
                          ...draft,
                          ...(draft.mode === "live"
                            ? { liveModel: e.target.value }
                            : { chunkModel: e.target.value }),
                        })
                      }
                    />
                  </Field>
                </div>
                {draft.mode === "chunks" ? (
                  <p id={modeHelpId} className="chunk-warning" role="note">
                    <AlertTriangle size={14} aria-hidden="true" />
                    <span>
                      不推荐使用分段转写模式：gemini-3.5-transcribe 在 Google AI
                      Studio 免费层级用量较少，建议切回默认的 Live 实时流式模式。
                    </span>
                  </p>
                ) : (
                  <FieldDescription id={modeHelpId} className="settings-help">
                    默认使用 gemini-3.5-transcribe-live 实时转写（AI Studio
                    免费层级无限额）；不推荐使用分段转写模式。
                  </FieldDescription>
                )}
              </>
            )}
            <Field className="field">
              <FieldLabel htmlFor={protocolId}>接口格式</FieldLabel>
              <select
                id={protocolId}
                disabled={translationDisabled}
                value={draft.translationProtocol}
                onChange={(e) => {
                  const translationProtocol = e.target
                    .value as TranslationProtocol;
                  updateConnection(
                    applyTranslationProtocol(
                      draft,
                      translationProtocol,
                      PRESET_URLS,
                    ),
                  );
                }}
              >
                <option value="deepseek">DeepSeek 兼容</option>
                <option value="openai">OpenAI 兼容</option>
              </select>
            </Field>
            <Field
              className="field"
              data-invalid={Boolean(fieldErrors.translationUrl) || undefined}
            >
              <FieldLabel htmlFor={urlId}>
                {draft.translationProtocol === "openai"
                  ? "接口网址"
                  : "接口基础网址"}
              </FieldLabel>
              <input
                ref={urlInputRef}
                id={urlId}
                type="url"
                required
                disabled={translationDisabled}
                aria-invalid={Boolean(fieldErrors.translationUrl) || undefined}
                aria-describedby={joinDescribedBy(
                  draft.translationProtocol === "openai" && urlHelpId,
                  fieldErrors.translationUrl ? urlErrorId : undefined,
                )}
                placeholder={
                  draft.translationProtocol === "openai"
                    ? "https://api.example.com/v1/chat/completions"
                    : "https://api.example.com/v1"
                }
                value={draft.translationUrl}
                onChange={(e) =>
                  changeConnection({ translationUrl: e.target.value })
                }
              />
              {draft.translationProtocol === "openai" && (
                <FieldDescription id={urlHelpId} className="settings-help">
                  可填写基础网址或完整 /v1/chat/completions
                  地址。完整聊天地址会直接用于翻译，不会移除或重复添加路径；模型列表使用同一路径下的
                  /models。
                </FieldDescription>
              )}
              <FieldError id={urlErrorId} className="form-error">
                {fieldErrors.translationUrl}
              </FieldError>
            </Field>
            <label className="settings-toggle">
              <input
                type="checkbox"
                disabled={translationDisabled}
                checked={draft.translationStream}
                onChange={(e) =>
                  setDraft({ ...draft, translationStream: e.target.checked })
                }
              />
              启用流式传输
            </label>
            <Field className="field">
              <FieldLabel htmlFor={thinkingId}>思考模式</FieldLabel>
              <select
                id={thinkingId}
                disabled={translationDisabled}
                aria-describedby={thinkingHelpId}
                value={
                  !draft.translationThinkingControl
                    ? "default"
                    : draft.translationThinking
                      ? "enabled"
                      : "disabled"
                }
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    translationThinking: e.target.value === "enabled",
                    translationThinkingControl: e.target.value !== "default",
                  })
                }
              >
                <option value="default">默认兼容设置</option>
                <option value="disabled">关闭思考</option>
                <option value="enabled">开启思考</option>
              </select>
              <FieldDescription id={thinkingHelpId} className="settings-help">
                原文收到后立即翻译，初译先显示；随后结合相邻已完成译文断句、拼接与润色。流式传输显示生成进度。默认兼容设置下
                DeepSeek 关闭思考，OpenAI
                兼容接口跟随模型默认；显式开关分别发送对应思考参数，需模型支持。中转站不支持
                reasoning_effort 时请选默认兼容设置。
              </FieldDescription>
            </Field>
            <Field className="field">
              <FieldLabel htmlFor={concurrencyId}>翻译最大并发</FieldLabel>
              <select
                id={concurrencyId}
                disabled={translationDisabled}
                aria-describedby={concurrencyHelpId}
                value={draft.translationConcurrency}
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    translationConcurrency: Number(e.target.value),
                  })
                }
              >
                {[1, 2, 3, 4, 5, 6].map((n) => (
                  <option key={n} value={n}>
                    {n} 个请求
                  </option>
                ))}
              </select>
              <FieldDescription
                id={concurrencyHelpId}
                className="settings-help"
              >
                已填写 {translationKeys(draft).length} 个不同密钥；每个密钥同时最多
                1
                个请求，实际并发不超过密钥数。空闲密钥轮换使用，限流或网络失败后冷却
                30 秒，每个请求最多尝试 3
                个密钥。新片段立即请求初译，空闲时再整理已完成译文。
              </FieldDescription>
            </Field>
          </CollapsibleContent>
        </Collapsible>
        <p className="settings-help">
          点击“{submitLabel}
          ”后将同步保存到当前浏览器并立即生效；直接关闭不会修改已保存的设置。密钥仅保存在此浏览器本地存储，不写入课堂记录。
        </p>
        {recoveryMode ? (
          <p className="settings-help recovery-lock-note">
            <Lock size={13} aria-hidden="true" />
            <span>
              其他连接设置与录音参数在听讲期间已锁定，如需修改请先停止听讲。
            </span>
          </p>
        ) : locked ? (
          <p className="settings-help">
            {scope === "import"
              ? "正在导入音视频，请等待完成或取消后再更改连接设置。"
              : "请先停止听讲后再更改连接设置。"}
          </p>
        ) : effectiveProviderLockReason === "summary" ? (
          <p className="settings-help">
            正在生成课堂总结；模型服务参数已锁定，请等待总结完成或停止后再修改。
          </p>
        ) : effectiveProviderLockReason === "translation" ? (
          <p className="settings-help">
            翻译队列仍在后台同步；当前可切换转写方式与录音设置，翻译与总结模型服务参数需等待同步完成后修改。
          </p>
        ) : null}
        <FieldError className="form-error">{error}</FieldError>
        <div className="connection-actions">
          <button
            type="submit"
            className="primary-btn"
            disabled={geminiKeyDisabled || fetching}
          >
            {recoveryMode ? (
              <RefreshCw size={15} aria-hidden="true" />
            ) : intentConfig.submitIcon === "play" ? (
              <Play size={15} aria-hidden="true" />
            ) : intentConfig.submitIcon === "sparkles" ? (
              <Sparkles size={15} aria-hidden="true" />
            ) : (
              <Check size={15} aria-hidden="true" />
            )}
            {submitLabel}
          </button>
          <AlertDialog
            open={clearConfirmOpen}
            onOpenChange={setClearConfirmOpen}
          >
            <AlertDialogTrigger asChild>
              <Button
                type="button"
                variant="destructive"
                className="clear-settings-btn"
                disabled={translationDisabled || fetching}
              >
                <Trash2 size={15} aria-hidden="true" />
                清除已保存的设置与密钥
              </Button>
            </AlertDialogTrigger>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>确认清除已保存的设置与密钥？</AlertDialogTitle>
                <AlertDialogDescription>
                  此操作会从当前浏览器删除已保存的 Gemini API Key、翻译与总结 API
                  Key 及所有连接参数，并恢复为默认设置。清除后需重新填写密钥才能继续听讲或生成总结。
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>取消</AlertDialogCancel>
                <AlertDialogAction
                  className={buttonVariants({ variant: "destructive" })}
                  onClick={() => {
                    try {
                      const reset = onClear();
                      requestVersion.current++;
                      setDraft(reset);
                      setModels([]);
                      setError("");
                      setFieldErrors({});
                    } catch {
                      setError("浏览器未允许清除设置，请检查存储权限后重试。");
                    }
                  }}
                >
                  确认清除
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        </div>
      </form>
    </>
  );
}
