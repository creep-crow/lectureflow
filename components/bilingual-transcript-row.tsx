"use client";
import {
  Fragment,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type FocusEvent,
  type FormEvent,
  type KeyboardEvent,
  type MouseEvent,
} from "react";
import {
  AlertCircle,
  Bookmark,
  Languages,
  Loader2,
  Pause,
  Pencil,
  Play,
  RefreshCw,
  UserPlus,
  X,
} from "lucide-react";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import {
  formatTime,
  type Segment,
  type SpeakerLabels,
} from "@/lib/classroom-types";
import { splitTextByQuery } from "@/lib/transcript-search";
import {
  computeCaretOffsetFromClick,
  hasActiveTextSelection,
  type ActiveSegmentEdit,
  type EditableSegmentField,
  type SegmentRetranslatePrompt,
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
  speakerLabels?: SpeakerLabels;
  availableSpeakers?: readonly string[];
  speakerEditable?: boolean;
  onAssignSpeaker?: (
    segment: Segment,
    speaker: string | null,
  ) => void | Promise<void>;
  onRenameSpeaker?: (
    speakerId: string,
    label: string,
  ) => void | Promise<void>;
  bookmarkable?: boolean;
  onToggleBookmark?: (
    segment: Segment,
    bookmarked: boolean,
  ) => void | Promise<void>;
};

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
  const articleElRef = useRef<HTMLElement | null>(null);
  const exitIntentRef = useRef<"keyboard" | "blur" | null>(null);
  const fieldRef = useRef<EditableSegmentField>(field);

  useEffect(() => {
    fieldRef.current = field;
  }, [field]);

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
    articleElRef.current = el.closest("article");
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

  useEffect(() => {
    if (hasError) {
      exitIntentRef.current = null;
    }
  }, [hasError]);

  useEffect(() => {
    if (typeof document === "undefined") return;
    const clearKeyboardExitIntent = (event: Event) => {
      if (exitIntentRef.current !== "keyboard") return;
      if (!disabled && event.target === ref.current) return;
      exitIntentRef.current = null;
    };
    document.addEventListener("pointerdown", clearKeyboardExitIntent, true);
    document.addEventListener("mousedown", clearKeyboardExitIntent, true);
    return () => {
      document.removeEventListener("pointerdown", clearKeyboardExitIntent, true);
      document.removeEventListener("mousedown", clearKeyboardExitIntent, true);
    };
  }, [disabled]);

  useEffect(() => {
    return () => {
      if (exitIntentRef.current !== "keyboard") return;
      const article = articleElRef.current;
      const restoreField = fieldRef.current;
      if (!article || typeof document === "undefined") return;
      queueMicrotask(() => {
        if (!article.isConnected) return;
        const active = document.activeElement;
        const focusLostToDocument =
          !active ||
          active === document.body ||
          active === document.documentElement;
        if (!focusLostToDocument) return;
        const targetEl =
          article.querySelector<HTMLElement>(
            `[data-segment-field="${restoreField}"]`,
          ) ?? article.querySelector<HTMLElement>(".segment-edit-trigger");
        targetEl?.focus({ preventScroll: true });
      });
    };
  }, []);

  function handleKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.nativeEvent.isComposing || e.keyCode === 229) {
      return;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      exitIntentRef.current = "keyboard";
      onCancel();
      return;
    }
    if (e.key === "Tab") {
      e.preventDefault();
      exitIntentRef.current = "keyboard";
      onCommit({ advance: e.shiftKey ? -1 : 1 });
      return;
    }
    if (e.key === "Enter") {
      if (e.metaKey || e.ctrlKey) {
        e.preventDefault();
        exitIntentRef.current = "keyboard";
        onCommit();
        return;
      }
      if (!e.shiftKey) {
        e.preventDefault();
        exitIntentRef.current = "keyboard";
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
    exitIntentRef.current = "blur";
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
        exitIntentRef.current = null;
        onChange(e.target.value);
      }}
      onKeyDown={handleKeyDown}
      onBlur={handleBlur}
    />
  );
}

function resolveSpeakerDisplayName(
  speakerId: string,
  labels?: SpeakerLabels,
): string {
  const custom = labels?.[speakerId]?.trim();
  if (custom) return custom;
  const match = /^speaker[_-]?(\d+)$/i.exec(speakerId.trim());
  if (match) return `Speaker ${match[1]}`;
  return speakerId.trim();
}

