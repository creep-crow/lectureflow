"use client";
import { memo, useRef, useState, useSyncExternalStore } from "react";
import {
  AlertTriangle,
  Download,
  Pause,
  Play,
  RotateCcw,
  RotateCw,
  Trash2,
  Upload,
  VolumeX,
  X,
} from "lucide-react";
import type { PlaybackTimeStore } from "@/hooks/use-record-audio-player";
import { formatTime } from "@/lib/classroom-types";
import { MEDIA_FILE_ACCEPT } from "@/lib/media-import";

const EMPTY_SUBSCRIBE = () => () => {};
const ZERO_SNAPSHOT = () => 0;

export type RecordAudioPlayerProps = {
  playing: boolean;
  currentTimeMs?: number;
  playbackTimeStore?: PlaybackTimeStore;
  durationMs: number;
  playbackRate: number;
  sessionCount?: number;
  deleting?: boolean;
  warning?: string | null;
  onDismissWarning?: () => void;
  onTogglePlay: () => void;
  onSeekMs: (ms: number) => void;
  onSkipSeconds: (deltaSeconds: number) => void;
  onCycleSpeed: () => void;
  onDownload: () => void;
  onDelete: () => void | Promise<void>;
};

const RecordAudioProgress = memo(function RecordAudioProgress({
  currentTimeMs,
  playbackTimeStore,
  durationMs,
  onSeekMs,
}: {
  currentTimeMs?: number;
  playbackTimeStore?: PlaybackTimeStore;
  durationMs: number;
  onSeekMs: (ms: number) => void;
}) {
  const subscribedTimeMs = useSyncExternalStore(
    playbackTimeStore ? playbackTimeStore.subscribe : EMPTY_SUBSCRIBE,
    playbackTimeStore ? playbackTimeStore.getSnapshot : ZERO_SNAPSHOT,
    playbackTimeStore ? playbackTimeStore.getServerSnapshot : ZERO_SNAPSHOT,
  );
  const effectiveCurrentTimeMs = playbackTimeStore
    ? subscribedTimeMs
    : (currentTimeMs ?? 0);

  const safeDurationMs = Math.max(0, Number.isFinite(durationMs) ? durationMs : 0);
  const safeCurrentMs = Math.max(
    0,
    Math.min(
      safeDurationMs > 0 ? safeDurationMs : Number.MAX_SAFE_INTEGER,
      Number.isFinite(effectiveCurrentTimeMs) ? effectiveCurrentTimeMs : 0,
    ),
  );
  const maxSeconds = safeDurationMs > 0 ? safeDurationMs / 1000 : 0;
  const currentSeconds = safeCurrentMs / 1000;
  const progressPct =
    maxSeconds > 0 ? Math.min(100, Math.max(0, (currentSeconds / maxSeconds) * 100)) : 0;

  return (
    <>
      <span className="record-audio-time is-current" aria-label="当前播放时间">
        {formatTime(safeCurrentMs)}
      </span>

      <div className="record-audio-slider-wrap">
        <input
          type="range"
          className="record-audio-slider"
          min={0}
          max={maxSeconds > 0 ? maxSeconds : 1}
          step={0.1}
          value={maxSeconds > 0 ? currentSeconds : 0}
          disabled={maxSeconds <= 0}
          aria-label="音频播放进度"
          aria-valuetext={`${formatTime(safeCurrentMs)} / ${formatTime(safeDurationMs)}`}
          style={{
            background: `linear-gradient(to right, var(--primary) ${progressPct}%, #c8d5ce ${progressPct}%)`,
          }}
          onChange={(e) => {
            const nextSec = Number(e.target.value);
            if (Number.isFinite(nextSec)) {
              onSeekMs(Math.round(nextSec * 1000));
            }
          }}
        />
      </div>

      <span className="record-audio-time is-total" aria-label="音频总时长">
        {formatTime(safeDurationMs)}
      </span>
    </>
  );
});

