"use client";
import { useEffect, useRef, useState } from "react";
import {
  Bookmark,
  ChevronDown,
  ChevronRight,
  Clock,
  Download,
  Loader2,
  Plus,
  RotateCcw,
  Save,
} from "lucide-react";
import { LiveStatusRegion } from "@/components/live-status-region";
import { formatTime, type Segment } from "@/lib/classroom-types";
import {
  MAX_NOTES_LENGTH,
  type NotesLocalDraftState,
  type NotesSaveState,
} from "@/lib/notes-autosave";

export type NotesMatchSelection = {
  start: number;
  end: number;
  seq: number;
};

export type NotesEditorProps = {
  value: string;
  onChange: (value: string) => void;
  saveState: NotesSaveState;
  localDraftState?: NotesLocalDraftState;
  dirty: boolean;
  error: string;
  conflict?: boolean;
  disabled?: boolean;
  maxLength?: number;
  onSave: () => void | Promise<unknown>;
  onDiscard: () => void;
  onExport?: () => void;
  exporting?: boolean;
  helpText?: string;
  ariaLabel?: string;
  placeholder?: string;
  activeMatchRange?: NotesMatchSelection | null;
  getCurrentTimestampMs?: () => number | null;
  bookmarkedSegments?: readonly Segment[];
  onBookmarkClick?: (segment: Segment) => void;
};

export function formatTimestampInsertion(
  value: string,
  selectionStart: number,
  selectionEnd: number,
  offsetMs: number,
): { nextValue: string; nextCaret: number } {
  const safeStart = Math.max(0, Math.min(value.length, selectionStart));
  const safeEnd = Math.max(safeStart, Math.min(value.length, selectionEnd));
  const before = value.slice(0, safeStart);
  const after = value.slice(safeEnd);
  const token = `[${formatTime(Math.max(0, Math.round(offsetMs)))}]`;
  const needsLeadingSpace = before.length > 0 && !/\s$/.test(before);
  const needsTrailingSpace = after.length === 0 || !/^\s/.test(after);
  const inserted = `${needsLeadingSpace ? " " : ""}${token}${needsTrailingSpace ? " " : ""}`;
  return {
    nextValue: `${before}${inserted}${after}`,
    nextCaret: before.length + inserted.length,
  };
}

