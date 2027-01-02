"use client";
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";
import { BilingualTranscriptRow } from "@/components/bilingual-transcript-row";
import type { Segment, SpeakerLabels } from "@/lib/classroom-types";
import type {
  ActiveSegmentEdit,
  EditableSegmentField,
  SegmentRetranslatePrompt,
} from "@/lib/segment-edit";
import type { SegmentEditorController } from "@/hooks/use-segment-editor";
import {
  DEFAULT_FALLBACK_COUNT,
  DEFAULT_OVERSCAN,
  HeightFenwickTree,
  computeVirtualRange,
  estimateSegmentHeight,
} from "@/lib/virtual-list";

export const TranscriptRow = memo(function TranscriptRow({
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
}: {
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
}) {
  return (
    <BilingualTranscriptRow
      segment={segment}
      showTranslation={showTranslation}
      variant={variant}
      onRetryTranslation={onRetryTranslation}
      highlighted={highlighted}
      searchQuery={searchQuery}
      onTimestampClick={onTimestampClick}
      isAudioActive={isAudioActive}
      isAudioPlaying={isAudioPlaying}
      hasAudio={hasAudio}
      editable={editable}
      activeEdit={activeEdit}
      retranslatePrompt={retranslatePrompt}
      onStartEdit={onStartEdit}
      onDraftChange={onDraftChange}
      onCommitEdit={onCommitEdit}
      onCancelEdit={onCancelEdit}
      onRetryEdit={onRetryEdit}
      onRetranslate={onRetranslate}
      onDismissRetranslate={onDismissRetranslate}
      speakerLabels={speakerLabels}
      availableSpeakers={availableSpeakers}
      speakerEditable={speakerEditable}
      onAssignSpeaker={onAssignSpeaker}
      onRenameSpeaker={onRenameSpeaker}
      bookmarkable={bookmarkable}
      onToggleBookmark={onToggleBookmark}
    />
  );
});

const MeasuredTranscriptRow = memo(function MeasuredTranscriptRow({
  segment,
  measureKey,
  showTranslation,
  variant,
  onRetryTranslation,
  highlighted,
  searchQuery,
  onTimestampClick,
  isAudioActive,
  isAudioPlaying,
  hasAudio,
  registerNode,
  editable,
  activeEdit,
  retranslatePrompt,
  onStartEdit,
  onDraftChange,
  onCommitEdit,
  onCancelEdit,
  onRetryEdit,
  onRetranslate,
  onDismissRetranslate,
  speakerLabels,
  availableSpeakers,
  speakerEditable,
  onAssignSpeaker,
  onRenameSpeaker,
  bookmarkable,
  onToggleBookmark,
}: {
  segment: Segment;
  measureKey: string;
  showTranslation: boolean;
  variant: "live" | "archive";
  onRetryTranslation?: (segment: Segment) => void;
  highlighted?: boolean;
  searchQuery?: string;
  onTimestampClick?: (segment: Segment) => void;
  isAudioActive?: boolean;
  isAudioPlaying?: boolean;
  hasAudio?: boolean;
  registerNode: (node: HTMLDivElement | null, key: string) => void;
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
}) {
  const refCallback = useCallback(
    (node: HTMLDivElement | null) => {
      registerNode(node, measureKey);
    },
    [measureKey, registerNode],
  );
  return (
    <div ref={refCallback} data-segment-id={segment.id}>
      <TranscriptRow
        segment={segment}
        showTranslation={showTranslation}
        variant={variant}
        onRetryTranslation={onRetryTranslation}
        highlighted={highlighted}
        searchQuery={searchQuery}
        onTimestampClick={onTimestampClick}
        isAudioActive={isAudioActive}
        isAudioPlaying={isAudioPlaying}
        hasAudio={hasAudio}
        editable={editable}
        activeEdit={activeEdit}
        retranslatePrompt={retranslatePrompt}
        onStartEdit={onStartEdit}
        onDraftChange={onDraftChange}
        onCommitEdit={onCommitEdit}
        onCancelEdit={onCancelEdit}
        onRetryEdit={onRetryEdit}
        onRetranslate={onRetranslate}
        onDismissRetranslate={onDismissRetranslate}
        speakerLabels={speakerLabels}
        availableSpeakers={availableSpeakers}
        speakerEditable={speakerEditable}
        onAssignSpeaker={onAssignSpeaker}
        onRenameSpeaker={onRenameSpeaker}
        bookmarkable={bookmarkable}
        onToggleBookmark={onToggleBookmark}
      />
    </div>
  );
});

