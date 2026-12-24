"use client";
import { useRef, useState } from "react";
import {
  AlertCircle,
  CheckCircle2,
  FileAudio,
  FileVideo,
  Loader2,
  Settings2,
  Upload,
} from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import { formatTime } from "@/lib/classroom-types";
import { toRecoveryError } from "@/lib/classroom-client";
import {
  IMPORT_CHUNK_SECONDS,
  MAX_IMPORT_DURATION_SECONDS,
  MAX_IMPORT_FILE_BYTES,
  MEDIA_FILE_ACCEPT,
  deriveClassroomTitle,
  formatFileSize,
  formatMediaDuration,
  isAbortError,
  validateMediaFile,
  type ImportDestination,
  type ImportPhase,
  type ImportPreview,
  type ImportProgressEvent,
  type ImportRunResult,
} from "@/lib/media-import";

export type ImportMediaDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  currentClassroomTitle?: string | null;
  canAppendCurrent?: boolean;
  missingGeminiKey?: boolean;
  onOpenSettings?: () => void;
  resolvePreviewChinese?: (segmentId: string) => string | undefined;
  onRunImport: (params: {
    file: File;
    title: string;
    destination: ImportDestination;
    onProgress: (event: ImportProgressEvent) => void;
  }) => Promise<ImportRunResult>;
  onCancelImport: () => void;
  onCompleted?: (result: ImportRunResult) => void;
  onOpenClassroom?: (classroomId: string) => void;
};

type ProgressState = {
  phase: ImportPhase;
  durationSeconds?: number;
  completedChunks: number;
  currentChunk: number;
  totalChunks: number;
  retrying?: boolean;
  classroomId?: string;
  savedSegments: number;
  preview?: ImportPreview;
};

const INITIAL_PROGRESS: ProgressState = {
  phase: "idle",
  completedChunks: 0,
  currentChunk: 0,
  totalChunks: 0,
  savedSegments: 0,
};

function computeProgressPercent(progress: ProgressState): number {
  switch (progress.phase) {
    case "idle":
      return 0;
    case "decoding":
      return 8;
    case "transcribing": {
      if (progress.totalChunks <= 0) return 12;
      const ratio = progress.completedChunks / progress.totalChunks;
      return Math.min(92, Math.max(12, Math.round(12 + ratio * 80)));
    }
    case "translating":
      return 96;
    case "completed":
      return 100;
    case "cancelled":
    case "error":
      if (progress.totalChunks > 0) {
        return Math.min(
          99,
          Math.round((progress.completedChunks / progress.totalChunks) * 100),
        );
      }
      return 0;
  }
}

function progressStatusCopy(progress: ProgressState): string {
  switch (progress.phase) {
    case "decoding":
      return "正在浏览器本地解码并重采样至 16 kHz 单声道…";
    case "transcribing": {
      const base =
        progress.totalChunks > 0
          ? `浏览器本地解码完成 · 正在转写第 ${progress.currentChunk} / ${progress.totalChunks} 段（每段 ${IMPORT_CHUNK_SECONDS} 秒）`
          : "浏览器本地解码完成 · 正在准备分段转写…";
      return progress.retrying ? `${base} · 遇到限流/波动，正在重试…` : base;
    }
    case "translating":
      return "转写完成 · 正在整理中文译文并保存课堂记录…";
    case "completed":
      return progress.savedSegments > 0
        ? `导入完成 · 共保存 ${progress.savedSegments} 段双语记录`
        : "导入完成 · 未检测到可识别的英文语音";
    case "cancelled":
      return progress.savedSegments > 0
        ? `已取消导入 · 已保留已保存的 ${progress.savedSegments} 段内容`
        : "已取消导入";
    case "error":
      return progress.savedSegments > 0
        ? `导入中断 · 已保留已保存的 ${progress.savedSegments} 段内容`
        : "导入失败";
    default:
      return "";
  }
}