export function NotesEditor({
  value,
  onChange,
  saveState,
  localDraftState = "idle",
  dirty,
  error,
  conflict = false,
  disabled = false,
  maxLength = MAX_NOTES_LENGTH,
  onSave,
  onDiscard,
  onExport,
  exporting = false,
  helpText,
  ariaLabel = "我的课堂笔记",
  placeholder = "记下疑问、关键词，或你的理解…",
  activeMatchRange = null,
  getCurrentTimestampMs,
  bookmarkedSegments,
  onBookmarkClick,
}: NotesEditorProps) {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const lastAppliedSeqRef = useRef<number>(0);
  const [bookmarksOpen, setBookmarksOpen] = useState(false);

  const insertTimestampAtCursor = (offsetMs: number) => {
    if (disabled) return;
    const el = textareaRef.current;
    const start =
      el && typeof el.selectionStart === "number"
        ? el.selectionStart
        : value.length;
    const end =
      el && typeof el.selectionEnd === "number" ? el.selectionEnd : start;
    const { nextValue, nextCaret } = formatTimestampInsertion(
      value,
      start,
      end,
      offsetMs,
    );
    onChange(nextValue);
    if (el) {
      requestAnimationFrame(() => {
        el.focus({ preventScroll: true });
        if (typeof el.setSelectionRange === "function") {
          el.setSelectionRange(nextCaret, nextCaret);
        }
      });
    }
  };

  const handleInsertCurrentTimestamp = () => {
    if (!getCurrentTimestampMs) return;
    const ms = getCurrentTimestampMs();
    insertTimestampAtCursor(ms ?? 0);
  };

  useEffect(() => {
    if (!activeMatchRange || activeMatchRange.seq === lastAppliedSeqRef.current) {
      return;
    }
    const el = textareaRef.current;
    if (!el || value.length < activeMatchRange.end) return;
    lastAppliedSeqRef.current = activeMatchRange.seq;
    if (typeof el.scrollIntoView === "function") {
      el.scrollIntoView({ block: "center", behavior: "smooth" });
    }
    if (typeof el.setSelectionRange === "function") {
      el.setSelectionRange(activeMatchRange.start, activeMatchRange.end);
    }
    // Scroll textarea internally toward the matched line when content overflows.
    if (el.scrollHeight > el.clientHeight && value.length > 0) {
      const ratio = activeMatchRange.start / value.length;
      el.scrollTop = Math.max(
        0,
        Math.round(ratio * el.scrollHeight - el.clientHeight / 2),
      );
    }
  }, [activeMatchRange, value]);

  const overLimit = value.length > maxLength;
  const saving = saveState === "saving";
  const hasError = saveState === "error" || overLimit;
  const storageUnavailable = localDraftState === "unavailable";

  let statusText = "已与课堂同步";
  if (overLimit) {
    statusText = `超出 ${maxLength.toLocaleString("zh-CN")} 字符上限`;
  } else if (conflict) {
    statusText = "检测到版本冲突 · 请整理后保存";
  } else if (saving) {
    statusText = "正在保存笔记…";
  } else if (saveState === "error") {
    statusText =
      localDraftState === "persisted"
        ? "保存未完成 · 草稿已存入本地浏览器"
        : storageUnavailable
          ? "保存未完成 · 本地存储不可用，请立即导出 Markdown"
          : "保存未完成 · 仅暂存于当前页面";
  } else if (dirty) {
    statusText =
      localDraftState === "persisted"
        ? "已写入本地草稿 · 等待自动保存…"
        : storageUnavailable
          ? "本地存储不可用 · 等待自动保存…"
          : "等待自动保存…";
  } else if (saveState === "saved") {
    statusText = "已自动保存";
  }

  const canSave = !disabled && dirty && !saving && !overLimit;

  return (
    <div className="notes-editor-wrap">
      <textarea
        ref={textareaRef}
        className="notes-editor"
        aria-label={ariaLabel}
        placeholder={placeholder}
        disabled={disabled}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
            e.preventDefault();
            if (canSave) {
              void onSave();
            }
          }
        }}
      />
      <div className="notes-actions">
        <LiveStatusRegion
          as="span"
          className={
            "saved-label" +
            (hasError || storageUnavailable
              ? " is-error"
              : saving
                ? " is-saving"
                : "")
          }
        >
          {statusText}
        </LiveStatusRegion>
        <div className="notes-btn-group">
          {getCurrentTimestampMs && (
            <button
              type="button"
              className="outline-btn notes-timestamp-btn"
              disabled={disabled}
              title="在光标处插入当前课堂时间戳 [MM:SS]"
              onClick={handleInsertCurrentTimestamp}
            >
              <Clock size={13} aria-hidden="true" />
              插入时间戳
            </button>
          )}
          {dirty && hasError && (
            <button
              type="button"
              className="outline-btn notes-discard-btn"
              disabled={disabled}
              onClick={onDiscard}
            >
              <RotateCcw size={13} aria-hidden="true" />
              放弃更改
            </button>
          )}
          <button
            type="button"
            className="outline-btn"
            disabled={!canSave}
            onClick={() => void onSave()}
          >
            <Save size={14} aria-hidden="true" />
            {saving
              ? "保存中…"
              : saveState === "error" && !conflict && !overLimit
                ? "重试保存"
                : "保存笔记"}
          </button>
        </div>
      </div>
      {bookmarkedSegments !== undefined && (
        <div className="notes-bookmarks-section">
          <button
            type="button"
            className="notes-bookmarks-toggle"
            aria-expanded={bookmarksOpen}
            onClick={() => setBookmarksOpen((open) => !open)}
          >
            <span className="notes-bookmarks-toggle-label">
              {bookmarksOpen ? (
                <ChevronDown size={14} aria-hidden="true" />
              ) : (
                <ChevronRight size={14} aria-hidden="true" />
              )}
              <Bookmark
                size={13}
                aria-hidden="true"
                fill={bookmarkedSegments.length > 0 ? "currentColor" : "none"}
              />
              <span>已收藏片段</span>
              <span className="notes-bookmarks-count">
                {bookmarkedSegments.length}
              </span>
            </span>
          </button>
          {bookmarksOpen && (
            <div className="notes-bookmarks-body">
              {bookmarkedSegments.length > 0 ? (
                <ul className="notes-bookmarks-list">
                  {bookmarkedSegments.map((seg) => {
                    const timeLabel = formatTime(seg.offset_ms);
                    return (
                      <li key={seg.id} className="notes-bookmark-item">
                        <button
                          type="button"
                          className="notes-bookmark-jump"
                          onClick={() => onBookmarkClick?.(seg)}
                          title={`跳转到 ${timeLabel}`}
                        >
                          <span className="notes-bookmark-time">
                            {timeLabel}
                          </span>
                          <span className="notes-bookmark-text">
                            <span className="notes-bookmark-en" lang="en">
                              {seg.english}
                            </span>
                            {seg.chinese.trim() && (
                              <span className="notes-bookmark-zh">
                                {seg.chinese}
                              </span>
                            )}
                          </span>
                        </button>
                        <button
                          type="button"
                          className="notes-bookmark-insert-btn"
                          disabled={disabled}
                          aria-label={`插入时间戳 [${timeLabel}]`}
                          title={`插入 [${timeLabel}] 到笔记`}
                          onClick={() => insertTimestampAtCursor(seg.offset_ms)}
                        >
                          <Plus size={12} aria-hidden="true" />
                        </button>
                      </li>
                    );
                  })}
                </ul>
              ) : (
                <p className="notes-bookmarks-empty">
                  还没有收藏的片段。点击转写行右侧的书签图标即可标记重点。
                </p>
              )}
            </div>
          )}
        </div>
      )}
      {storageUnavailable && (
        <div className="notes-feedback is-warning storage-warning-inline" role="alert">
          <span>
            浏览器本地存储不可用（可能处于隐私模式或空间已满），刷新页面可能丢失未同步草稿，请立即导出 Markdown 备份。
          </span>
          {onExport && (
            <button
              type="button"
              className="outline-btn"
              disabled={exporting}
              aria-busy={exporting || undefined}
              onClick={onExport}
            >
              {exporting ? (
                <Loader2
                  size={13}
                  className="summary-spinner"
                  aria-hidden="true"
                />
              ) : (
                <Download size={13} aria-hidden="true" />
              )}
              {exporting ? "正在导出…" : "导出 Markdown"}
            </button>
          )}
        </div>
      )}
      {error && (
        <div
          className={
            "notes-feedback " + (overLimit ? "is-warning" : "is-error")
          }
          role="alert"
        >
          {error}
        </div>
      )}
      {helpText && <p className="help-text">{helpText}</p>}
    </div>
  );
}
