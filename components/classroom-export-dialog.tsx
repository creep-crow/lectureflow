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
import {
  buildClassroomExport,
  downloadClassroom,
  EXPORT_FORMAT_META,
  printClassroomExport,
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
  onError?: (message: string) => void;
  onDownload?: (
    data: ClassroomExportData,
    options: ClassroomExportOptions,
  ) => void;
  onPrint?: (
    data: ClassroomExportData,
    options: ClassroomExportOptions,
  ) => boolean;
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

export function ClassroomExportDialog({
  open,
  onOpenChange,
  data,
  partial,
  stale,
  defaultFormat = "md",
  defaultLanguage = "bilingual",
  onError,
  onDownload = downloadClassroom,
  onPrint = printClassroomExport,
}: ClassroomExportDialogProps) {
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
  const [copied, setCopied] = useState(false);
  const [announcement, setAnnouncement] = useState("");

  const feedbackTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const formatRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const langRefs = useRef<Array<HTMLButtonElement | null>>([]);

  useEffect(() => {
    return () => {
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

  function handleOpenChange(nextOpen: boolean) {
    if (!nextOpen) {
      clearFeedbackTimer();
      setCopied(false);
      setAnnouncement("");
    }
    onOpenChange(nextOpen);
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
    setFormat(FORMAT_ORDER[nextIndex]);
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
    setLanguage(LANGUAGE_OPTIONS[nextIndex].id);
    langRefs.current[nextIndex]?.focus();
  }

  async function handleCopy() {
    if (!built) return;
    try {
      await navigator.clipboard.writeText(built.content);
      clearFeedbackTimer();
      setCopied(true);
      setAnnouncement(`已复制 ${meta.label} 导出内容`);
      feedbackTimer.current = setTimeout(() => {
        setCopied(false);
        setAnnouncement("");
        feedbackTimer.current = null;
      }, 2000);
    } catch {
      onError?.("复制未成功，请手动选择预览内容复制。");
    }
  }

  function handleDownload() {
    if (!data || !hasAnySection) return;
    onDownload(data, exportOptions);
    clearFeedbackTimer();
    setAnnouncement(`已开始下载 ${built?.filename ?? "导出文件"}`);
    feedbackTimer.current = setTimeout(() => {
      setAnnouncement("");
      feedbackTimer.current = null;
    }, 2000);
  }

  function handlePrint() {
    if (!data || !hasAnySection) return;
    const ok = onPrint(data, exportOptions);
    if (!ok) {
      onError?.("未能打开打印窗口，可点击“下载 .html”后使用浏览器打印。");
      return;
    }
    clearFeedbackTimer();
    setAnnouncement("已打开打印 / 导出 PDF 对话框");
    feedbackTimer.current = setTimeout(() => {
      setAnnouncement("");
      feedbackTimer.current = null;
    }, 2000);
  }

  const actionsDisabled = !data || !hasAnySection;

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="export-dialog">
        <div className="export-dialog-header">
          <DialogTitle className="export-dialog-title">导出课堂内容</DialogTitle>
          <DialogDescription className="export-dialog-desc">
            {data?.classroom.title
              ? `选择格式与内容范围导出「${data.classroom.title}」`
              : "选择格式与内容范围导出当前课堂"}
          </DialogDescription>
        </div>

        <div className="export-dialog-body">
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
                    onClick={() => setFormat(fmt)}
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
                    setSections((prev) => ({
                      ...prev,
                      transcript: event.target.checked,
                    }))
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
                    setSections((prev) => ({
                      ...prev,
                      notes: event.target.checked,
                    }))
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
                    setSections((prev) => ({
                      ...prev,
                      summaries: event.target.checked,
                    }))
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
                    onClick={() => setLanguage(option.id)}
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
                  onCheckedChange={setIncludeTimestamps}
                />
              </label>

              <label className="export-timestamp-toggle">
                <span>包含发言人</span>
                <Switch
                  checked={includeSpeakers}
                  onCheckedChange={setIncludeSpeakers}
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
            {copied ? (
              <Check size={15} aria-hidden="true" />
            ) : (
              <Copy size={15} aria-hidden="true" />
            )}
            <span>{copied ? "已复制" : "复制内容"}</span>
          </button>

          <div className="export-footer-primary">
            {format === "html" ? (
              <>
                <button
                  type="button"
                  className="outline-btn"
                  disabled={actionsDisabled}
                  onClick={handleDownload}
                >
                  <Download size={15} aria-hidden="true" />
                  <span>下载 .html</span>
                </button>
                <button
                  type="button"
                  className="primary-btn"
                  disabled={actionsDisabled}
                  onClick={handlePrint}
                >
                  <Printer size={15} aria-hidden="true" />
                  <span>打印 / 导出 PDF</span>
                </button>
              </>
            ) : (
              <button
                type="button"
                className="primary-btn"
                disabled={actionsDisabled}
                onClick={handleDownload}
              >
                <Download size={15} aria-hidden="true" />
                <span>下载 .{meta.extension} 文件</span>
              </button>
            )}
          </div>
        </div>

        <LiveStatusRegion as="div" className="sr-only">
          {announcement}
        </LiveStatusRegion>
      </DialogContent>
    </Dialog>
  );
}
