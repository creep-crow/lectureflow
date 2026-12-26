"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Check,
  Copy,
  Download,
  Printer,
} from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import { Switch } from "@/components/ui/switch";
import { LiveStatusRegion } from "@/components/live-status-region";
import { RecoveryBanner } from "@/components/recovery-banner";
import {
  buildClassroomExport,
  downloadClassroom,
  EXPORT_FORMAT_META,
  printClassroomExport,
  toRecoveryError,
  type ClassroomExportData,
  type ClassroomExportFormat,
  type ClassroomExportLanguage,
  type ClassroomExportOptions,
  type ClassroomExportSections,
} from "@/lib/classroom-client";

export type ClassroomExportDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  data: ClassroomExportData | null;
  partial?: boolean;
  stale?: boolean;
  defaultFormat?: ClassroomExportFormat;
  defaultLanguage?: ClassroomExportLanguage;
  onDownload?: (
    data: ClassroomExportData,
    options: ClassroomExportOptions,
  ) => void;
  onPrint?: (
    data: ClassroomExportData,
    options: ClassroomExportOptions,
  ) => boolean;
};

type ExportFeedbackAction = "copy" | "download" | "print";

type ExportDialogError = {
  message: string;
  source: ExportFeedbackAction;
  retryFormat?: ClassroomExportFormat;
};

const FORMAT_ORDER: readonly ClassroomExportFormat[] = [
  "md",
  "srt",
  "vtt",
  "txt",
  "csv",
  "json",
  "html",
];

const LANGUAGE_OPTIONS: readonly {
  id: ClassroomExportLanguage;
  label: string;
}[] = [
  { id: "bilingual", label: "中英双语" },
  { id: "en", label: "仅英文" },
  { id: "zh", label: "仅中文" },
];

const MAX_PREVIEW_CHARS = 8000;
const FEEDBACK_DURATION_MS = 2000;

function resolveExportResetKey(data: ClassroomExportData | null): string {
  if (!data) return "empty";
  const classroomWithId = data.classroom as ClassroomExportData["classroom"] & {
    id?: unknown;
  };
  if (typeof classroomWithId.id === "string" && classroomWithId.id.length > 0) {
    return `id:${classroomWithId.id}`;
  }
  return `title:${data.classroom.title}`;
}

type ClassroomExportDialogInnerProps = {
  data: ClassroomExportData | null;
  partial?: boolean;
  stale?: boolean;
  defaultFormat: ClassroomExportFormat;
  defaultLanguage: ClassroomExportLanguage;
  onDownload: (
    data: ClassroomExportData,
    options: ClassroomExportOptions,
  ) => void;
  onPrint: (
    data: ClassroomExportData,
    options: ClassroomExportOptions,
  ) => boolean;
};

