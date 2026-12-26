"use client";
import {
  Fragment,
  useEffect,
  useLayoutEffect,
  useRef,
  type FocusEvent,
  type KeyboardEvent,
  type MouseEvent,
} from "react";
import { Languages, Loader2, Pause, Play, RefreshCw, X } from "lucide-react";
import { formatTime, type Segment } from "@/lib/classroom-types";
import { splitTextByQuery } from "@/lib/transcript-search";
import type {
  ActiveSegmentEdit,
  EditableSegmentField,
  SegmentRetranslatePrompt,
} from "@/lib/segment-edit";

export type BilingualTranscriptRowProps = {
  segment: Segment;
  showTranslation: boolean;
  variant?: "live" | "archive";
  onRetryTranslation?: (segment: Segment) => void;
  highlighted?: boolean;
  searchQuery?: string;
  onTimestampClick?: (segment: Segment) => void;
  isAudioActive?: boolean;
  isAudioPlaying?: boolean;
  hasAudio?: boolean;
  editable?: boolean;
  activeEdit?: ActiveSegmentEdit | null;
  retranslatePrompt?: SegmentRetranslatePrompt | null;
  onStartEdit?: (
    segment: Segment,
    field: EditableSegmentField,
    caretOffset: number | null,
  ) => void;
  onDraftChange?: (draft: string) => void;
  onCommitEdit?: (options?: { advance?: 1 | -1 }) => void;
  onCancelEdit?: () => void;
  onRetryEdit?: () => void;
  onRetranslate?: () => void;
  onDismissRetranslate?: () => void;
};

function hasSelectedText(): boolean {
  if (
    typeof window === "undefined" ||
    typeof window.getSelection !== "function"
  ) {
    return false;
  }
  const selection = window.getSelection();
  return Boolean(selection && selection.toString().length > 0);
}

function caretOffsetFromPoint(
  container: HTMLElement | null,
  clientX: number,
  clientY: number,
  fallbackLength: number,
): number {
  const clamp = (value: number) =>
    Math.max(0, Math.min(fallbackLength, Math.round(value)));
  if (!container || typeof document === "undefined") {
    return clamp(fallbackLength);
  }
  const doc = document as Document & {
    caretPositionFromPoint?: (
      x: number,
      y: number,
    ) => { offsetNode: Node; offset: number } | null;
    caretRangeFromPoint?: (x: number, y: number) => Range | null;
  };
  let targetNode: Node | null = null;
  let targetOffset = 0;
  if (typeof doc.caretPositionFromPoint === "function") {
    const pos = doc.caretPositionFromPoint(clientX, clientY);
    if (pos && container.contains(pos.offsetNode)) {
      targetNode = pos.offsetNode;
      targetOffset = pos.offset;
    }
  } else if (typeof doc.caretRangeFromPoint === "function") {
    const range = doc.caretRangeFromPoint(clientX, clientY);
    if (range && container.contains(range.startContainer)) {
      targetNode = range.startContainer;
      targetOffset = range.startOffset;
    }
  }
  if (!targetNode) return clamp(fallbackLength);
  if (targetNode === container) {
    let total = 0;
    const limit = Math.min(targetOffset, container.childNodes.length);
    for (let i = 0; i < limit; i++) {
      total += container.childNodes[i].textContent?.length ?? 0;
    }
    return clamp(total);
  }
  let offset = 0;
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  let node = walker.nextNode();
  while (node) {
    if (node === targetNode) {
      return clamp(offset + targetOffset);
    }
    offset += node.textContent?.length ?? 0;
    node = walker.nextNode();
  }
  return clamp(fallbackLength);
}

function renderHighlightedText(text: string, query?: string) {
  const trimmed = query?.trim();
  if (!trimmed) return text;
  const parts = splitTextByQuery(text, trimmed);
  if (parts.length === 1 && !parts[0].match) return text;
  return parts.map((part, idx) =>
    part.match ? (
      <mark key={idx} className="transcript-match">
        {part.text}
      </mark>
    ) : (
      <Fragment key={idx}>{part.text}</Fragment>
    ),
  );
}

