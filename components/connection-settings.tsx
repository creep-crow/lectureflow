"use client";
import { useState, useRef } from "react";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  Play,
  RefreshCw,
  SlidersHorizontal,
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
import type { Settings } from "@/hooks/use-classroom";
import {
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

function missingKeysMessage(missing: MissingConnectionKeys) {
  const items: string[] = [];
  if (missing.gemini) items.push("Google AI Studio API Key（Gemini 转写）");
  if (missing.translation) items.push("翻译 API Key");
  return `开始听讲前，请先填写 ${items.join(" 和 ")}。保存后将立即开始听讲。`;
}

export function ConnectionSettings({
  settings,
  configured,
  missingKeys,
  devices,
  locked,
  onApply,
  onClear,
}: {
  settings: Settings;
  configured: { gemini: boolean; deepseek: boolean };
  missingKeys?: MissingConnectionKeys | null;
  devices: MediaDeviceInfo[];
  locked: boolean;
  onApply: (settings: Settings, shouldStart?: boolean) => void;
  onClear: () => Settings;
}) {
  const [draft, setDraft] = useState<Settings>(() => ({
      ...settings,
      deepseekKey: [settings.deepseekKey, ...settings.translationKeys]
        .filter(Boolean)
        .join("\n"),
      translationKeys: [],
    })),
    [models, setModels] = useState<string[]>([]),
    [fetching, setFetching] = useState(false),
    [error, setError] = useState(""),
    [showKeys, setShowKeys] = useState(false),
    [advancedOpen, setAdvancedOpen] = useState(false),
    [clearConfirmOpen, setClearConfirmOpen] = useState(false);
  const requestVersion = useRef(0);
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

  function updateConnection(next: Settings) {
    requestVersion.current++;
    setDraft(next);
    setModels([]);
    setError("");
    setFetching(false);
  }

  function changeConnection(update: Partial<Settings>) {
    updateConnection({ ...draft, ...update });
  }

  async function getModels() {
    const version = ++requestVersion.current;
    setFetching(true);
    setError("");
    try {
      const baseUrl = normalizeTranslationUrl(
        draft.translationUrl,
        draft.translationProtocol,
      );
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
          signal: AbortSignal.timeout(25000),
        }),
      );
      if (version !== requestVersion.current) return;
      setModels(data.models);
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
      <DialogTitle>连接课堂模型</DialogTitle>
      <DialogDescription>
        Gemini 转写，所选接口翻译；ChatGPT 通过 MCP 总结课堂。
      </DialogDescription>
      {missingKeys && (
        <div className="setup-banner" role="alert">
          <AlertTriangle size={16} aria-hidden="true" />
          <span>{missingKeysMessage(missingKeys)}</span>
        </div>
      )}
      <form
        className="connection-form"
        onSubmit={(e) => {
          e.preventDefault();
          setError("");
          try {
            const geminiKey = draft.geminiKey.trim();
            if (missingKeys && !geminiKey && !configured.gemini) {
              throw new Error("请填写 Google AI Studio API Key（Gemini）。");
            }
            if (!draft.translationModel.trim()) {
              throw new Error("请选择或填写翻译模型。");
            }
            let translationUrl: string;
            try {
              translationUrl = normalizeTranslationUrl(
                draft.translationUrl,
                draft.translationProtocol,
              );
            } catch (urlError) {
              setAdvancedOpen(true);
              throw urlError;
            }
            const keys = translationKeys(draft);
            if (
              keys.length > 16 ||
              keys.some((key) => key.length > 512 || /[\r\n]/.test(key))
            ) {
              throw new Error(
                "最多填写 16 个有效 API Key，每个不超过 512 字符。",
              );
            }
            if (!serverKey && !keys.length) {
              throw new Error("请为所选翻译接口填写 API Key。");
            }
            try {
              onApply(
                {
                  ...draft,
                  geminiKey,
                  translationUrl,
                  translationModel: draft.translationModel.trim(),
                  deepseekKey: keys[0] || "",
                  translationKeys: keys.slice(1),
                },
                Boolean(missingKeys),
              );
            } catch {
              throw new Error(
                "浏览器未允许保存设置，请检查浏览器存储权限。当前填写内容仍保留在页面。",
              );
            }
          } catch (e) {
            setError((e as Error).message);
          }
        }}
      >
        <label className="field">
          Google AI Studio API Key
          <input
            type={showKeys ? "text" : "password"}
            autoComplete="off"
            disabled={locked}
            placeholder={
              configured.gemini ? "服务端已配置，可留空" : "输入 Gemini API Key"
            }
            value={draft.geminiKey}
            onChange={(e) => setDraft({ ...draft, geminiKey: e.target.value })}
          />
        </label>
        <fieldset className="translation-settings" disabled={locked}>
          <legend>翻译服务</legend>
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
          <div className="field">
            <div className="field-header">
              <label htmlFor="translation-api-keys">
                翻译 API Key（支持换行或逗号填写多个）
              </label>
              <label className="settings-toggle">
                <input
                  type="checkbox"
                  checked={showKeys}
                  onChange={(e) => setShowKeys(e.target.checked)}
                />
                显示密钥
              </label>
            </div>
            <textarea
              id="translation-api-keys"
              rows={2}
              maxLength={16384}
              className={"key-list-input" + (showKeys ? "" : " masked")}
              autoComplete="off"
              value={draft.deepseekKey}
              placeholder={
                serverKey
                  ? "服务端 DeepSeek 已配置，可留空"
                  : "输入此翻译服务对应的 API Key"
              }
              onChange={(e) =>
                changeConnection({
                  deepseekKey: e.target.value,
                  translationKeys: [],
                })
              }
            />
          </div>
          <div className="model-row">
            <label className="field">
              翻译模型名称
              <input
                required
                maxLength={200}
                value={draft.translationModel}
                placeholder="获取后选择，也可手动填写"
                onChange={(e) =>
                  setDraft({ ...draft, translationModel: e.target.value })
                }
              />
            </label>
            <button
              type="button"
              className="outline-btn"
              disabled={
                fetching || (!translationKeys(draft).length && !serverKey)
              }
              onClick={() => void getModels()}
            >
              <RefreshCw size={15} className={fetching ? "spin" : ""} />
              {fetching ? "获取中…" : "获取模型列表"}
            </button>
          </div>
          {models.length > 0 && (
            <label className="field">
              可用模型
              <select
                value={
                  models.includes(draft.translationModel)
                    ? draft.translationModel
                    : ""
                }
                onChange={(e) =>
                  setDraft({ ...draft, translationModel: e.target.value })
                }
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
              <span className="settings-help">
                已获取 {models.length} 个模型，请选择支持文本对话和 JSON
                输出的模型。
              </span>
            </label>
          )}
        </fieldset>
        <label className="field">
          麦克风设备
          <select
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
        </label>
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
                转写模式、自定义接口、流式、思考与并发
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
            <div className="settings-grid">
              <label className="field">
                转写方式
                <select
                  disabled={locked}
                  value={draft.mode}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      mode: e.target.value as Settings["mode"],
                    })
                  }
                >
                  <option value="live">Live 实时流式（默认推荐）</option>
                  <option value="chunks">兼容分段（不推荐）· 最长约 6 秒</option>
                </select>
              </label>
              <label className="field">
                Gemini 转写模型
                <input
                  disabled={locked}
                  value={
                    draft.mode === "live" ? draft.liveModel : draft.chunkModel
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
              </label>
            </div>
            {draft.mode === "chunks" ? (
              <p className="chunk-warning" role="note">
                <AlertTriangle size={14} aria-hidden="true" />
                <span>
                  不推荐使用分段转写模式：gemini-3.5-transcribe 在 Google AI
                  Studio 免费层级用量较少，建议切回默认的 Live 实时流式模式。
                </span>
              </p>
            ) : (
              <p className="settings-help">
                默认使用 gemini-3.5-transcribe-live 实时转写（AI Studio
                免费层级无限额）；不推荐使用分段转写模式。
              </p>
            )}
            <label className="field">
              接口格式
              <select
                disabled={locked}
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
            </label>
            <label className="field">
              {draft.translationProtocol === "openai"
                ? "接口网址"
                : "接口基础网址"}
              <input
                type="url"
                disabled={locked}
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
            </label>
            {draft.translationProtocol === "openai" && (
              <p className="settings-help">
                可填写基础网址或完整 /v1/chat/completions
                地址。完整聊天地址会直接用于翻译，不会移除或重复添加路径；模型列表使用同一路径下的
                /models。
              </p>
            )}
            <label className="settings-toggle">
              <input
                type="checkbox"
                disabled={locked}
                checked={draft.translationStream}
                onChange={(e) =>
                  setDraft({ ...draft, translationStream: e.target.checked })
                }
              />
              启用流式传输
            </label>
            <label className="field">
              思考模式
              <select
                disabled={locked}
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
            </label>
            <p className="settings-help">
              原文收到后立即翻译，初译先显示；随后结合相邻已完成译文断句、拼接与润色。流式传输显示生成进度。默认兼容设置下
              DeepSeek 关闭思考，OpenAI
              兼容接口跟随模型默认；显式开关分别发送对应思考参数，需模型支持。中转站不支持
              reasoning_effort 时请选默认兼容设置。
            </p>
            <label className="field">
              翻译最大并发
              <select
                disabled={locked}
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
            </label>
            <p className="settings-help">
              已填写 {translationKeys(draft).length} 个不同密钥；每个密钥同时最多
              1
              个请求，实际并发不超过密钥数。空闲密钥轮换使用，限流或网络失败后冷却
              30 秒，每个请求最多尝试 3
              个密钥。新片段立即请求初译，空闲时再整理已完成译文。
            </p>
          </CollapsibleContent>
        </Collapsible>
        <p className="settings-help">
          点击“{missingKeys ? "保存并开始听讲" : "保存并应用"}
          ”后将同步保存到当前浏览器并立即生效；直接关闭不会修改已保存的设置。密钥仅保存在此浏览器本地存储，不写入课堂记录。
        </p>
        {locked && (
          <p className="settings-help">请停止听讲并等待翻译完成后更改连接。</p>
        )}
        {error && (
          <p role="alert" className="form-error">
            {error}
          </p>
        )}
        <div className="connection-actions">
          <button
            type="submit"
            className="primary-btn"
            disabled={locked || fetching}
          >
            {missingKeys ? <Play size={15} /> : <Check size={15} />}
            {missingKeys ? "保存并开始听讲" : "保存并应用"}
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
                disabled={locked || fetching}
              >
                <Trash2 size={15} />
                清除已保存的设置与密钥
              </Button>
            </AlertDialogTrigger>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>确认清除已保存的设置与密钥？</AlertDialogTitle>
                <AlertDialogDescription>
                  此操作会从当前浏览器删除已保存的 Gemini API Key、翻译 API Key
                  及所有连接参数，并恢复为默认设置。清除后需重新填写密钥才能继续听讲。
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