export type TranscriptScrollTarget = {
  segmentId: string;
  seq: number;
};

export const TranscriptList = memo(function TranscriptList({
  segments,
  showTranslation,
  onRetryTranslation,
  variant = "live",
  scrollContainerRef,
  onContentResize,
  overscan = DEFAULT_OVERSCAN,
  fallbackCount = DEFAULT_FALLBACK_COUNT,
  highlightedSegmentId = null,
  activeAudioSegmentId = null,
  isAudioPlaying = false,
  hasAudio = false,
  onTimestampClick,
  searchQuery,
  scrollTarget = null,
  segmentEditor,
  speakerLabels,
  availableSpeakers,
  speakerEditable = false,
  onAssignSpeaker,
  onRenameSpeaker,
  bookmarkable = false,
  onToggleBookmark,
}: {
  segments: Segment[];
  showTranslation: boolean;
  onRetryTranslation?: (segment: Segment) => void;
  variant?: "live" | "archive";
  scrollContainerRef?: RefObject<HTMLDivElement | null>;
  onContentResize?: () => void;
  overscan?: number;
  fallbackCount?: number;
  highlightedSegmentId?: string | null;
  activeAudioSegmentId?: string | null;
  isAudioPlaying?: boolean;
  hasAudio?: boolean;
  onTimestampClick?: (segment: Segment) => void;
  searchQuery?: string;
  scrollTarget?: TranscriptScrollTarget | null;
  segmentEditor?: SegmentEditorController;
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
}) {
  const [viewport, setViewport] = useState({ scrollTop: 0, height: 0 });
  const [layoutVersion, setLayoutVersion] = useState(0);
  const measuredHeightsRef = useRef<Map<string, number>>(new Map());
  const heightIndexRef = useRef<HeightFenwickTree>(new HeightFenwickTree());
  const idToIndexRef = useRef<Map<string, number>>(new Map());
  const prevReconcileRef = useRef<{
    segments: Segment[];
    showTranslation: boolean;
    variant: "live" | "archive";
  } | null>(null);
  const modePrefix = showTranslation ? "b:" : "e:";
  const latestConfigRef = useRef<{
    segments: Segment[];
    showTranslation: boolean;
    variant: "live" | "archive";
    modePrefix: string;
  }>({ segments, showTranslation, variant, modePrefix });
  const containerWidthRef = useRef(0);
  const rowObserverRef = useRef<ResizeObserver | null>(null);
  const observedNodesRef = useRef<Map<HTMLElement, string>>(new Map());
  const onContentResizeRef = useRef(onContentResize);

  useEffect(() => {
    onContentResizeRef.current = onContentResize;
  }, [onContentResize]);

  useEffect(() => {
    const el = scrollContainerRef?.current;
    if (!el) return;
    let frame: number | null = null;
    const syncViewport = () => {
      const nextScrollTop = el.scrollTop;
      const nextHeight = el.clientHeight;
      setViewport((prev) =>
        prev.scrollTop === nextScrollTop && prev.height === nextHeight
          ? prev
          : { scrollTop: nextScrollTop, height: nextHeight },
      );
    };
    const scheduleSync = () => {
      if (frame !== null) return;
      frame = requestAnimationFrame(() => {
        frame = null;
        syncViewport();
      });
    };
    frame = requestAnimationFrame(() => {
      frame = null;
      containerWidthRef.current = el.clientWidth;
      syncViewport();
    });
    el.addEventListener("scroll", scheduleSync, { passive: true });
    let resizeObserver: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      resizeObserver = new ResizeObserver(() => {
        const nextWidth = el.clientWidth;
        if (
          containerWidthRef.current > 0 &&
          Math.abs(nextWidth - containerWidthRef.current) > 4
        ) {
          containerWidthRef.current = nextWidth;
          if (measuredHeightsRef.current.size > 0) {
            measuredHeightsRef.current.clear();
            const {
              segments: currentSegments,
              showTranslation: currentShowTranslation,
              variant: currentVariant,
            } = latestConfigRef.current;
            heightIndexRef.current.reset(currentSegments.length, (i) =>
              estimateSegmentHeight(
                currentSegments[i],
                currentShowTranslation,
                currentVariant,
              ),
            );
            setLayoutVersion((v) => v + 1);
          }
        } else if (nextWidth > 0) {
          containerWidthRef.current = nextWidth;
        }
        syncViewport();
      });
      resizeObserver.observe(el);
    }
    return () => {
      el.removeEventListener("scroll", scheduleSync);
      if (frame !== null) cancelAnimationFrame(frame);
      resizeObserver?.disconnect();
    };
  }, [scrollContainerRef]);

  useEffect(() => {
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      const updates: [string, number][] = [];
      for (const entry of entries) {
        const target = entry.target as HTMLElement;
        const key = observedNodesRef.current.get(target);
        if (!key) continue;
        const borderBox = entry.borderBoxSize?.[0]?.blockSize;
        const measured = Math.round(
          borderBox ?? target.offsetHeight ?? entry.contentRect.height,
        );
        if (measured > 0) {
          updates.push([key, measured]);
        }
      }
      if (!updates.length) return;
      let changed = false;
      let activeLayoutChanged = false;
      const measuredMap = measuredHeightsRef.current;
      const heightIndex = heightIndexRef.current;
      const idToIndex = idToIndexRef.current;
      const activePrefix = latestConfigRef.current.modePrefix;

      for (const [key, height] of updates) {
        const prior = measuredMap.get(key);
        if (prior === undefined || Math.abs(prior - height) > 1) {
          measuredMap.set(key, height);
          changed = true;
          if (key.startsWith(activePrefix)) {
            const segId = key.slice(activePrefix.length);
            const index = idToIndex.get(segId);
            if (index !== undefined && heightIndex.update(index, height)) {
              activeLayoutChanged = true;
            }
          }
        }
      }
      if (activeLayoutChanged) {
        setLayoutVersion((v) => v + 1);
      }
      if (changed) {
        onContentResizeRef.current?.();
      }
    });
    rowObserverRef.current = observer;
    for (const node of observedNodesRef.current.keys()) {
      observer.observe(node);
    }
    return () => {
      observer.disconnect();
      rowObserverRef.current = null;
    };
  }, []);

  const registerNode = useCallback(
    (node: HTMLDivElement | null, key: string) => {
      if (node) {
        observedNodesRef.current.set(node, key);
        rowObserverRef.current?.observe(node);
      } else {
        for (const [existing, existingKey] of observedNodesRef.current) {
          if (existingKey === key) {
            rowObserverRef.current?.unobserve(existing);
            observedNodesRef.current.delete(existing);
            break;
          }
        }
      }
    },
    [],
  );

  const layoutSnapshot = useMemo(() => {
    const index = heightIndexRef.current;
    const measuredMap = measuredHeightsRef.current;
    const idToIndex = idToIndexRef.current;
    const prev = prevReconcileRef.current;
    latestConfigRef.current = { segments, showTranslation, variant, modePrefix };

    if (
      prev !== null &&
      prev.segments === segments &&
      prev.showTranslation === showTranslation &&
      prev.variant === variant
    ) {
      return { index, totalHeight: index.totalHeight(), version: layoutVersion };
    }

    let needsFullReset =
      prev === null ||
      prev.showTranslation !== showTranslation ||
      prev.variant !== variant ||
      segments.length < prev.segments.length;

    if (!needsFullReset && prev !== null) {
      const prevSegments = prev.segments;
      const prevLen = prevSegments.length;
      for (let i = 0; i < prevLen; i++) {
        const nextSeg = segments[i];
        const prevSeg = prevSegments[i];
        if (nextSeg === prevSeg) continue;
        if (nextSeg.id !== prevSeg.id) {
          needsFullReset = true;
          break;
        }
        if (!measuredMap.has(modePrefix + nextSeg.id)) {
          index.update(
            i,
            estimateSegmentHeight(nextSeg, showTranslation, variant),
          );
        }
      }
      if (!needsFullReset) {
        for (let i = prevLen; i < segments.length; i++) {
          const seg = segments[i];
          const measured = measuredMap.get(modePrefix + seg.id);
          index.append(
            measured ?? estimateSegmentHeight(seg, showTranslation, variant),
          );
          idToIndex.set(seg.id, i);
        }
      }
    }

    if (needsFullReset) {
      idToIndex.clear();
      index.reset(segments.length, (i) => {
        const seg = segments[i];
        idToIndex.set(seg.id, i);
        const measured = measuredMap.get(modePrefix + seg.id);
        return measured ?? estimateSegmentHeight(seg, showTranslation, variant);
      });
    }

    prevReconcileRef.current = { segments, showTranslation, variant };
    return { index, totalHeight: index.totalHeight(), version: layoutVersion };
  }, [segments, showTranslation, variant, modePrefix, layoutVersion]);

  const consumedScrollSeqRef = useRef<number | null>(null);

  useEffect(() => {
    if (!scrollTarget) {
      consumedScrollSeqRef.current = null;
      return;
    }
    if (consumedScrollSeqRef.current === scrollTarget.seq) return;
    const el = scrollContainerRef?.current;
    if (!el) return;
    const targetIndex = idToIndexRef.current.get(scrollTarget.segmentId) ?? -1;
    if (targetIndex < 0) return;

    const prefersReducedMotion =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const behavior: ScrollBehavior = prefersReducedMotion ? "auto" : "smooth";

    const escapedId =
      typeof CSS !== "undefined" && typeof CSS.escape === "function"
        ? CSS.escape(scrollTarget.segmentId)
        : scrollTarget.segmentId.replace(/["\\]/g, "\\$&");
    const existingNode =
      typeof el.querySelector === "function"
        ? el.querySelector<HTMLElement>(`[data-segment-id="${escapedId}"]`)
        : null;
    let desiredTop: number;
    if (existingNode) {
      const containerRect = el.getBoundingClientRect();
      const rowRect = existingNode.getBoundingClientRect();
      const relativeTop = rowRect.top - containerRect.top + el.scrollTop;
      desiredTop = Math.max(
        0,
        relativeTop - Math.max(0, (el.clientHeight - rowRect.height) / 2),
      );
    } else {
      const currentIndex = heightIndexRef.current;
      const top = currentIndex.getOffset(targetIndex);
      const rowHeight = currentIndex.getHeight(targetIndex) || 80;
      desiredTop = Math.max(
        0,
        top - Math.max(0, (el.clientHeight - rowHeight) / 2),
      );
    }
    if (typeof el.scrollTo === "function") {
      el.scrollTo({ top: desiredTop, behavior });
    } else {
      el.scrollTop = desiredTop;
    }
    consumedScrollSeqRef.current = scrollTarget.seq;
  }, [scrollTarget, segments, scrollContainerRef]);

  const totalHeight = layoutSnapshot.totalHeight;
  useEffect(() => {
    const el = scrollContainerRef?.current;
    if (!el) return;
    const maxScroll = Math.max(0, totalHeight - el.clientHeight);
    if (el.scrollTop > maxScroll + 1) {
      el.scrollTop = maxScroll;
      setViewport((prev) =>
        prev.scrollTop === maxScroll
          ? prev
          : { scrollTop: maxScroll, height: el.clientHeight },
      );
    }
  }, [totalHeight, segments.length, scrollContainerRef]);

  const effectiveScrollTop = Math.min(
    viewport.scrollTop,
    Math.max(0, totalHeight - viewport.height),
  );
  const range = useMemo(
    () =>
      computeVirtualRange({
        count: segments.length,
        offsets: layoutSnapshot.index,
        scrollTop: effectiveScrollTop,
        viewportHeight: viewport.height,
        overscan,
        fallbackCount,
      }),
    [
      segments.length,
      layoutSnapshot,
      effectiveScrollTop,
      viewport.height,
      overscan,
      fallbackCount,
    ],
  );

  const orphanedActiveEdit = useMemo(() => {
    const active = segmentEditor?.activeEdit ?? null;
    if (!active) return null;
    return segments.some((seg) => seg.id === active.segmentId) ? null : active;
  }, [segmentEditor?.activeEdit, segments]);

  const items = [];
  for (let i = range.startIndex; i <= range.endIndex; i++) {
    const segment = segments[i];
    const isRowEditing = segmentEditor?.activeEdit?.segmentId === segment.id;
    const isRowRetranslating =
      segmentEditor?.retranslatePrompt?.segmentId === segment.id;
    items.push(
      <MeasuredTranscriptRow
        key={segment.id}
        segment={segment}
        measureKey={modePrefix + segment.id}
        showTranslation={showTranslation}
        variant={variant}
        onRetryTranslation={onRetryTranslation}
        highlighted={highlightedSegmentId === segment.id}
        isAudioActive={activeAudioSegmentId === segment.id}
        isAudioPlaying={isAudioPlaying}
        hasAudio={hasAudio}
        onTimestampClick={onTimestampClick}
        searchQuery={searchQuery}
        registerNode={registerNode}
        editable={segmentEditor ? segmentEditor.isSegmentEditable(segment) : false}
        activeEdit={isRowEditing ? segmentEditor.activeEdit : null}
        retranslatePrompt={
          isRowRetranslating ? segmentEditor.retranslatePrompt : null
        }
        onStartEdit={segmentEditor?.startEdit}
        onDraftChange={segmentEditor?.updateDraft}
        onCommitEdit={segmentEditor?.commitEdit}
        onCancelEdit={segmentEditor?.cancelEdit}
        onRetryEdit={segmentEditor?.retryCommit}
        onRetranslate={segmentEditor?.triggerRetranslate}
        onDismissRetranslate={segmentEditor?.dismissRetranslate}
        speakerLabels={speakerLabels}
        availableSpeakers={availableSpeakers}
        speakerEditable={speakerEditable}
        onAssignSpeaker={onAssignSpeaker}
        onRenameSpeaker={onRenameSpeaker}
        bookmarkable={bookmarkable}
        onToggleBookmark={onToggleBookmark}
      />,
    );
  }

  return (
    <div className="virtual-transcript-list">
      {orphanedActiveEdit && (
        <div
          className="segment-edit-orphan-banner"
          data-segment-edit-control="true"
          data-orphaned-segment-id={orphanedActiveEdit.segmentId}
        >
          <div className="segment-edit-error" role="alert">
            <span>
              {orphanedActiveEdit.error?.message ??
                "该片段已不存在或已合并，请复制草稿后刷新页面。"}
            </span>
            <div className="segment-edit-error-actions">
              <button
                type="button"
                className="segment-edit-action-btn is-primary"
                data-segment-edit-control="true"
                onClick={() => {
                  if (
                    typeof navigator !== "undefined" &&
                    navigator.clipboard &&
                    typeof navigator.clipboard.writeText === "function"
                  ) {
                    void navigator.clipboard
                      .writeText(orphanedActiveEdit.draft)
                      .catch(() => {});
                  }
                }}
              >
                复制草稿
              </button>
              {segmentEditor?.cancelEdit && (
                <button
                  type="button"
                  className="segment-edit-action-btn"
                  data-segment-edit-control="true"
                  onClick={segmentEditor.cancelEdit}
                >
                  放弃更改
                </button>
              )}
            </div>
          </div>
          <textarea
            className="segment-edit-orphan-draft"
            data-segment-edit-control="true"
            readOnly
            rows={2}
            aria-label="已保留的编辑草稿"
            value={orphanedActiveEdit.draft}
            onFocus={(e) => e.currentTarget.select()}
          />
        </div>
      )}
      {range.topSpacer > 0 && (
        <div
          className="virtual-transcript-spacer"
          aria-hidden="true"
          style={{ height: range.topSpacer }}
        />
      )}
      {items}
      {range.bottomSpacer > 0 && (
        <div
          className="virtual-transcript-spacer"
          aria-hidden="true"
          style={{ height: range.bottomSpacer }}
        />
      )}
    </div>
  );
});