export const RecordAudioPlayer = memo(function RecordAudioPlayer({
  playing,
  currentTimeMs,
  playbackTimeStore,
  durationMs,
  playbackRate,
  sessionCount = 1,
  deleting = false,
  warning,
  onDismissWarning,
  onTogglePlay,
  onSeekMs,
  onSkipSeconds,
  onCycleSpeed,
  onDownload,
  onDelete,
}: RecordAudioPlayerProps) {
  const [confirmDelete, setConfirmDelete] = useState(false);

  return (
    <footer
      className="record-audio-player"
      role="region"
      aria-label="课堂音频播放器"
      data-segment-edit-control="true"
    >
      {warning && (
        <div className="record-audio-warning" role="status">
          <span className="record-audio-warning-copy">
            <AlertTriangle size={14} aria-hidden="true" />
            {warning}
          </span>
          {onDismissWarning && (
            <button
              type="button"
              className="icon-btn record-audio-warning-close"
              aria-label="关闭音频提示"
              onClick={onDismissWarning}
            >
              <X size={14} aria-hidden="true" />
            </button>
          )}
        </div>
      )}
      <div className="record-audio-player-inner">
        <button
          type="button"
          className="record-audio-play-btn"
          aria-label={playing ? "暂停播放" : "开始播放"}
          title={playing ? "暂停 (Space)" : "播放 (Space)"}
          onMouseDown={(e) => {
            if (e.button === 0) e.preventDefault();
          }}
          onClick={onTogglePlay}
        >
          {playing ? (
            <Pause size={18} aria-hidden="true" />
          ) : (
            <Play size={18} aria-hidden="true" className="record-audio-play-icon" />
          )}
        </button>

        <div className="record-audio-skip-group">
          <button
            type="button"
            className="record-audio-skip-btn"
            aria-label="后退 5 秒"
            title="后退 5 秒 (←)"
            onMouseDown={(e) => {
              if (e.button === 0) e.preventDefault();
            }}
            onClick={() => onSkipSeconds(-5)}
          >
            <RotateCcw size={16} aria-hidden="true" />
            <span className="record-audio-skip-num" aria-hidden="true">
              5
            </span>
          </button>
          <button
            type="button"
            className="record-audio-skip-btn"
            aria-label="前进 5 秒"
            title="前进 5 秒 (→)"
            onMouseDown={(e) => {
              if (e.button === 0) e.preventDefault();
            }}
            onClick={() => onSkipSeconds(5)}
          >
            <RotateCw size={16} aria-hidden="true" />
            <span className="record-audio-skip-num" aria-hidden="true">
              5
            </span>
          </button>
        </div>

        <RecordAudioProgress
          currentTimeMs={currentTimeMs}
          playbackTimeStore={playbackTimeStore}
          durationMs={durationMs}
          onSeekMs={onSeekMs}
        />

        <button
          type="button"
          className="record-audio-speed-btn"
          aria-label={`播放倍速 ${playbackRate}x，点击切换`}
          title="切换播放倍速"
          onMouseDown={(e) => {
            if (e.button === 0) e.preventDefault();
          }}
          onClick={onCycleSpeed}
        >
          {playbackRate}x
        </button>

        <button
          type="button"
          className="record-audio-icon-btn"
          aria-label={
            sessionCount > 1
              ? `分段下载音频（共 ${sessionCount} 段）`
              : "下载音频"
          }
          title={
            sessionCount > 1
              ? `分段下载音频（共 ${sessionCount} 段，每段为独立完整文件）`
              : "下载音频"
          }
          onClick={onDownload}
        >
          <Download size={18} aria-hidden="true" />
        </button>

        {confirmDelete ? (
          <div className="record-audio-delete-confirm" role="group" aria-label="确认删除本地录音">
            <button
              type="button"
              className="record-audio-confirm-btn"
              disabled={deleting}
              onClick={() => {
                setConfirmDelete(false);
                void onDelete();
              }}
            >
              {deleting ? "删除中…" : "确认删除"}
            </button>
            <button
              type="button"
              className="record-audio-cancel-btn"
              disabled={deleting}
              onClick={() => setConfirmDelete(false)}
            >
              取消
            </button>
          </div>
        ) : (
          <button
            type="button"
            className="record-audio-icon-btn is-danger"
            aria-label="删除本地录音"
            title="删除本地录音（保留转写与笔记）"
            disabled={deleting}
            onClick={() => setConfirmDelete(true)}
          >
            <Trash2 size={18} aria-hidden="true" />
          </button>
        )}
      </div>
    </footer>
  );
});

export type MissingAudioPromptProps = {
  attaching?: boolean;
  warning?: string | null;
  onDismissWarning?: () => void;
  onAttachFile: (file: File) => void | Promise<void>;
};

export function MissingAudioPrompt({
  attaching = false,
  warning,
  onDismissWarning,
  onAttachFile,
}: MissingAudioPromptProps) {
  const inputRef = useRef<HTMLInputElement>(null);

  return (
    <div className="record-audio-missing" role="region" aria-label="本地音频状态">
      <div className="record-audio-missing-main">
        <VolumeX size={16} aria-hidden="true" className="record-audio-missing-icon" />
        <span>
          当前浏览器未保存本堂课的本地录音，可从本地关联音频文件以同步回放。
        </span>
      </div>
      <div className="record-audio-missing-actions">
        <input
          ref={inputRef}
          type="file"
          accept={MEDIA_FILE_ACCEPT}
          className="sr-only"
          aria-label="选择本地音频文件"
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = "";
            if (file) {
              void onAttachFile(file);
            }
          }}
        />
        <button
          type="button"
          className="outline-btn record-audio-attach-btn"
          disabled={attaching}
          onClick={() => inputRef.current?.click()}
        >
          <Upload size={14} aria-hidden="true" />
          {attaching ? "正在关联…" : "关联本地音频"}
        </button>
      </div>
      {warning && (
        <div className="record-audio-missing-warning" role="status">
          <span>
            <AlertTriangle size={14} aria-hidden="true" />
            {warning}
          </span>
          {onDismissWarning && (
            <button
              type="button"
              className="icon-btn record-audio-warning-close"
              aria-label="关闭音频提示"
              onClick={onDismissWarning}
            >
              <X size={14} aria-hidden="true" />
            </button>
          )}
        </div>
      )}
    </div>
  );
}