export function ImportMediaDialog({
  open,
  onOpenChange,
  currentClassroomTitle,
  canAppendCurrent = false,
  missingGeminiKey = false,
  onOpenSettings,
  resolvePreviewChinese,
  onRunImport,
  onCancelImport,
  onCompleted,
  onOpenClassroom,
}: ImportMediaDialogProps) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [mediaKind, setMediaKind] = useState<"audio" | "video">("audio");
  const [title, setTitle] = useState("");
  const [destination, setDestination] = useState<ImportDestination>("new");
  const [dragging, setDragging] = useState(false);
  const [errorMessage, setErrorMessage] = useState("");
  const [progress, setProgress] = useState<ProgressState>(INITIAL_PROGRESS);
  const [lastResult, setLastResult] = useState<ImportRunResult | null>(null);

  const isRunning =
    progress.phase === "decoding" ||
    progress.phase === "transcribing" ||
    progress.phase === "translating";
  const effectiveDestination: ImportDestination = canAppendCurrent
    ? destination
    : "new";

  function resetDialogState() {
    setSelectedFile(null);
    setMediaKind("audio");
    setTitle("");
    setDestination("new");
    setDragging(false);
    setErrorMessage("");
    setProgress(INITIAL_PROGRESS);
    setLastResult(null);
    if (fileInputRef.current) {
      fileInputRef.current.value = "";
    }
  }

  function handleOpenChange(nextOpen: boolean) {
    if (!nextOpen && isRunning) {
      return;
    }
    if (!nextOpen) {
      resetDialogState();
    }
    onOpenChange(nextOpen);
  }

  function acceptFile(file: File | null | undefined) {
    if (!file || isRunning) return;
    const validation = validateMediaFile(file);
    if (!validation.ok) {
      setErrorMessage(validation.error);
      return;
    }
    setErrorMessage("");
    setSelectedFile(file);
    setMediaKind(validation.kind);
    setTitle(deriveClassroomTitle(file.name));
    setProgress(INITIAL_PROGRESS);
    setLastResult(null);
  }

  async function handleStartImport() {
    if (!selectedFile || isRunning) return;
    if (missingGeminiKey) {
      setErrorMessage("请先在连接设置中配置 Gemini API Key，再导入音视频文件。");
      return;
    }
    if (effectiveDestination === "new" && !title.trim()) {
      setErrorMessage("请填写课堂标题。");
      return;
    }
    setErrorMessage("");
    setLastResult(null);
    setProgress({
      ...INITIAL_PROGRESS,
      phase: "decoding",
    });

    try {
      const result = await onRunImport({
        file: selectedFile,
        title: title.trim(),
        destination: effectiveDestination,
        onProgress: (event) => {
          setProgress({
            phase: event.phase,
            durationSeconds: event.durationSeconds,
            completedChunks: event.completedChunks,
            currentChunk: event.currentChunk,
            totalChunks: event.totalChunks,
            retrying: event.retrying,
            classroomId: event.classroomId,
            savedSegments: event.savedSegments,
            preview: event.preview,
          });
        },
      });
      setLastResult(result);
      if (result.cancelled) {
        setProgress((prev) => ({
          ...prev,
          phase: "cancelled",
          classroomId: result.classroomId ?? prev.classroomId,
          savedSegments: result.savedSegments,
        }));
      } else {
        setProgress((prev) => ({
          ...prev,
          phase: "completed",
          classroomId: result.classroomId ?? prev.classroomId,
          savedSegments: result.savedSegments,
        }));
        onCompleted?.(result);
      }
    } catch (err) {
      if (isAbortError(err)) {
        setProgress((prev) => ({ ...prev, phase: "cancelled" }));
        return;
      }
      const recovered = toRecoveryError(err, "导入失败，请检查文件或网络后重试。");
      setErrorMessage(recovered.message);
      setProgress((prev) => ({ ...prev, phase: "error" }));
    }
  }

  const percent = computeProgressPercent(progress);
  const statusText = progressStatusCopy(progress);
  const showProgress = progress.phase !== "idle";
  const preview = progress.preview;
  const resolvedChinese = preview
    ? resolvePreviewChinese?.(preview.segmentId) || preview.chinese
    : "";

  const startDisabled =
    !selectedFile ||
    isRunning ||
    (effectiveDestination === "new" && !title.trim());

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent
        className="import-dialog"
        showCloseButton={!isRunning}
        onEscapeKeyDown={(e) => {
          if (isRunning) e.preventDefault();
        }}
        onPointerDownOutside={(e) => {
          if (isRunning) e.preventDefault();
        }}
      >
        <div className="import-dialog-header">
          <DialogTitle className="import-dialog-title">导入音视频文件</DialogTitle>
          <DialogDescription className="sr-only">
            选择本地音频或视频文件，在浏览器本地解码并分段转写为中英双语课堂记录。
          </DialogDescription>
        </div>

        <div className="import-dialog-body">
          <input
            ref={fileInputRef}
            type="file"
            accept={MEDIA_FILE_ACCEPT}
            className="sr-only"
            aria-label="选择本地音视频文件"
            disabled={isRunning}
            onChange={(e) => {
              acceptFile(e.target.files?.[0]);
              e.target.value = "";
            }}
          />

          {/* 1. Dropzone or Selected Local File Card */}
          {!selectedFile ? (
            <div
              role="button"
              tabIndex={0}
              className={"import-dropzone " + (dragging ? "is-dragging" : "")}
              aria-label="拖拽音视频文件到此处，或点击选择本地文件"
              onClick={() => fileInputRef.current?.click()}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  fileInputRef.current?.click();
                }
              }}
              onDragOver={(e) => {
                e.preventDefault();
                if (!dragging) setDragging(true);
              }}
              onDragLeave={(e) => {
                e.preventDefault();
                setDragging(false);
              }}
              onDrop={(e) => {
                e.preventDefault();
                setDragging(false);
                acceptFile(e.dataTransfer.files?.[0]);
              }}
            >
              <span className="import-dropzone-icon" aria-hidden="true">
                <Upload size={22} />
              </span>
              <strong>拖拽音视频文件到此处，或点击选择文件</strong>
              <span>
                支持 MP3、WAV、M4A、OGG、FLAC、WebM、MP4 · 上限{" "}
                {formatFileSize(MAX_IMPORT_FILE_BYTES)} /{" "}
                {Math.round(MAX_IMPORT_DURATION_SECONDS / 3600)} 小时
              </span>
            </div>
          ) : (
            <div className="import-file-card">
              <div className="import-file-meta">
                <span className="import-file-icon" aria-hidden="true">
                  {mediaKind === "video" ? (
                    <FileVideo size={20} />
                  ) : (
                    <FileAudio size={20} />
                  )}
                </span>
                <div className="import-file-copy">
                  <p className="import-file-name" title={selectedFile.name}>
                    {selectedFile.name}
                  </p>
                  <p className="import-file-sub">
                    {formatFileSize(selectedFile.size)}
                    {progress.durationSeconds
                      ? ` · ${formatMediaDuration(progress.durationSeconds)}`
                      : ""}
                  </p>
                </div>
              </div>
              <button
                type="button"
                className="import-replace-btn"
                disabled={isRunning}
                onClick={() => fileInputRef.current?.click()}
              >
                更换文件
              </button>
            </div>
          )}

          {/* 2. Editable Classroom Title & Destination Segmented Control */}
          <div className="import-form-fields">
            <label className="import-field-label" htmlFor="import-lecture-title">
              课堂标题
              <input
                id="import-lecture-title"
                className="import-title-input"
                type="text"
                maxLength={160}
                placeholder="例如：CS229 Lecture 04 - Linear Models"
                value={
                  effectiveDestination === "current" && currentClassroomTitle
                    ? currentClassroomTitle
                    : title
                }
                disabled={isRunning || effectiveDestination === "current"}
                onChange={(e) => setTitle(e.target.value)}
              />
            </label>

            <div className="import-destination-row">
              <span className="import-destination-label">导入位置</span>
              <div
                className="import-segment-control"
                role="group"
                aria-label="导入位置"
              >
                <button
                  type="button"
                  className={
                    "import-segment-btn " +
                    (effectiveDestination === "new" ? "is-active" : "")
                  }
                  aria-pressed={effectiveDestination === "new"}
                  disabled={isRunning}
                  onClick={() => setDestination("new")}
                >
                  新建课堂
                </button>
                <button
                  type="button"
                  className={
                    "import-segment-btn " +
                    (effectiveDestination === "current" ? "is-active" : "")
                  }
                  aria-pressed={effectiveDestination === "current"}
                  disabled={isRunning || !canAppendCurrent}
                  title={
                    canAppendCurrent
                      ? `追加到当前课堂：${currentClassroomTitle || ""}`
                      : "当前页面没有可追加的活跃课堂"
                  }
                  onClick={() => {
                    if (canAppendCurrent) setDestination("current");
                  }}
                >
                  追加到当前课堂
                </button>
              </div>
            </div>
          </div>

          {/* Missing Gemini Key Notice */}
          {missingGeminiKey && !errorMessage && (
            <div className="import-alert is-warning" role="status">
              <AlertCircle size={16} aria-hidden="true" />
              <div className="import-alert-copy">
                <span>尚未配置 Gemini API Key，配置后即可开始本地解码与转写。</span>
                {onOpenSettings && (
                  <button
                    type="button"
                    className="import-alert-action"
                    onClick={() => {
                      handleOpenChange(false);
                      onOpenSettings();
                    }}
                  >
                    <Settings2 size={13} aria-hidden="true" />
                    打开连接设置
                  </button>
                )}
              </div>
            </div>
          )}

          {/* Actionable Error Message */}
          {errorMessage && (
            <div className="import-alert is-error" role="alert">
              <AlertCircle size={16} aria-hidden="true" />
              <div className="import-alert-copy">
                <span>{errorMessage}</span>
                {missingGeminiKey && onOpenSettings && (
                  <button
                    type="button"
                    className="import-alert-action"
                    onClick={() => {
                      handleOpenChange(false);
                      onOpenSettings();
                    }}
                  >
                    <Settings2 size={13} aria-hidden="true" />
                    打开连接设置
                  </button>
                )}
              </div>
            </div>
          )}

          {/* 3. Local Processing Progress Section */}
          {showProgress && (
            <div className="import-progress-section" aria-live="polite">
              <div className="import-progress-header">
                <span className="import-progress-status">
                  {isRunning && (
                    <Loader2
                      size={14}
                      className="import-spinner"
                      aria-hidden="true"
                    />
                  )}
                  {progress.phase === "completed" && (
                    <CheckCircle2
                      size={14}
                      className="import-done-icon"
                      aria-hidden="true"
                    />
                  )}
                  <span>{statusText}</span>
                </span>
                <span className="import-progress-percent">{percent}%</span>
              </div>
              <div
                className="import-progress-track"
                role="progressbar"
                aria-label="音视频导入进度"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={percent}
              >
                <div
                  className={
                    "import-progress-fill " +
                    (progress.phase === "error"
                      ? "is-error"
                      : progress.phase === "cancelled"
                        ? "is-cancelled"
                        : "")
                  }
                  style={{ width: `${percent}%` }}
                />
              </div>

              {preview && (
                <div className="import-preview-card">
                  <p className="import-preview-en" lang="en">
                    <span className="import-preview-time">
                      {formatTime(preview.offsetMs)} ·
                    </span>
                    {preview.english}
                  </p>
                  <p className="import-preview-zh">
                    {resolvedChinese || "正在生成中文译文…"}
                  </p>
                </div>
              )}
            </div>
          )}
        </div>

        {/* 4. Modal Footer */}
        <div className="import-dialog-footer">
          <span className="import-privacy-note">
            本地浏览器解码，音频不上传至第三方存储
          </span>
          <div className="import-footer-actions">
            {isRunning ? (
              <button
                type="button"
                className="outline-btn import-cancel-btn"
                onClick={onCancelImport}
              >
                取消导入
              </button>
            ) : progress.phase === "completed" ? (
              <>
                {onOpenClassroom && lastResult?.classroomId && (
                  <button
                    type="button"
                    className="primary-btn"
                    onClick={() => {
                      const id = lastResult.classroomId!;
                      handleOpenChange(false);
                      onOpenClassroom(id);
                    }}
                  >
                    打开课堂
                  </button>
                )}
                <button
                  type="button"
                  className={
                    onOpenClassroom && lastResult?.classroomId
                      ? "outline-btn"
                      : "primary-btn"
                  }
                  onClick={() => handleOpenChange(false)}
                >
                  完成
                </button>
              </>
            ) : (
              <>
                {progress.phase === "cancelled" &&
                  onOpenClassroom &&
                  lastResult?.classroomId &&
                  lastResult.savedSegments > 0 && (
                    <button
                      type="button"
                      className="outline-btn"
                      onClick={() => {
                        const id = lastResult.classroomId!;
                        handleOpenChange(false);
                        onOpenClassroom(id);
                      }}
                    >
                      查看已保存内容
                    </button>
                  )}
                <button
                  type="button"
                  className="outline-btn"
                  onClick={() => handleOpenChange(false)}
                >
                  关闭
                </button>
                <button
                  type="button"
                  className="primary-btn"
                  disabled={startDisabled}
                  onClick={() => void handleStartImport()}
                >
                  {progress.phase === "error" || progress.phase === "cancelled"
                    ? "重新导入"
                    : "开始导入"}
                </button>
              </>
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
