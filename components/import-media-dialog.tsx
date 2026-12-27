"use client";
import { useEffect, useRef, useState } from "react";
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
import type { MissingConnectionKeys } from "@/lib/connection-preferences";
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
  appendCurrentDisabledReason?: string;
  canCreateNew?: boolean;
  createNewDisabledReason?: string;
  missingConnectionKeys?: MissingConnectionKeys | null;
  defaultRetainLocalAudio?: boolean;
  audioWarning?: string | null;
  onOpenSettings?: () => void;
  resolvePreviewChinese?: (segmentId: string) => string | undefined;
  onRunImport: (params: {
    file: File;
    title: string;
    destination: ImportDestination;
    retainLocalAudio: boolean;
    onProgress: (event: ImportProgressEvent) => void;
  }) => Promise<ImportRunResult>;
  onCancelImport: () => void;
  onCompleted?: (result: ImportRunResult) => void;
  onOpenClassroom?: (classroomId: string) => void;
};

export type ImportProgressState = {
  phase: ImportPhase;
  durationSeconds?: number;
  completedChunks: number;
  currentChunk: number;
  totalChunks: number;
  retrying?: boolean;
  classroomId?: string;
  savedSegments: number;
  queuedSegments: number;
  failedTranslations: number;
  unpersistedTranslations?: number;
  unpersistedSegments?: number;
  transcribedSegments: number;
  preview?: ImportPreview;
};

const INITIAL_PROGRESS: ImportProgressState = {
  phase: "idle",
  completedChunks: 0,
  currentChunk: 0,
  totalChunks: 0,
  savedSegments: 0,
  queuedSegments: 0,
  failedTranslations: 0,
  unpersistedTranslations: 0,
  unpersistedSegments: 0,
  transcribedSegments: 0,
};