function resolveSpeakerColorIndex(speakerId: string): number {
  const match = /^speaker[_-]?(\d+)$/i.exec(speakerId.trim());
  if (match) {
    const n = Number.parseInt(match[1], 10);
    if (Number.isFinite(n) && n >= 1) return (n - 1) % 6;
  }
  let hash = 0;
  for (let i = 0; i < speakerId.length; i++) {
    hash = (hash * 31 + speakerId.charCodeAt(i)) | 0;
  }
  return Math.abs(hash) % 6;
}

function allocateNextSpeakerId(existing: readonly string[]): string {
  const used = new Set(existing);
  let n = 1;
  while (used.has(`speaker_${n}`)) n++;
  return `speaker_${n}`;
}

function resolveSpeakerSaveError(error: unknown): string {
  if (error instanceof Error && error.message.trim()) {
    return error.message.trim();
  }
  if (
    error &&
    typeof error === "object" &&
    "message" in error &&
    typeof (error as { message?: unknown }).message === "string" &&
    (error as { message: string }).message.trim()
  ) {
    return (error as { message: string }).message.trim();
  }
  return "保存失败，请重试";
}

type SpeakerPopoverRetryAction =
  | { kind: "assign"; speakerId: string | null }
  | { kind: "add"; speakerId: string }
  | { kind: "rename"; speakerId: string };

type SpeakerPopoverError = {
  message: string;
  retryAction: SpeakerPopoverRetryAction;
};

const pendingAutoOpenRenameSegments = new Set<string>();

