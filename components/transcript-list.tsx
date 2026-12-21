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
import type { Segment } from "@/lib/classroom-types";
import {
  DEFAULT_FALLBACK_COUNT,
  DEFAULT_OVERSCAN,
  buildHeightOffsets,
  computeVirtualRange,
  estimateSegmentHeight,
} from "@/lib/virtual-list";

export const TranscriptRow = memo(function TranscriptRow({
  segment,
  showTranslation,
  variant = "live",
  onRetryTranslation,
}: {
  segment: Segment;
  showTranslation: boolean;
  variant?: "live" | "archive";
  onRetryTranslation?: (segment: Segment) => void;
}) {
  return (
    <BilingualTranscriptRow
      segment={segment}
      showTranslation={showTranslation}
      variant={variant}
      onRetryTranslation={onRetryTranslation}
    />
  );
});

const MeasuredTranscriptRow = memo(function MeasuredTranscriptRow({
  segment,
  measureKey,
  showTranslation,
  variant,
  onRetryTranslation,
  registerNode,
}: {
  segment: Segment;
  measureKey: string;
  showTranslation: boolean;
  variant: "live" | "archive";
  onRetryTranslation?: (segment: Segment) => void;
  registerNode: (node: HTMLDivElement | null, key: string) => void;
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
      />
    </div>
  );
});

export const TranscriptList = memo(function TranscriptList({
  segments,
  showTranslation,
  onRetryTranslation,
  variant = "live",
  scrollContainerRef,
  onContentResize,
  overscan = DEFAULT_OVERSCAN,
  fallbackCount = DEFAULT_FALLBACK_COUNT,
}: {
  segments: Segment[];
  showTranslation: boolean;
  onRetryTranslation?: (segment: Segment) => void;
  variant?: "live" | "archive";
  scrollContainerRef?: RefObject<HTMLDivElement | null>;
  onContentResize?: () => void;
  overscan?: number;
  fallbackCount?: number;
}) {
  const [viewport, setViewport] = useState({ scrollTop: 0, height: 0 });
  const [measuredHeights, setMeasuredHeights] = useState<
    ReadonlyMap<string, number>
  >(() => new Map());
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
          setMeasuredHeights((prev) => (prev.size ? new Map() : prev));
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
      setMeasuredHeights((prev) => {
        let next: Map<string, number> | null = null;
        for (const [key, height] of updates) {
          const prior = prev.get(key);
          if (prior === undefined || Math.abs(prior - height) > 1) {
            if (!next) next = new Map(prev);
            next.set(key, height);
            changed = true;
          }
        }
        return next ?? prev;
      });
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

  const modePrefix = showTranslation ? "b:" : "e:";
  const offsets = useMemo(
    () =>
      buildHeightOffsets(segments.length, (i) => {
        const seg = segments[i];
        const measured = measuredHeights.get(modePrefix + seg.id);
        return measured ?? estimateSegmentHeight(seg, showTranslation, variant);
      }),
    [segments, measuredHeights, modePrefix, showTranslation, variant],
  );

  const range = useMemo(
    () =>
      computeVirtualRange({
        count: segments.length,
        offsets,
        scrollTop: viewport.scrollTop,
        viewportHeight: viewport.height,
        overscan,
        fallbackCount,
      }),
    [
      segments.length,
      offsets,
      viewport.scrollTop,
      viewport.height,
      overscan,
      fallbackCount,
    ],
  );

  const items = [];
  for (let i = range.startIndex; i <= range.endIndex; i++) {
    const segment = segments[i];
    items.push(
      <MeasuredTranscriptRow
        key={segment.id}
        segment={segment}
        measureKey={modePrefix + segment.id}
        showTranslation={showTranslation}
        variant={variant}
        onRetryTranslation={onRetryTranslation}
        registerNode={registerNode}
      />,
    );
  }

  return (
    <div className="virtual-transcript-list">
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