function InlineSegmentTextarea({
  value,
  field,
  variant,
  initialCaretOffset,
  disabled,
  hasError,
  onChange,
  onCommit,
  onCancel,
}: {
  value: string;
  field: EditableSegmentField;
  variant: "live" | "archive";
  initialCaretOffset: number | null;
  disabled: boolean;
  hasError: boolean;
  onChange: (nextValue: string) => void;
  onCommit: (options?: { advance?: 1 | -1 }) => void;
  onCancel: () => void;
}) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const initializedRef = useRef(false);

  const syncHeight = () => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.max(el.scrollHeight, 28)}px`;
  };

  useLayoutEffect(() => {
    syncHeight();
  }, [value]);

  useEffect(() => {
    const el = ref.current;
    if (!el || initializedRef.current) return;
    initializedRef.current = true;
    el.focus({ preventScroll: true });
    const caret = Math.max(
      0,
      Math.min(el.value.length, initialCaretOffset ?? el.value.length),
    );
    try {
      el.setSelectionRange(caret, caret);
    } catch {
      // Ignore selection range errors on unsupported inputs.
    }
    syncHeight();
  }, [initialCaretOffset]);

  function handleKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.nativeEvent.isComposing || e.keyCode === 229) {
      return;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      onCancel();
      return;
    }
    if (e.key === "Tab") {
      e.preventDefault();
      onCommit({ advance: e.shiftKey ? -1 : 1 });
      return;
    }
    if (e.key === "Enter") {
      if (e.metaKey || e.ctrlKey) {
        e.preventDefault();
        onCommit();
        return;
      }
      if (!e.shiftKey) {
        e.preventDefault();
        onCommit({ advance: 1 });
      }
    }
  }

  function handleBlur(e: FocusEvent<HTMLTextAreaElement>) {
    if (disabled || hasError) return;
    const related = e.relatedTarget;
    if (
      related instanceof HTMLElement &&
      related.closest("[data-segment-edit-control]")
    ) {
      return;
    }
    onCommit();
  }

  const className =
    variant === "archive"
      ? field === "english"
        ? "segment-inline-textarea is-archive is-english"
        : "segment-inline-textarea is-archive is-chinese"
      : field === "english"
        ? "segment-inline-textarea is-live is-english"
        : "segment-inline-textarea is-live is-chinese";

  return (
    <textarea
      ref={ref}
      className={className}
      lang={field === "english" ? "en" : undefined}
      aria-label={field === "english" ? "编辑英文原文" : "编辑中文译文"}
      rows={1}
      value={value}
      disabled={disabled}
      placeholder={field === "chinese" ? "输入中文译文…" : "输入英文原文…"}
      onChange={(e) => {
        onChange(e.target.value);
      }}
      onKeyDown={handleKeyDown}
      onBlur={handleBlur}
    />
  );
}

export function BilingualTranscriptRow({
  segment,
  showTranslation,
  variant = "live",
  onRetryTranslation,
  highlighted = false,
  searchQuery,
  onTimestampClick,
  isAudioActive = false,
  isAudioPlaying = false,
  hasAudio = false,
  editable = false,
  activeEdit = null,
  retranslatePrompt = null,
  onStartEdit,
  onDraftChange,
  onCommitEdit,
  onCancelEdit,
  onRetryEdit,
  onRetranslate,
  onDismissRetranslate,
}: BilingualTranscriptRowProps) {
  const isEditingHere =
    editable && activeEdit !== null && activeEdit.segmentId === segment.id;
  const isEditingEnglish = isEditingHere && activeEdit.field === "english";
  const isEditingChinese = isEditingHere && activeEdit.field === "chinese";
  const showRetranslate =
    retranslatePrompt !== null &&
    retranslatePrompt.segmentId === segment.id &&
    !isEditingHere;

  function handleParagraphClick(
    e: MouseEvent<HTMLParagraphElement>,
    field: EditableSegmentField,
    rawText: string,
  ) {
    if (!editable || !onStartEdit) return;
    if (hasSelectedText()) return;
    const caret = caretOffsetFromPoint(
      e.currentTarget,
      e.clientX,
      e.clientY,
      rawText.length,
    );
    onStartEdit(segment, field, caret);
  }

  const editStatusBar = isEditingHere ? (
    <div className="segment-edit-meta" data-segment-edit-control="true">
      {activeEdit.saving ? (
        <span className="segment-edit-saving" role="status">
          <Loader2 size={12} className="summary-spinner" aria-hidden="true" />
          正在保存…
        </span>
      ) : activeEdit.error ? (
        <div className="segment-edit-error" role="alert">
          <span>{activeEdit.error.message}</span>
          <div className="segment-edit-error-actions">
            {onRetryEdit && (
              <button
                type="button"
                className="segment-edit-action-btn is-primary"
                data-segment-edit-control="true"
                onClick={onRetryEdit}
              >
                <RefreshCw size={11} aria-hidden="true" />
                {activeEdit.error.status === 409 ? "刷新并重试" : "重试保存"}
              </button>
            )}
            {onCancelEdit && (
              <button
                type="button"
                className="segment-edit-action-btn"
                data-segment-edit-control="true"
                onClick={onCancelEdit}
              >
                放弃更改
              </button>
            )}
          </div>
        </div>
      ) : (
        <span className="segment-edit-hint">
          Enter / Tab 下一项 · Ctrl/Cmd+Enter 保存 · Esc 取消
        </span>
      )}
    </div>
  ) : null;

  const retranslateBar = showRetranslate ? (
    <div className="segment-retranslate-bar">
      {onRetranslate && (
        <button
          type="button"
          className="segment-retranslate-btn"
          disabled={retranslatePrompt.running}
          onClick={onRetranslate}
        >
          {retranslatePrompt.running ? (
            <Loader2 size={12} className="summary-spinner" aria-hidden="true" />
          ) : (
            <Languages size={12} aria-hidden="true" />
          )}
          {retranslatePrompt.running ? "正在重新翻译…" : "重新翻译此段"}
        </button>
      )}
      {retranslatePrompt.error && (
        <span className="segment-retranslate-error" role="alert">
          {retranslatePrompt.error.message}
        </span>
      )}
      {onDismissRetranslate && !retranslatePrompt.running && (
        <button
          type="button"
          className="segment-retranslate-dismiss"
          aria-label="关闭重新翻译提示"
          onClick={onDismissRetranslate}
        >
          <X size={12} aria-hidden="true" />
        </button>
      )}
    </div>
  ) : null;

  if (variant === "archive") {
    const timeLabel = formatTime(segment.offset_ms);
    const articleClass = [
      "record-transcript",
      highlighted ? "is-highlighted" : "",
      isAudioActive ? "is-audio-active" : "",
      isEditingHere ? "is-editing" : "",
    ]
      .filter(Boolean)
      .join(" ");
    return (
      <article className={articleClass}>
        <button
          type="button"
          className={
            isAudioActive
              ? "record-timestamp-btn is-active"
              : hasAudio
                ? "record-timestamp-btn has-audio"
                : "record-timestamp-btn"
          }
          aria-label={
            hasAudio
              ? isAudioActive && isAudioPlaying
                ? `正在播放 ${timeLabel}，点击从此处重播`
                : `从 ${timeLabel} 播放音频`
              : `时间戳 ${timeLabel}`
          }
          aria-pressed={isAudioActive ? true : undefined}
          title={hasAudio ? `从 ${timeLabel} 播放` : timeLabel}
          data-segment-edit-control="true"
          onMouseDown={(e) => {
            if (e.button === 0) e.preventDefault();
          }}
          onClick={
            onTimestampClick ? () => onTimestampClick(segment) : undefined
          }
        >
          {isAudioActive ? (
            isAudioPlaying ? (
              <Pause
                size={11}
                aria-hidden="true"
                className="record-timestamp-icon"
              />
            ) : (
              <Play
                size={11}
                aria-hidden="true"
                className="record-timestamp-icon"
              />
            )
          ) : hasAudio ? (
            <Play
              size={11}
              aria-hidden="true"
              className="record-timestamp-icon is-hover-only"
            />
          ) : null}
          <span>{timeLabel}</span>
        </button>
        <div>
          {isEditingEnglish && onDraftChange && onCommitEdit && onCancelEdit ? (
            <InlineSegmentTextarea
              key={`${segment.id}:english`}
              value={activeEdit.draft}
              field="english"
              variant="archive"
              initialCaretOffset={activeEdit.initialCaretOffset}
              disabled={activeEdit.saving}
              hasError={Boolean(activeEdit.error)}
              onChange={onDraftChange}
              onCommit={onCommitEdit}
              onCancel={onCancelEdit}
            />
          ) : (
            <p
              lang="en"
              className={editable ? "segment-editable-text" : undefined}
              title={editable ? "点击编辑英文原文" : undefined}
              onClick={
                editable
                  ? (e) => handleParagraphClick(e, "english", segment.english)
                  : undefined
              }
            >
              {renderHighlightedText(segment.english, searchQuery)}
            </p>
          )}
          {showTranslation &&
            (isEditingChinese &&
            onDraftChange &&
            onCommitEdit &&
            onCancelEdit ? (
              <InlineSegmentTextarea
                key={`${segment.id}:chinese`}
                value={activeEdit.draft}
                field="chinese"
                variant="archive"
                initialCaretOffset={activeEdit.initialCaretOffset}
                disabled={activeEdit.saving}
                hasError={Boolean(activeEdit.error)}
                onChange={onDraftChange}
                onCommit={onCommitEdit}
                onCancel={onCancelEdit}
              />
            ) : (
              <p
                className={
                  editable
                    ? "record-chinese segment-editable-text"
                    : "record-chinese"
                }
                title={editable ? "点击编辑中文译文" : undefined}
                onClick={
                  editable
                    ? (e) => handleParagraphClick(e, "chinese", segment.chinese)
                    : undefined
                }
              >
                {segment.chinese
                  ? renderHighlightedText(segment.chinese, searchQuery)
                  : "这段尚未保存翻译。"}
              </p>
            ))}
          {editStatusBar}
          {retranslateBar}
        </div>
      </article>
    );
  }

  const liveArticleClass = [
    "transcript-row",
    highlighted ? "is-highlighted" : "",
    isEditingHere ? "is-editing" : "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <article className={liveArticleClass}>
      <span className="timestamp">{formatTime(segment.offset_ms)}</span>
      <div>
        {isEditingEnglish && onDraftChange && onCommitEdit && onCancelEdit ? (
          <InlineSegmentTextarea
            key={`${segment.id}:english`}
            value={activeEdit.draft}
            field="english"
            variant="live"
            initialCaretOffset={activeEdit.initialCaretOffset}
            disabled={activeEdit.saving}
            hasError={Boolean(activeEdit.error)}
            onChange={onDraftChange}
            onCommit={onCommitEdit}
            onCancel={onCancelEdit}
          />
        ) : (
          <p
            className={
              editable ? "english segment-editable-text" : "english"
            }
            lang="en"
            title={editable ? "点击编辑英文原文" : undefined}
            onClick={
              editable
                ? (e) => handleParagraphClick(e, "english", segment.english)
                : undefined
            }
          >
            {renderHighlightedText(segment.english, searchQuery)}
          </p>
        )}
        {showTranslation &&
          (isEditingChinese &&
          onDraftChange &&
          onCommitEdit &&
          onCancelEdit ? (
            <InlineSegmentTextarea
              key={`${segment.id}:chinese`}
              value={activeEdit.draft}
              field="chinese"
              variant="live"
              initialCaretOffset={activeEdit.initialCaretOffset}
              disabled={activeEdit.saving}
              hasError={Boolean(activeEdit.error)}
              onChange={onDraftChange}
              onCommit={onCommitEdit}
              onCancel={onCancelEdit}
            />
          ) : segment.chinese ? (
            <>
              <p
                className={
                  editable ? "chinese segment-editable-text" : "chinese"
                }
                title={editable ? "点击编辑中文译文" : undefined}
                onClick={
                  editable
                    ? (e) => handleParagraphClick(e, "chinese", segment.chinese)
                    : undefined
                }
              >
                {renderHighlightedText(segment.chinese, searchQuery)}
              </p>
              {segment.refinementError && onRetryTranslation && (
                <button
                  className="translation-retry"
                  onClick={() => onRetryTranslation(segment)}
                >
                  <RefreshCw size={11} aria-hidden="true" />
                  初译已保留 · 重试整理译文
                </button>
              )}
            </>
          ) : segment.translationError && onRetryTranslation ? (
            <button
              className="translation-retry"
              onClick={() => onRetryTranslation(segment)}
            >
              <RefreshCw size={11} aria-hidden="true" />
              翻译失败 · 重试此段
            </button>
          ) : (
            <p
              className={
                editable
                  ? "chinese pending segment-editable-text"
                  : "chinese pending"
              }
              title={editable ? "点击输入中文译文" : undefined}
              onClick={
                editable
                  ? (e) => handleParagraphClick(e, "chinese", "")
                  : undefined
              }
            >
              正在翻译，完成后立即显示…
            </p>
          ))}
        {editStatusBar}
        {retranslateBar}
      </div>
    </article>
  );
}