function SpeakerBadgeControl({
  segment,
  speakerLabels,
  availableSpeakers = [],
  speakerEditable = false,
  onAssignSpeaker,
  onRenameSpeaker,
}: {
  segment: Segment;
  speakerLabels?: SpeakerLabels;
  availableSpeakers?: readonly string[];
  speakerEditable?: boolean;
  onAssignSpeaker?: (
    segment: Segment,
    speaker: string | null,
  ) => void | Promise<void>;
  onRenameSpeaker?: (
    speakerId: string,
    label: string,
  ) => void | Promise<void>;
}) {
  const currentSpeaker = segment.speaker?.trim() || null;
  const shouldAutoOpenRename = Boolean(
    currentSpeaker && pendingAutoOpenRenameSegments.has(segment.id),
  );
  const [open, setOpen] = useState(shouldAutoOpenRename);
  const [renameDraft, setRenameDraft] = useState(() =>
    currentSpeaker
      ? (speakerLabels?.[currentSpeaker] ??
        resolveSpeakerDisplayName(currentSpeaker, speakerLabels))
      : "",
  );
  const [busy, setBusy] = useState(false);
  const [errorState, setErrorState] = useState<SpeakerPopoverError | null>(
    null,
  );
  const [focusRenameSeq, setFocusRenameSeq] = useState(0);
  const busyRef = useRef(false);
  const renameInputRef = useRef<HTMLInputElement>(null);
  const pendingFocusRenameRef = useRef(shouldAutoOpenRename);

  const displayName = currentSpeaker
    ? resolveSpeakerDisplayName(currentSpeaker, speakerLabels)
    : "";
  const colorIdx = currentSpeaker
    ? resolveSpeakerColorIndex(currentSpeaker)
    : 0;
  const canEdit = Boolean(
    speakerEditable && (onAssignSpeaker || onRenameSpeaker),
  );

  useEffect(() => {
    if (!open || busy || !pendingFocusRenameRef.current) return;
    const input = renameInputRef.current;
    if (!input) return;
    pendingFocusRenameRef.current = false;
    pendingAutoOpenRenameSegments.delete(segment.id);
    input.focus();
    input.select();
  }, [open, busy, currentSpeaker, focusRenameSeq, segment.id]);

  if (!currentSpeaker && !canEdit) {
    return null;
  }

  if (!canEdit) {
    return (
      <div className="speaker-control-wrap" data-segment-edit-control="true">
        <span className={`speaker-badge is-speaker-${colorIdx}`}>
          {displayName}
        </span>
      </div>
    );
  }

  const speakerOptions = Array.from(
    new Set([
      ...availableSpeakers,
      ...(currentSpeaker ? [currentSpeaker] : []),
    ]),
  );

  function handleOpenChange(nextOpen: boolean) {
    if (!nextOpen && busyRef.current) {
      return;
    }
    if (nextOpen) {
      setErrorState(null);
      pendingFocusRenameRef.current = false;
      pendingAutoOpenRenameSegments.delete(segment.id);
      if (currentSpeaker) {
        setRenameDraft(
          speakerLabels?.[currentSpeaker] ??
            resolveSpeakerDisplayName(currentSpeaker, speakerLabels),
        );
      } else {
        setRenameDraft("");
      }
      setOpen(true);
      return;
    }
    pendingFocusRenameRef.current = false;
    pendingAutoOpenRenameSegments.delete(segment.id);
    setErrorState(null);
    setOpen(false);
  }

  async function handleAssign(speakerId: string | null) {
    if (!onAssignSpeaker || busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setErrorState(null);
    try {
      await onAssignSpeaker(segment, speakerId);
      setOpen(false);
    } catch (error) {
      setErrorState({
        message: resolveSpeakerSaveError(error),
        retryAction: { kind: "assign", speakerId },
      });
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  async function handleAddSpeaker(targetSpeakerId?: string) {
    if (!onAssignSpeaker || busyRef.current) return;
    const nextId = targetSpeakerId ?? allocateNextSpeakerId(speakerOptions);
    busyRef.current = true;
    setBusy(true);
    setErrorState(null);
    const handoffToAssignedBadge = !currentSpeaker;
    if (handoffToAssignedBadge) {
      pendingAutoOpenRenameSegments.add(segment.id);
    }
    try {
      await onAssignSpeaker(segment, nextId);
      setRenameDraft(
        speakerLabels?.[nextId] ??
          resolveSpeakerDisplayName(nextId, speakerLabels),
      );
      pendingFocusRenameRef.current = true;
      setFocusRenameSeq((prev) => prev + 1);
    } catch (error) {
      if (handoffToAssignedBadge) {
        pendingAutoOpenRenameSegments.delete(segment.id);
      }
      setErrorState({
        message: resolveSpeakerSaveError(error),
        retryAction: { kind: "add", speakerId: nextId },
      });
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  async function handleRenameSubmit(e?: FormEvent<HTMLFormElement>) {
    e?.preventDefault();
    if (!currentSpeaker || !onRenameSpeaker || busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setErrorState(null);
    try {
      await onRenameSpeaker(currentSpeaker, renameDraft.trim());
      setOpen(false);
    } catch (error) {
      setErrorState({
        message: resolveSpeakerSaveError(error),
        retryAction: { kind: "rename", speakerId: currentSpeaker },
      });
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  function handleRenameKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (
      e.key === "Enter" &&
      (e.nativeEvent.isComposing || e.keyCode === 229)
    ) {
      e.preventDefault();
    }
  }

  async function handleRetry() {
    if (!errorState || busyRef.current) return;
    const { retryAction } = errorState;
    if (retryAction.kind === "assign") {
      await handleAssign(retryAction.speakerId);
      return;
    }
    if (retryAction.kind === "add") {
      await handleAddSpeaker(retryAction.speakerId);
      return;
    }
    await handleRenameSubmit();
  }

  const popoverNode = (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger asChild>
        {currentSpeaker ? (
          <button
            type="button"
            className={`speaker-badge is-speaker-${colorIdx} is-interactive`}
            title="点击更改本段发言人或全局重命名"
          >
            {displayName}
          </button>
        ) : (
          <button
            type="button"
            className="speaker-add-trigger"
            aria-label="为本段指定发言人"
            title="为本段指定发言人"
            data-segment-edit-control="true"
          >
            <UserPlus size={14} aria-hidden="true" />
          </button>
        )}
      </PopoverTrigger>

      <PopoverContent
        side="bottom"
        align={currentSpeaker ? "start" : "end"}
        sideOffset={6}
        collisionPadding={8}
        avoidCollisions={true}
        className="speaker-popover"
        aria-label="发言人设置"
        data-segment-edit-control="true"
      >
          {onAssignSpeaker && (
            <div className="speaker-popover-section">
              <div className="speaker-popover-title">本段发言人</div>
              <div className="speaker-popover-list">
                {speakerOptions.map((speakerId) => {
                  const selected = speakerId === currentSpeaker;
                  const label = resolveSpeakerDisplayName(
                    speakerId,
                    speakerLabels,
                  );
                  return (
                    <button
                      key={speakerId}
                      type="button"
                      className={
                        "speaker-popover-option" +
                        (selected ? " is-selected" : "")
                      }
                      disabled={busy}
                      onClick={() => void handleAssign(speakerId)}
                    >
                      <span
                        className={`speaker-dot is-speaker-${resolveSpeakerColorIndex(speakerId)}`}
                        aria-hidden="true"
                      />
                      <span className="speaker-option-label">{label}</span>
                      {selected && (
                        <span
                          className="speaker-option-check"
                          aria-hidden="true"
                        >
                          ✓
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
              <div className="speaker-popover-actions">
                <button
                  type="button"
                  className="speaker-popover-action-btn"
                  disabled={busy}
                  onClick={() => void handleAddSpeaker()}
                >
                  <span aria-hidden="true">+</span>
                  新增发言人
                </button>
                {currentSpeaker && (
                  <button
                    type="button"
                    className="speaker-popover-action-btn is-danger"
                    disabled={busy}
                    onClick={() => void handleAssign(null)}
                  >
                    清除
                  </button>
                )}
              </div>
            </div>
          )}

          {currentSpeaker && onRenameSpeaker && (
            <form
              className="speaker-rename-form"
              onSubmit={(e) => void handleRenameSubmit(e)}
            >
              <label
                className="speaker-popover-title"
                htmlFor={`speaker-rename-${segment.id}`}
              >
                全局重命名（全课堂生效）
              </label>
              <div className="speaker-rename-row">
                <input
                  ref={renameInputRef}
                  id={`speaker-rename-${segment.id}`}
                  type="text"
                  className="speaker-rename-input"
                  maxLength={40}
                  value={renameDraft}
                  disabled={busy}
                  placeholder="输入显示名称，如 Prof. Lin"
                  onChange={(e) => setRenameDraft(e.target.value)}
                  onKeyDown={handleRenameKeyDown}
                />
                <button
                  type="submit"
                  className="speaker-rename-submit"
                  disabled={busy}
                >
                  保存
                </button>
              </div>
            </form>
          )}

          {errorState && (
            <div className="speaker-popover-error" role="alert">
              <div className="speaker-popover-error-main">
                <AlertCircle
                  size={14}
                  aria-hidden="true"
                  className="speaker-popover-error-icon"
                />
                <span
                  className="speaker-popover-error-text"
                  title={errorState.message}
                >
                  {errorState.message}
                </span>
              </div>
              <button
                type="button"
                className="speaker-popover-retry-btn"
                disabled={busy}
                onClick={() => void handleRetry()}
              >
                重试
              </button>
            </div>
          )}
        </PopoverContent>
      </Popover>
  );

  if (!currentSpeaker) {
    return popoverNode;
  }

  return (
    <div className="speaker-control-wrap" data-segment-edit-control="true">
      {popoverNode}
    </div>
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
  speakerLabels,
  availableSpeakers,
  speakerEditable = false,
  onAssignSpeaker,
  onRenameSpeaker,
  bookmarkable = false,
  onToggleBookmark,
}: BilingualTranscriptRowProps) {
  const currentSpeaker = segment.speaker?.trim() || null;
  const canEditSpeaker = Boolean(
    speakerEditable && (onAssignSpeaker || onRenameSpeaker),
  );
  const isBookmarked = Boolean(segment.bookmarked);
  const canBookmark = bookmarkable && Boolean(onToggleBookmark);
  const bookmarkButton = canBookmark ? (
    <button
      type="button"
      className={
        isBookmarked
          ? "segment-bookmark-btn is-bookmarked"
          : "segment-bookmark-btn"
      }
      aria-pressed={isBookmarked}
      aria-label={isBookmarked ? "取消收藏此片段" : "收藏此片段"}
      title={isBookmarked ? "取消收藏" : "收藏重点片段"}
      data-segment-edit-control="true"
      onMouseDown={(e) => {
        if (e.button === 0) e.preventDefault();
      }}
      onClick={() => void onToggleBookmark?.(segment, !isBookmarked)}
    >
      <Bookmark
        size={14}
        aria-hidden="true"
        fill={isBookmarked ? "currentColor" : "none"}
      />
    </button>
  ) : null;
  const isEditingHere =
    activeEdit !== null && activeEdit.segmentId === segment.id;
  const isEditingEnglish = isEditingHere && activeEdit.field === "english";
  const isEditingChinese = isEditingHere && activeEdit.field === "chinese";
  const showRetranslate =
    retranslatePrompt !== null &&
    retranslatePrompt.segmentId === segment.id &&
    !isEditingHere;
  const timeLabel = formatTime(segment.offset_ms);
  const editHintId = editable ? `segment-edit-hint-${segment.id}` : undefined;
  const editHintNode = editHintId ? (
    <span id={editHintId} className="sr-only">
      按 Enter 或空格编辑
    </span>
  ) : null;

  function handleEditTriggerClick() {
    if (!editable || !onStartEdit || isEditingHere) return;
    onStartEdit(segment, "english", segment.english.length);
  }

  function handleParagraphClick(
    e: MouseEvent<HTMLParagraphElement>,
    field: EditableSegmentField,
    rawText: string,
  ) {
    if (!editable || !onStartEdit) return;
    if (hasActiveTextSelection()) return;
    const caret = computeCaretOffsetFromClick(
      e.currentTarget,
      e.clientX,
      e.clientY,
      rawText.length,
    );
    onStartEdit(segment, field, caret);
  }

  function handleParagraphKeyDown(
    e: KeyboardEvent<HTMLParagraphElement>,
    field: EditableSegmentField,
    rawText: string,
  ) {
    if (!editable || !onStartEdit) return;
    if (e.key === "Enter" || e.key === " " || e.key === "Spacebar") {
      e.preventDefault();
      onStartEdit(segment, field, rawText.length);
    }
  }

  const editTriggerButton = editable ? (
    <button
      type="button"
      className={
        isEditingHere
          ? "icon-btn segment-edit-trigger is-active"
          : "icon-btn segment-edit-trigger"
      }
      aria-label={`编辑 ${timeLabel} 片段`}
      aria-pressed={isEditingHere ? true : undefined}
      title="编辑此段转写"
      data-segment-edit-control={isEditingHere ? "true" : undefined}
      onClick={handleEditTriggerClick}
    >
      <Pencil size={14} aria-hidden="true" />
    </button>
  ) : null;
  const speakerActionButton =
    !currentSpeaker && canEditSpeaker ? (
      <SpeakerBadgeControl
        segment={segment}
        speakerLabels={speakerLabels}
        availableSpeakers={availableSpeakers}
        speakerEditable={speakerEditable}
        onAssignSpeaker={onAssignSpeaker}
        onRenameSpeaker={onRenameSpeaker}
      />
    ) : null;
  const rowActions =
    speakerActionButton || bookmarkButton || editTriggerButton ? (
      <div className="segment-row-actions">
        {speakerActionButton}
        {bookmarkButton}
        {editTriggerButton}
      </div>
    ) : null;
  const hasRowActions = Boolean(rowActions);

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
    const articleClass = [
      "record-transcript",
      highlighted ? "is-highlighted" : "",
      isAudioActive ? "is-audio-active" : "",
      isBookmarked ? "is-bookmarked" : "",
      isEditingHere ? "is-editing" : "",
      hasRowActions ? "has-row-actions" : "",
      canBookmark ? "has-bookmark-control" : "",
    ]
      .filter(Boolean)
      .join(" ");
    const archiveEnglishNode =
      isEditingEnglish && onDraftChange && onCommitEdit && onCancelEdit ? (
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
          tabIndex={editable ? 0 : undefined}
          role={editable ? "button" : undefined}
          aria-describedby={editHintId}
          data-segment-field={editable ? "english" : undefined}
          title={editable ? "点击或按 Enter 编辑英文原文" : undefined}
          onClick={
            editable
              ? (e) => handleParagraphClick(e, "english", segment.english)
              : undefined
          }
          onKeyDown={
            editable
              ? (e) => handleParagraphKeyDown(e, "english", segment.english)
              : undefined
          }
        >
          {renderHighlightedText(segment.english, searchQuery)}
        </p>
      );
    const archiveChineseNode = showTranslation
      ? isEditingChinese && onDraftChange && onCommitEdit && onCancelEdit ? (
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
            tabIndex={editable ? 0 : undefined}
            role={editable ? "button" : undefined}
            aria-describedby={editHintId}
            data-segment-field={editable ? "chinese" : undefined}
            title={editable ? "点击或按 Enter 编辑中文译文" : undefined}
            onClick={
              editable
                ? (e) => handleParagraphClick(e, "chinese", segment.chinese)
                : undefined
            }
            onKeyDown={
              editable
                ? (e) => handleParagraphKeyDown(e, "chinese", segment.chinese)
                : undefined
            }
          >
            {segment.chinese.trim()
              ? renderHighlightedText(segment.chinese, searchQuery)
              : "这段尚未保存翻译。"}
          </p>
        )
      : null;
    return (
      <article
        className={articleClass}
        data-editable={editable ? "true" : undefined}
        data-has-actions={rowActions ? "true" : undefined}
      >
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
        {currentSpeaker ? (
          <div className="segment-row-content">
            <SpeakerBadgeControl
              segment={segment}
              speakerLabels={speakerLabels}
              availableSpeakers={availableSpeakers}
              speakerEditable={speakerEditable}
              onAssignSpeaker={onAssignSpeaker}
              onRenameSpeaker={onRenameSpeaker}
            />
            {archiveEnglishNode}
            {archiveChineseNode}
            {editStatusBar}
            {retranslateBar}
            {editHintNode}
          </div>
        ) : (
          <div className="segment-row-content">
            {archiveEnglishNode}
            {archiveChineseNode}
            {editStatusBar}
            {retranslateBar}
            {editHintNode}
          </div>
        )}
        {rowActions}
      </article>
    );
  }

  const liveArticleClass = [
    "transcript-row",
    highlighted ? "is-highlighted" : "",
    isBookmarked ? "is-bookmarked" : "",
    isEditingHere ? "is-editing" : "",
    hasRowActions ? "has-row-actions" : "",
    canBookmark ? "has-bookmark-control" : "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <article
      className={liveArticleClass}
      data-editable={editable ? "true" : undefined}
      data-has-actions={rowActions ? "true" : undefined}
    >
      <span className="timestamp">{timeLabel}</span>
      <div className="segment-row-content">
        {currentSpeaker && (
          <SpeakerBadgeControl
            segment={segment}
            speakerLabels={speakerLabels}
            availableSpeakers={availableSpeakers}
            speakerEditable={speakerEditable}
            onAssignSpeaker={onAssignSpeaker}
            onRenameSpeaker={onRenameSpeaker}
          />
        )}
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
            tabIndex={editable ? 0 : undefined}
            role={editable ? "button" : undefined}
            aria-describedby={editHintId}
            data-segment-field={editable ? "english" : undefined}
            title={editable ? "点击或按 Enter 编辑英文原文" : undefined}
            onClick={
              editable
                ? (e) => handleParagraphClick(e, "english", segment.english)
                : undefined
            }
            onKeyDown={
              editable
                ? (e) => handleParagraphKeyDown(e, "english", segment.english)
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
          ) : segment.chinese.trim() ? (
            <>
              <p
                className={
                  editable ? "chinese segment-editable-text" : "chinese"
                }
                tabIndex={editable ? 0 : undefined}
                role={editable ? "button" : undefined}
                aria-describedby={editHintId}
                data-segment-field={editable ? "chinese" : undefined}
                title={editable ? "点击或按 Enter 编辑中文译文" : undefined}
                onClick={
                  editable
                    ? (e) => handleParagraphClick(e, "chinese", segment.chinese)
                    : undefined
                }
                onKeyDown={
                  editable
                    ? (e) =>
                        handleParagraphKeyDown(e, "chinese", segment.chinese)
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
              tabIndex={editable ? 0 : undefined}
              role={editable ? "button" : undefined}
              aria-describedby={editHintId}
              data-segment-field={editable ? "chinese" : undefined}
              title={editable ? "点击或按 Enter 输入中文译文" : undefined}
              onClick={
                editable
                  ? (e) => handleParagraphClick(e, "chinese", "")
                  : undefined
              }
              onKeyDown={
                editable
                  ? (e) => handleParagraphKeyDown(e, "chinese", "")
                  : undefined
              }
            >
              正在翻译，完成后立即显示…
            </p>
          ))}
        {editStatusBar}
        {retranslateBar}
        {editHintNode}
      </div>
      {rowActions}
    </article>
  );
}