function computeProgressPercent(progress: ImportProgressState): number {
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
    case "partial":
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

function buildOutcomeBreakdown(progress: ImportProgressState): string[] {
  const parts: string[] = [];
  if (progress.savedSegments > 0) {
    parts.push(`已确认保存 ${progress.savedSegments} 段`);
  }
  if (progress.queuedSegments > 0) {
    parts.push(`待同步 ${progress.queuedSegments} 段`);
  }
  if ((progress.unpersistedSegments ?? 0) > 0) {
    parts.push(`未保存 ${progress.unpersistedSegments} 段`);
  }
  if (progress.failedTranslations > 0) {
    parts.push(`翻译失败 ${progress.failedTranslations} 段`);
  }
  return parts;
}

export function progressStatusCopy(
  progress: ImportProgressState,
  isCancelling = false,
): string {
  if (
    isCancelling &&
    (progress.phase === "decoding" ||
      progress.phase === "transcribing" ||
      progress.phase === "translating")
  ) {
    return "正在取消导入，等待当前请求中止并保存已完成片段…";
  }
  switch (progress.phase) {
    case "decoding":
      return "正在浏览器本地解析音频并准备流式分段（16 kHz 单声道）…";
    case "transcribing": {
      const base =
        progress.totalChunks > 0
          ? `正在浏览器本地流式解码并转写第 ${progress.currentChunk} / ${progress.totalChunks} 段（每段 ${IMPORT_CHUNK_SECONDS} 秒）`
          : progress.currentChunk > 0
            ? `正在浏览器本地流式解码并转写第 ${progress.currentChunk} 段（每段 ${IMPORT_CHUNK_SECONDS} 秒）`
            : "正在浏览器本地流式解码并准备分段转写…";
      return progress.retrying ? `${base} · 遇到限流/波动，正在重试…` : base;
    }
    case "translating":
      return "转写完成 · 正在整理中文译文并保存课堂记录…";
    case "completed":
      return progress.savedSegments > 0
        ? `导入完成 · 已确认保存 ${progress.savedSegments} 段双语记录`
        : "导入完成 · 未检测到可识别的英文语音";
    case "partial": {
      const breakdown = buildOutcomeBreakdown(progress);
      return breakdown.length > 0
        ? `导入已完成（存在待处理项）· ${breakdown.join(" · ")}`
        : "导入已完成（存在待处理项）";
    }
    case "cancelled": {
      const breakdown = buildOutcomeBreakdown(progress);
      return breakdown.length > 0
        ? `已取消导入 · ${breakdown.join(" · ")}`
        : "已取消导入";
    }
    case "error": {
      const breakdown = buildOutcomeBreakdown(progress);
      return breakdown.length > 0
        ? `导入中断 · ${breakdown.join(" · ")}`
        : "导入失败";
    }
    default:
      return "";
  }
}

export function progressWarningNotice(progress: ImportProgressState): string {
  if (progress.phase !== "partial" && progress.phase !== "error") return "";
  const unpersistedTranslations = progress.unpersistedTranslations ?? 0;
  const unpersistedSegments = progress.unpersistedSegments ?? 0;
  if (unpersistedSegments > 0 && unpersistedTranslations > 0) {
    return "部分英文原文片段未能保存到服务端，另有部分中文译文未能保存，且浏览器本地存储不可用，无法自动重试同步。请恢复网络后重新导入未保存的原文片段，并在课堂中重新翻译缺失译文。";
  }
  if (unpersistedSegments > 0) {
    if (progress.queuedSegments > 0) {
      return "部分片段已暂存本地同步队列，另有英文原文片段未能保存到服务端且浏览器本地存储不可用，无法自动重试。请恢复网络后重试同步，并重新导入未保存的原文片段。";
    }
    return "英文原文片段未能保存到服务端，且浏览器本地存储不可用，无法暂存本地重试队列。请恢复网络后重新导入。";
  }
  if (unpersistedTranslations > 0) {
    if (progress.queuedSegments > 0) {
      return "部分片段已暂存本地同步队列，另有部分片段的英文原文已保存到服务端，但中文译文未能保存且本地存储不可用。请在恢复连接后重试同步，并在课堂中重新翻译缺失译文。";
    }
    return "英文原文已保存到服务端，但部分中文译文未能保存且本地存储不可用，无法自动重试同步。请打开课堂后点击重新翻译。";
  }
  if (progress.queuedSegments > 0 && progress.failedTranslations > 0) {
    return "部分片段尚未确认保存到服务端，已暂存本地同步队列，另有部分译文生成失败。原文均已保留，请在恢复网络后重试同步或重试翻译。";
  }
  if (progress.queuedSegments > 0) {
    return "部分片段因网络或服务异常尚未确认保存，已暂存本地同步队列。请在恢复连接后点击重试同步。";
  }
  if (progress.failedTranslations > 0) {
    return "原文已确认保存，但部分片段中文译文生成失败。可在课堂中点击重试翻译。";
  }
  if (progress.phase === "error") return "";
  return "部分内容尚未完成服务端确认，请在课堂中检查并重试。";
}

export function resolveEffectiveImportDestination(
  destination: ImportDestination,
  canCreateNew: boolean,
  canAppendCurrent: boolean,
): ImportDestination {
  if (destination === "current" && !canAppendCurrent && canCreateNew) {
    return "new";
  }
  return destination;
}

export function missingKeysNotice(
  missing?: MissingConnectionKeys | null,
): { banner: string; startError: string } | null {
  if (!missing || (!missing.gemini && !missing.translation)) return null;
  if (missing.gemini && missing.translation) {
    return {
      banner:
        "尚未配置 Gemini API Key 和翻译 API Key，配置后即可开始本地解码、转写与中文翻译。",
      startError:
        "请先在连接设置中配置 Gemini API Key 和翻译 API Key，再导入音视频文件。",
    };
  }
  if (missing.gemini) {
    return {
      banner: "尚未配置 Gemini API Key，配置后即可开始本地解码与转写。",
      startError:
        "请先在连接设置中配置 Gemini API Key，再导入音视频文件。",
    };
  }
  return {
    banner: "尚未配置翻译 API Key，配置后即可在转写时同步生成中文译文。",
    startError:
      "请先在连接设置中配置翻译 API Key，再导入音视频文件。",
  };
}

const MISSING_KEYS_START_ERRORS = new Set([
  "请先在连接设置中配置 Gemini API Key 和翻译 API Key，再导入音视频文件。",
  "请先在连接设置中配置 Gemini API Key，再导入音视频文件。",
  "请先在连接设置中配置翻译 API Key，再导入音视频文件。",
]);

export function shouldShowDestinationToggle(
  canAppendCurrent: boolean,
  appendCurrentDisabledReason?: string,
): boolean {
  return Boolean(canAppendCurrent || appendCurrentDisabledReason);
}

export type PartialRecoveryState = {
  classroomId: string;
  savedSegments: number;
  queuedSegments: number;
};

export function resolvePartialRecovery(
  progress: ImportProgressState,
  lastResult: ImportRunResult | null,
): PartialRecoveryState | null {
  if (progress.phase !== "cancelled" && progress.phase !== "error") {
    return null;
  }
  const classroomId = lastResult?.classroomId ?? progress.classroomId;
  const savedSegments = Math.max(
    progress.savedSegments,
    lastResult?.savedSegments ?? 0,
  );
  const queuedSegments = Math.max(
    progress.queuedSegments,
    lastResult?.queuedSegments ?? 0,
  );
  if (!classroomId || (savedSegments <= 0 && queuedSegments <= 0)) {
    return null;
  }
  return { classroomId, savedSegments, queuedSegments };
}

export function buildPartialRecoveryHint(
  partialRecovery: PartialRecoveryState | null,
  phase: ImportPhase,
  destination: ImportDestination,
): string {
  if (phase !== "error" || !partialRecovery) return "";
  const { savedSegments, queuedSegments } = partialRecovery;
  const retainedCopy =
    savedSegments > 0 && queuedSegments > 0
      ? `已保留部分内容（已确认保存 ${savedSegments} 段，待同步 ${queuedSegments} 段）。`
      : savedSegments > 0
        ? `已确认保存 ${savedSegments} 段内容。`
        : `已暂存待同步 ${queuedSegments} 段内容。`;
  const retryCopy =
    destination === "new"
      ? "点击“重新导入（新建课堂）”将创建新课堂，建议先查看已保留内容。"
      : "建议先查看已保留内容。";
  return `${retainedCopy}${retryCopy}`;
}

export function ImportMediaDialog({
  open,
  onOpenChange,
  currentClassroomTitle,
  canAppendCurrent = false,
  appendCurrentDisabledReason,
  canCreateNew = true,
  createNewDisabledReason,
  missingConnectionKeys = null,
  defaultRetainLocalAudio = false,
  audioWarning = null,
  onOpenSettings,
  resolvePreviewChinese,
  onRunImport,
  onCancelImport,
  onCompleted,
  onOpenClassroom,
}: ImportMediaDialogProps) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const mountedRef = useRef(true);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [mediaKind, setMediaKind] = useState<"audio" | "video">("audio");
  const [title, setTitle] = useState("");
  const [destination, setDestination] = useState<ImportDestination>("new");
  const [retainOverride, setRetainOverride] = useState<boolean | null>(null);
  const [dragging, setDragging] = useState(false);
  const [errorMessage, setErrorMessage] = useState("");
  const [progress, setProgress] = useState<ImportProgressState>(INITIAL_PROGRESS);
  const [lastResult, setLastResult] = useState<ImportRunResult | null>(null);
  const retainLocalAudio = retainOverride ?? defaultRetainLocalAudio;
  const [isCancelling, setIsCancelling] = useState(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const isRunning =
    progress.phase === "decoding" ||
    progress.phase === "transcribing" ||
    progress.phase === "translating";
  const importBusy = isRunning || isCancelling;
  const missingKeysCopy = missingKeysNotice(missingConnectionKeys);
  const hasMissingKeys = Boolean(missingKeysCopy);
  const showDestinationToggle = shouldShowDestinationToggle(
    canAppendCurrent,
    appendCurrentDisabledReason,
  );
  const effectiveDestination = resolveEffectiveImportDestination(
    destination,
    canCreateNew,
    canAppendCurrent,
  );
  const createNewBlocked = effectiveDestination === "new" && !canCreateNew;
  const appendCurrentBlocked =
    effectiveDestination === "current" && !canAppendCurrent;
  const transitionGuardMessage =
    createNewDisabledReason ||
    "当前课堂仍有未保存内容或进行中的翻译任务，请等待同步完成后再新建课堂。";
  const appendGuardMessage =
    appendCurrentDisabledReason || "当前页面没有可追加的活跃课堂";

  function resetDialogState() {
    setSelectedFile(null);
    setMediaKind("audio");
    setTitle("");
    setDestination("new");
    setRetainOverride(null);
    setDragging(false);
    setErrorMessage("");
    setProgress(INITIAL_PROGRESS);
    setLastResult(null);
    setIsCancelling(false);
    if (fileInputRef.current) {
      fileInputRef.current.value = "";
    }
  }

  function handleOpenChange(nextOpen: boolean) {
    if (!nextOpen && importBusy) {
      return;
    }
    if (!nextOpen) {
      resetDialogState();
    }
    onOpenChange(nextOpen);
  }

  function acceptFile(file: File | null | undefined) {
    if (!file || importBusy) return;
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

  function handleCancelClick() {
    if (!isRunning || isCancelling) return;
    setIsCancelling(true);
    onCancelImport();
  }

  async function handleStartImport() {
    if (!selectedFile || importBusy) return;
    if (missingKeysCopy) {
      setErrorMessage(missingKeysCopy.startError);
      return;
    }
    if (createNewBlocked) {
      setErrorMessage(transitionGuardMessage);
      return;
    }
    if (appendCurrentBlocked) {
      setErrorMessage(appendGuardMessage);
      return;
    }
    if (effectiveDestination === "new" && !title.trim()) {
      setErrorMessage("请填写课堂标题。");
      return;
    }
    setErrorMessage("");
    setLastResult(null);
    setIsCancelling(false);
    setProgress({
      ...INITIAL_PROGRESS,
      phase: "decoding",
    });

    try {
      const result = await onRunImport({
        file: selectedFile,
        title: title.trim(),
        destination: effectiveDestination,
        retainLocalAudio,
        onProgress: (event) => {
          if (!mountedRef.current) return;
          setProgress((prev) => ({
            phase: event.phase,
            durationSeconds: event.durationSeconds ?? prev.durationSeconds,
            completedChunks: event.completedChunks,
            currentChunk: event.currentChunk,
            totalChunks: event.totalChunks,
            retrying: event.retrying,
            classroomId: event.classroomId ?? prev.classroomId,
            savedSegments: event.savedSegments,
            queuedSegments: event.queuedSegments ?? 0,
            failedTranslations: event.failedTranslations ?? 0,
            unpersistedTranslations: event.unpersistedTranslations ?? 0,
            unpersistedSegments: event.unpersistedSegments ?? 0,
            transcribedSegments: event.transcribedSegments ?? event.savedSegments,
            preview: event.preview ?? prev.preview,
          }));
        },
      });
      if (!mountedRef.current) return;
      setLastResult(result);
      const nextPhase: ImportPhase = result.cancelled
        ? "cancelled"
        : result.phase === "partial" ||
            result.queuedSegments > 0 ||
            result.failedTranslations > 0 ||
            (result.unpersistedSegments ?? 0) > 0
          ? "partial"
          : "completed";
      setProgress((prev) => ({
        ...prev,
        phase: nextPhase,
        classroomId: result.classroomId ?? prev.classroomId,
        savedSegments: result.savedSegments,
        queuedSegments: result.queuedSegments,
        failedTranslations: result.failedTranslations,
        unpersistedTranslations: result.unpersistedTranslations ?? 0,
        unpersistedSegments: result.unpersistedSegments ?? 0,
        transcribedSegments: result.transcribedSegments,
      }));
      if (nextPhase === "completed" || nextPhase === "partial") {
        onCompleted?.(result);
      }
    } catch (err) {
      if (!mountedRef.current) return;
      if (isAbortError(err)) {
        setProgress((prev) => ({ ...prev, phase: "cancelled" }));
        return;
      }
      const recovered = toRecoveryError(err, "导入失败，请检查文件或网络后重试。");
      setErrorMessage(recovered.message);
      setProgress((prev) =>
        prev.phase === "error" ? prev : { ...prev, phase: "error" },
      );
    } finally {
      if (mountedRef.current) {
        setIsCancelling(false);
      }
    }
  }

  const effectiveErrorMessage = MISSING_KEYS_START_ERRORS.has(errorMessage)
    ? (missingKeysCopy?.startError ?? "")
    : errorMessage;
  const percent = computeProgressPercent(progress);
  const statusText = progressStatusCopy(progress, isCancelling);
  const warningNotice = progressWarningNotice(progress);
  const trimmedAudioWarning = audioWarning?.trim() ?? "";
  const partialRecovery = resolvePartialRecovery(progress, lastResult);
  const showProgress = progress.phase !== "idle";
  const showStatusMetrics =
    showProgress &&
    (progress.savedSegments > 0 ||
      progress.queuedSegments > 0 ||
      (progress.unpersistedSegments ?? 0) > 0 ||
      progress.failedTranslations > 0);
  const preview = progress.preview;
  const resolvedChinese = preview
    ? resolvePreviewChinese?.(preview.segmentId) || preview.chinese
    : "";
  const previewChineseText = resolvedChinese
    ? resolvedChinese
    : isRunning
      ? "正在生成中文译文…"
      : progress.failedTranslations > 0
        ? "中文译文生成失败，可在课堂中重试翻译"
        : "暂无中文译文";

  const startDisabled =
    !selectedFile ||
    importBusy ||
    hasMissingKeys ||
    createNewBlocked ||
    appendCurrentBlocked ||
    (effectiveDestination === "new" && !title.trim());

  const retryButtonLabel =
    progress.phase === "error" || progress.phase === "cancelled"
      ? effectiveDestination === "new"
        ? "重新导入（新建课堂）"
        : "重新导入"
      : "开始导入";

  const partialRecoveryHint = buildPartialRecoveryHint(
    partialRecovery,
    progress.phase,
    effectiveDestination,
  );

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent
        className="import-dialog"
        showCloseButton={!importBusy}
        onEscapeKeyDown={(e) => {
          if (importBusy) e.preventDefault();
        }}
        onPointerDownOutside={(e) => {
          if (importBusy) e.preventDefault();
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
            disabled={importBusy}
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
                disabled={importBusy}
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
                disabled={importBusy || effectiveDestination === "current"}
                onChange={(e) => setTitle(e.target.value)}
              />
            </label>

            <div className="import-destination-row">
              <span className="import-destination-label">导入位置</span>
              {showDestinationToggle ? (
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
                    disabled={importBusy || !canCreateNew}
                    title={!canCreateNew ? transitionGuardMessage : undefined}
                    onClick={() => {
                      if (canCreateNew) setDestination("new");
                    }}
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
                    disabled={importBusy || !canAppendCurrent}
                    title={
                      canAppendCurrent
                        ? `追加到当前课堂：${currentClassroomTitle || ""}`
                        : appendGuardMessage
                    }
                    onClick={() => {
                      if (canAppendCurrent) setDestination("current");
                    }}
                  >
                    追加到当前课堂
                  </button>
                </div>
              ) : (
                <span className="import-destination-badge">新建课堂</span>
              )}
            </div>

            <label className="import-retain-toggle">
              <input
                type="checkbox"
                checked={retainLocalAudio}
                disabled={isRunning}
                onChange={(e) => setRetainOverride(e.target.checked)}
              />
              <span>
                在浏览器本地保留原音频文件（用于详情页回放，不上传远端；可随时在详情页删除）
              </span>
            </label>
          </div>

          {/* Classroom Transition Guard Notice */}
          {(createNewBlocked || appendCurrentBlocked) &&
            !importBusy &&
            !effectiveErrorMessage && (
              <div className="import-alert is-warning" role="status">
                <AlertCircle size={16} aria-hidden="true" />
                <div className="import-alert-copy">
                  <span>
                    {appendCurrentBlocked
                      ? appendGuardMessage
                      : canAppendCurrent
                        ? `${transitionGuardMessage} 如需立即导入，可手动切换为“追加到当前课堂”。`
                        : transitionGuardMessage}
                  </span>
                </div>
              </div>
            )}

          {/* Missing Connection Keys Notice */}
          {missingKeysCopy && !effectiveErrorMessage && (
            <div className="import-alert is-warning" role="status">
              <AlertCircle size={16} aria-hidden="true" />
              <div className="import-alert-copy">
                <span>{missingKeysCopy.banner}</span>
                {onOpenSettings && (
                  <button
                    type="button"
                    className="import-alert-action"
                    onClick={() => {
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
          {effectiveErrorMessage && (
            <div className="import-alert is-error" role="alert">
              <AlertCircle size={16} aria-hidden="true" />
              <div className="import-alert-copy">
                <span>
                  {effectiveErrorMessage}
                  {partialRecoveryHint ? ` ${partialRecoveryHint}` : ""}
                </span>
                {hasMissingKeys && onOpenSettings && (
                  <button
                    type="button"
                    className="import-alert-action"
                    onClick={() => {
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
                  {progress.phase === "partial" && (
                    <AlertCircle
                      size={14}
                      className="import-warn-icon"
                      aria-hidden="true"
                    />
                  )}
                  <span>{statusText}</span>
                </span>
                <span
                  className={
                    "import-progress-percent" +
                    (progress.phase === "error" ? " is-error" : "")
                  }
                >
                  {percent}%
                </span>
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
                      : progress.phase === "partial"
                        ? "is-warning"
                        : progress.phase === "cancelled"
                          ? "is-cancelled"
                          : "")
                  }
                  style={{ width: `${percent}%` }}
                />
              </div>

              {showStatusMetrics && (
                <div className="import-status-metrics" aria-label="导入保存与翻译状态">
                  <span className="import-status-chip is-saved">
                    已确认保存 {progress.savedSegments} 段
                  </span>
                  {progress.queuedSegments > 0 && (
                    <span className="import-status-chip is-queued">
                      待同步 {progress.queuedSegments} 段
                    </span>
                  )}
                  {(progress.unpersistedSegments ?? 0) > 0 && (
                    <span className="import-status-chip is-failed">
                      未保存 {progress.unpersistedSegments} 段
                    </span>
                  )}
                  {progress.failedTranslations > 0 && (
                    <span className="import-status-chip is-failed">
                      翻译失败 {progress.failedTranslations} 段
                    </span>
                  )}
                </div>
              )}

              {warningNotice && (
                <div className="import-alert is-warning" role="status">
                  <AlertCircle size={16} aria-hidden="true" />
                  <div className="import-alert-copy">
                    <span>{warningNotice}</span>
                  </div>
                </div>
              )}

              {trimmedAudioWarning && (
                <div className="import-alert is-warning" role="status">
                  <AlertCircle size={16} aria-hidden="true" />
                  <div className="import-alert-copy">
                    <span>{trimmedAudioWarning}</span>
                  </div>
                </div>
              )}

              {preview && (
                <div className="import-preview-card">
                  <p className="import-preview-en" lang="en">
                    <span className="import-preview-time">
                      {formatTime(preview.offsetMs)} ·
                    </span>
                    {preview.english}
                  </p>
                  <p className="import-preview-zh">{previewChineseText}</p>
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
                disabled={isCancelling}
                onClick={handleCancelClick}
              >
                {isCancelling ? (
                  <>
                    <Loader2
                      size={14}
                      className="import-spinner"
                      aria-hidden="true"
                    />
                    正在取消并清理…
                  </>
                ) : (
                  "取消导入"
                )}
              </button>
            ) : progress.phase === "completed" ||
              progress.phase === "partial" ? (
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
                <button
                  type="button"
                  className="outline-btn"
                  onClick={() => handleOpenChange(false)}
                >
                  关闭
                </button>
                <button
                  type="button"
                  className={
                    partialRecovery && onOpenClassroom
                      ? "outline-btn"
                      : "primary-btn"
                  }
                  disabled={startDisabled}
                  onClick={() => void handleStartImport()}
                >
                  {retryButtonLabel}
                </button>
                {partialRecovery && onOpenClassroom && (
                  <button
                    type="button"
                    className="primary-btn"
                    onClick={() => {
                      const id = partialRecovery.classroomId;
                      handleOpenChange(false);
                      onOpenClassroom(id);
                    }}
                  >
                    查看已保留内容
                  </button>
                )}
              </>
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