function ClassroomExportDialogInner({
  data,
  partial,
  stale,
  defaultFormat,
  defaultLanguage,
  onDownload,
  onPrint,
}: ClassroomExportDialogInnerProps) {
  const [format, setFormat] = useState<ClassroomExportFormat>(defaultFormat);
  const [sections, setSections] = useState<ClassroomExportSections>({
    transcript: true,
    notes: true,
    summaries: true,
  });
  const [language, setLanguage] =
    useState<ClassroomExportLanguage>(defaultLanguage);
  const [includeTimestamps, setIncludeTimestamps] = useState(true);
  const [includeSpeakers, setIncludeSpeakers] = useState(true);
  const [feedback, setFeedback] = useState<ExportFeedbackAction | null>(null);
  const [dialogError, setDialogError] = useState<ExportDialogError | null>(
    null,
  );
  const [announcement, setAnnouncement] = useState("");

  const mountedRef = useRef(true);
  const feedbackTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const formatRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const langRefs = useRef<Array<HTMLButtonElement | null>>([]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (feedbackTimer.current) {
        clearTimeout(feedbackTimer.current);
        feedbackTimer.current = null;
      }
    };
  }, []);

  const meta = EXPORT_FORMAT_META[format];
  const subtitleOnly = meta.subtitleOnly;
  const effectivePartial = partial ?? (data ? data.nextCursor != null : false);
  const effectiveStale = stale ?? Boolean(data?.stale);
  const effectiveSections: ClassroomExportSections = useMemo(
    () =>
      subtitleOnly
        ? { transcript: true, notes: false, summaries: false }
        : sections,
    [subtitleOnly, sections],
  );
  const hasAnySection =
    effectiveSections.transcript ||
    effectiveSections.notes ||
    effectiveSections.summaries;

  const exportOptions: ClassroomExportOptions = useMemo(
    () => ({
      format,
      sections: effectiveSections,
      language,
      includeTimestamps: subtitleOnly ? true : includeTimestamps,
      includeSpeakers,
      partial: effectivePartial,
      stale: effectiveStale,
    }),
    [
      format,
      effectiveSections,
      language,
      subtitleOnly,
      includeTimestamps,
      includeSpeakers,
      effectivePartial,
      effectiveStale,
    ],
  );

  const built = useMemo(() => {
    if (!data || !hasAnySection) return null;
    return buildClassroomExport(data, exportOptions);
  }, [data, hasAnySection, exportOptions]);

  const previewText = useMemo(() => {
    if (!built) return "";
    if (built.content.length <= MAX_PREVIEW_CHARS) return built.content;
    return (
      built.content.slice(0, MAX_PREVIEW_CHARS) +
      `\n\n…（预览已截断，完整导出共 ${built.content.length} 字符）`
    );
  }, [built]);

  function clearFeedbackTimer() {
    if (feedbackTimer.current) {
      clearTimeout(feedbackTimer.current);
      feedbackTimer.current = null;
    }
  }

  function clearTransientFeedback() {
    clearFeedbackTimer();
    setFeedback(null);
    setAnnouncement("");
  }

  function showTransientFeedback(
    action: ExportFeedbackAction,
    message: string,
  ) {
    clearFeedbackTimer();
    setDialogError(null);
    setFeedback(action);
    setAnnouncement(message);
    feedbackTimer.current = setTimeout(() => {
      if (!mountedRef.current) return;
      setFeedback(null);
      setAnnouncement("");
      feedbackTimer.current = null;
    }, FEEDBACK_DURATION_MS);
  }

  function handleFormatChange(nextFormat: ClassroomExportFormat) {
    clearTransientFeedback();
    setFormat(nextFormat);
  }

  function handleSectionChange(
    key: keyof ClassroomExportSections,
    checked: boolean,
  ) {
    clearTransientFeedback();
    setSections((prev) => ({
      ...prev,
      [key]: checked,
    }));
  }

  function handleLanguageChange(nextLanguage: ClassroomExportLanguage) {
    clearTransientFeedback();
    setLanguage(nextLanguage);
  }

  function handleIncludeTimestampsChange(checked: boolean) {
    clearTransientFeedback();
    setIncludeTimestamps(checked);
  }

  function handleIncludeSpeakersChange(checked: boolean) {
    clearTransientFeedback();
    setIncludeSpeakers(checked);
  }

  function handleFormatKeyDown(
    event: React.KeyboardEvent<HTMLButtonElement>,
    index: number,
  ) {
    let nextIndex: number | null = null;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      nextIndex = (index + 1) % FORMAT_ORDER.length;
    } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      nextIndex = (index - 1 + FORMAT_ORDER.length) % FORMAT_ORDER.length;
    }
    if (nextIndex === null) return;
    event.preventDefault();
    handleFormatChange(FORMAT_ORDER[nextIndex]);
    formatRefs.current[nextIndex]?.focus();
  }

  function handleLangKeyDown(
    event: React.KeyboardEvent<HTMLButtonElement>,
    index: number,
  ) {
    let nextIndex: number | null = null;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      nextIndex = (index + 1) % LANGUAGE_OPTIONS.length;
    } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      nextIndex =
        (index - 1 + LANGUAGE_OPTIONS.length) % LANGUAGE_OPTIONS.length;
    }
    if (nextIndex === null) return;
    event.preventDefault();
    handleLanguageChange(LANGUAGE_OPTIONS[nextIndex].id);
    langRefs.current[nextIndex]?.focus();
  }

  async function handleCopy() {
    if (!built) return;
    try {
      await navigator.clipboard.writeText(built.content);
      if (!mountedRef.current) return;
      showTransientFeedback("copy", `已复制 ${meta.label} 导出内容`);
    } catch {
      if (!mountedRef.current) return;
      clearTransientFeedback();
      setDialogError({
        message: "复制未成功，请手动选择预览内容复制。",
        source: "copy",
      });
    }
  }

  function handleDownload(overrideFormat?: ClassroomExportFormat) {
    const targetFormat = overrideFormat ?? format;
    const targetMeta = EXPORT_FORMAT_META[targetFormat];
    const targetSubtitleOnly = targetMeta.subtitleOnly;
    const targetSections = targetSubtitleOnly
      ? { transcript: true, notes: false, summaries: false }
      : sections;
    const targetHasAnySection =
      targetSections.transcript ||
      targetSections.notes ||
      targetSections.summaries;
    if (!data || !targetHasAnySection) return;

    const targetOptions: ClassroomExportOptions =
      overrideFormat && overrideFormat !== format
        ? {
            format: targetFormat,
            sections: targetSections,
            language,
            includeTimestamps: targetSubtitleOnly ? true : includeTimestamps,
            includeSpeakers,
            partial: effectivePartial,
            stale: effectiveStale,
          }
        : exportOptions;

    try {
      onDownload(data, targetOptions);
      const filename =
        (overrideFormat && overrideFormat !== format
          ? buildClassroomExport(data, targetOptions).filename
          : built?.filename) ?? "导出文件";
      showTransientFeedback("download", `已开始下载 ${filename}`);
    } catch (error) {
      clearTransientFeedback();
      const recovery = toRecoveryError(
        error,
        "下载导出文件失败，请重试或复制预览内容。",
      );
      setDialogError({
        message: recovery.message,
        source: "download",
        retryFormat: overrideFormat,
      });
    }
  }

  function handlePrint() {
    if (!data || !hasAnySection) return;
    try {
      const ok = onPrint(data, exportOptions);
      if (!ok) {
        clearTransientFeedback();
        setDialogError({
          message: "未能打开打印窗口，可点击“下载 .html”后使用浏览器打印。",
          source: "print",
        });
        return;
      }
      showTransientFeedback("print", "已打开打印 / 导出 PDF 对话框");
    } catch {
      clearTransientFeedback();
      setDialogError({
        message: "未能打开打印窗口，可点击“下载 .html”后使用浏览器打印。",
        source: "print",
      });
    }
  }

  const actionsDisabled = !data || !hasAnySection;
  const errorRetryLabel = dialogError
    ? dialogError.source === "print"
      ? "下载 .html"
      : dialogError.source === "download"
        ? "重试下载"
        : "重试复制"
    : undefined;

  function handleErrorRetry() {
    if (!dialogError) return;
    if (dialogError.source === "print") {
      handleDownload("html");
    } else if (dialogError.source === "download") {
      handleDownload(dialogError.retryFormat);
    } else {
      void handleCopy();
    }
  }

  return (
    <>
      <div className="export-dialog-header">
        <DialogTitle className="export-dialog-title">导出课堂内容</DialogTitle>
        <DialogDescription className="export-dialog-desc">
          {data?.classroom.title
            ? `选择格式与内容范围导出「${data.classroom.title}」`
            : "选择格式与内容范围导出当前课堂"}
        </DialogDescription>
      </div>

      <div className="export-dialog-body">
        <RecoveryBanner
          error={dialogError ? { message: dialogError.message } : null}
          className="dialog-error-banner"
          retryLabel={errorRetryLabel}
          retryDisabled={actionsDisabled}
          onRetry={dialogError ? handleErrorRetry : undefined}
          onDismiss={() => setDialogError(null)}
        />
        {effectivePartial && data && (
          <div className="export-partial-banner" role="status">
            <AlertTriangle size={15} aria-hidden="true" />
            <span>
              课堂转写尚未完整读取，以下仅导出已加载的前 {data.segments.length}{" "}
              段原文。
            </span>
          </div>
        )}
        {effectiveStale && data && (
          <div className="export-partial-banner" role="status">
            <AlertTriangle size={15} aria-hidden="true" />
            <span>
              导出前同步最新课堂数据失败，以下内容为当前本地快照，可能不是最新版本。
            </span>
          </div>
        )}

        <section className="export-field">
          <span className="export-field-label" id="export-format-label">
            导出格式
          </span>
          <div
            className="export-format-chips"
            role="radiogroup"
            aria-labelledby="export-format-label"
          >
            {FORMAT_ORDER.map((fmt, index) => {
              const selected = format === fmt;
              return (
                <button
                  key={fmt}
                  ref={(el) => {
                    formatRefs.current[index] = el;
                  }}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  tabIndex={selected ? 0 : -1}
                  className={
                    "export-format-chip" + (selected ? " is-selected" : "")
                  }
                  onClick={() => handleFormatChange(fmt)}
                  onKeyDown={(event) => handleFormatKeyDown(event, index)}
                >
                  {EXPORT_FORMAT_META[fmt].label}
                </button>
              );
            })}
          </div>
        </section>

        <section className="export-field">
          <div className="export-field-label-row">
            <span className="export-field-label">包含内容</span>
            {subtitleOnly && (
              <span className="export-field-hint">字幕格式仅导出课堂原文</span>
            )}
          </div>
          <div className="export-sections">
            <label className="export-checkbox-label">
              <input
                type="checkbox"
                checked={effectiveSections.transcript}
                disabled={subtitleOnly}
                onChange={(event) =>
                  handleSectionChange("transcript", event.target.checked)
                }
              />
              <span>课堂原文</span>
            </label>
            <label
              className={
                "export-checkbox-label" +
                (subtitleOnly ? " is-disabled" : "")
              }
            >
              <input
                type="checkbox"
                checked={effectiveSections.notes}
                disabled={subtitleOnly}
                onChange={(event) =>
                  handleSectionChange("notes", event.target.checked)
                }
              />
              <span>我的笔记</span>
            </label>
            <label
              className={
                "export-checkbox-label" +
                (subtitleOnly ? " is-disabled" : "")
              }
            >
              <input
                type="checkbox"
                checked={effectiveSections.summaries}
                disabled={subtitleOnly}
                onChange={(event) =>
                  handleSectionChange("summaries", event.target.checked)
                }
              />
              <span>AI 总结</span>
            </label>
          </div>
          {!hasAnySection && (
            <p className="export-validation-hint" role="alert">
              请至少选择一项要导出的内容。
            </p>
          )}
        </section>

        <div className="export-controls-row">
          <div
            className="export-segmented"
            role="radiogroup"
            aria-label="导出语言"
          >
            {LANGUAGE_OPTIONS.map((option, index) => {
              const selected = language === option.id;
              return (
                <button
                  key={option.id}
                  ref={(el) => {
                    langRefs.current[index] = el;
                  }}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  tabIndex={selected ? 0 : -1}
                  className={
                    "export-segmented-btn" + (selected ? " is-selected" : "")
                  }
                  onClick={() => handleLanguageChange(option.id)}
                  onKeyDown={(event) => handleLangKeyDown(event, index)}
                >
                  {option.label}
                </button>
              );
            })}
          </div>

          <div className="export-toggles-group">
            <label
              className={
                "export-timestamp-toggle" +
                (subtitleOnly ? " is-disabled" : "")
              }
            >
              <span>包含时间戳</span>
              <Switch
                checked={subtitleOnly ? true : includeTimestamps}
                disabled={subtitleOnly}
                onCheckedChange={handleIncludeTimestampsChange}
              />
            </label>

            <label className="export-timestamp-toggle">
              <span>包含发言人</span>
              <Switch
                checked={includeSpeakers}
                onCheckedChange={handleIncludeSpeakersChange}
              />
            </label>
          </div>
        </div>

        <section className="export-field">
          <div className="export-preview-header">
            <span className="export-field-label">导出预览</span>
            <span className="export-preview-ext">
              {format === "html" ? "PDF / .html" : `.${meta.extension}`}
            </span>
          </div>
          <pre
            className="export-preview-box"
            tabIndex={0}
            aria-label="导出内容预览"
          >
            {previewText || "暂无可预览内容。"}
          </pre>
        </section>
      </div>

      <div className="export-dialog-footer">
        <button
          type="button"
          className="outline-btn export-copy-btn"
          disabled={actionsDisabled}
          onClick={() => void handleCopy()}
        >
          {feedback === "copy" ? (
            <Check size={15} aria-hidden="true" />
          ) : (
            <Copy size={15} aria-hidden="true" />
          )}
          <span>{feedback === "copy" ? "已复制" : "复制内容"}</span>
        </button>

        <div className="export-footer-primary">
          {format === "html" ? (
            <>
              <button
                type="button"
                className="outline-btn"
                disabled={actionsDisabled}
                onClick={() => handleDownload()}
              >
                {feedback === "download" ? (
                  <Check size={15} aria-hidden="true" />
                ) : (
                  <Download size={15} aria-hidden="true" />
                )}
                <span>
                  {feedback === "download" ? "已开始下载" : "下载 .html"}
                </span>
              </button>
              <button
                type="button"
                className="primary-btn"
                disabled={actionsDisabled}
                onClick={handlePrint}
              >
                {feedback === "print" ? (
                  <Check size={15} aria-hidden="true" />
                ) : (
                  <Printer size={15} aria-hidden="true" />
                )}
                <span>
                  {feedback === "print" ? "已打开打印" : "打印 / 导出 PDF"}
                </span>
              </button>
            </>
          ) : (
            <button
              type="button"
              className="primary-btn"
              disabled={actionsDisabled}
              onClick={() => handleDownload()}
            >
              {feedback === "download" ? (
                <Check size={15} aria-hidden="true" />
              ) : (
                <Download size={15} aria-hidden="true" />
              )}
              <span>
                {feedback === "download"
                  ? "已开始下载"
                  : `下载 .${meta.extension} 文件`}
              </span>
            </button>
          )}
        </div>
      </div>

      <LiveStatusRegion as="div" className="sr-only">
        {announcement}
      </LiveStatusRegion>
    </>
  );
}

export function ClassroomExportDialog({
  open,
  onOpenChange,
  data,
  partial,
  stale,
  defaultFormat = "md",
  defaultLanguage = "bilingual",
  onDownload = downloadClassroom,
  onPrint = printClassroomExport,
}: ClassroomExportDialogProps) {
  const resetKey = resolveExportResetKey(data);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="export-dialog">
        {open ? (
          <ClassroomExportDialogInner
            key={resetKey}
            data={data}
            partial={partial}
            stale={stale}
            defaultFormat={defaultFormat}
            defaultLanguage={defaultLanguage}
            onDownload={onDownload}
            onPrint={onPrint}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
