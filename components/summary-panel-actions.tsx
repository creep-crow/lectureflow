"use client";

import {
  AlertCircle,
  Loader2,
  Plug,
  RefreshCw,
  Settings2,
  Sparkles,
  Square,
} from "lucide-react";
import type { RecoveryError } from "@/lib/classroom-client";
import {
  NOTES_SYNC_BLOCKED_CODE,
  type SummaryProgressState,
} from "@/hooks/use-classroom-summary";

export const SUMMARY_DATA_DISCLOSURE =
  "生成总结会将本堂课的转写内容与个人笔记发送至当前已配置的翻译 / LLM 服务商。";

export function formatSummaryProgressText(
  progress: SummaryProgressState,
): string {
  if (
    progress.stage === "chunk" &&
    progress.chunkIndex &&
    progress.chunkTotal
  ) {
    return progress.thinking
      ? `正在思考分段要点（第 ${progress.chunkIndex}/${progress.chunkTotal} 段）…`
      : `正在分段梳理（第 ${progress.chunkIndex}/${progress.chunkTotal} 段）…`;
  }
  if (progress.stage === "synthesize") {
    return progress.thinking
      ? "正在思考最终总结…"
      : "正在汇总完整课堂总结…";
  }
  if (progress.thinking) {
    return "正在深度思考课堂脉络…";
  }
  if (progress.characters > 0) {
    return `正在生成课堂总结（已接收 ${progress.characters} 字）…`;
  }
  return "正在连接内置 AI 生成课堂总结…";
}

export interface SummaryActionControlsProps {
  hasAnalyses: boolean;
  generating: boolean;
  disabled: boolean;
  disabledReason?: string | null;
  progress: SummaryProgressState;
  error: RecoveryError | null;
  missingKeyPrompt: boolean;
  onGenerate: () => void;
  onStop: () => void;
  onOpenSettings: () => void;
  onOpenMcp: () => void;
  onOpenNotes?: () => void;
  layout?: "sidebar" | "record";
}

export function SummaryActionControls({
  hasAnalyses,
  generating,
  disabled,
  disabledReason,
  progress,
  error,
  missingKeyPrompt,
  onGenerate,
  onStop,
  onOpenSettings,
  onOpenMcp,
  onOpenNotes,
  layout = "sidebar",
}: SummaryActionControlsProps) {
  const isEmpty = !hasAnalyses;
  const barClass = isEmpty
    ? `summary-action-stack ${layout === "record" ? "is-record" : ""}`
    : `summary-action-bar ${layout === "record" ? "is-record" : ""}`;

  return (
    <div className="summary-controls-wrap">
      <div className={barClass}>
        {generating ? (
          <button
            type="button"
            className="primary-btn summary-primary-btn stop-btn"
            onClick={onStop}
          >
            <Square size={14} aria-hidden="true" />
            停止生成
          </button>
        ) : (
          <button
            type="button"
            className="primary-btn summary-primary-btn"
            disabled={disabled}
            onClick={onGenerate}
          >
            {hasAnalyses ? (
              <RefreshCw size={14} aria-hidden="true" />
            ) : (
              <Sparkles size={15} aria-hidden="true" />
            )}
            {hasAnalyses ? "重新生成" : "生成总结"}
          </button>
        )}
        <button
          type="button"
          className="outline-btn summary-mcp-btn"
          onClick={onOpenMcp}
        >
          <Plug size={14} aria-hidden="true" />
          连接外部 AI 助手
        </button>
      </div>

      <p className="summary-disclosure-text">{SUMMARY_DATA_DISCLOSURE}</p>

      {disabled && disabledReason && !generating && (
        <p className="summary-helper-text" role="status">
          {disabledReason}
        </p>
      )}

      {generating && (
        <div
          className="summary-progress-banner"
          role="status"
          aria-live="polite"
        >
          <Loader2
            size={14}
            className="summary-spinner"
            aria-hidden="true"
          />
          <span>{formatSummaryProgressText(progress)}</span>
        </div>
      )}

      {missingKeyPrompt && !generating && (
        <div className="summary-inline-alert" role="alert">
          <div className="summary-inline-alert-body">
            <AlertCircle size={15} aria-hidden="true" />
            <span>
              尚未配置翻译 / LLM API Key。请先在连接设置中填写 DeepSeek 或
              OpenAI 兼容接口密钥，保存后即可一键生成总结。
            </span>
          </div>
          <button
            type="button"
            className="outline-btn summary-settings-btn"
            onClick={onOpenSettings}
          >
            <Settings2 size={14} aria-hidden="true" />
            打开连接设置
          </button>
        </div>
      )}

      {error && !generating && (
        <div className="summary-inline-alert is-error" role="alert">
          <div className="summary-inline-alert-body">
            <AlertCircle size={15} aria-hidden="true" />
            <span>{error.message}</span>
          </div>
          {onOpenNotes && error.code === NOTES_SYNC_BLOCKED_CODE && (
            <button
              type="button"
              className="outline-btn summary-settings-btn"
              onClick={onOpenNotes}
            >
              前往我的笔记
            </button>
          )}
        </div>
      )}
    </div>
  );
}
