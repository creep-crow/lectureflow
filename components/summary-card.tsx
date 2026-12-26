"use client";

import { Fragment, memo, useCallback, useMemo } from "react";
import { Sparkles } from "lucide-react";
import { SummaryMarkdown } from "@/components/summary-markdown";
import type { Analysis } from "@/lib/classroom-types";
import { splitTextByQuery } from "@/lib/transcript-search";

export type SummaryCardProps = {
  analysis: Analysis;
  variant: "live" | "record";
  onTimestampClick?: (offsetMs: number) => void;
  activeTimestampMs?: number | null;
  searchQuery?: string;
  titleSearchQuery?: string;
  contentSearchQuery?: string;
  activeTitleMatchIndex?: number | null;
  activeContentMatchIndex?: number | null;
  scrollSeq?: number;
  onTitleRef?: (analysisId: string, node: HTMLHeadingElement | null) => void;
};

export const SummaryCard = memo(function SummaryCard({
  analysis,
  variant,
  onTimestampClick,
  activeTimestampMs = null,
  searchQuery = "",
  titleSearchQuery,
  contentSearchQuery,
  activeTitleMatchIndex = null,
  activeContentMatchIndex = null,
  scrollSeq = 0,
  onTitleRef,
}: SummaryCardProps) {
  const effectiveTitleQuery = (titleSearchQuery ?? searchQuery).trim();
  const effectiveContentQuery = (contentSearchQuery ?? searchQuery).trim();

  const formattedCreatedAt = useMemo(() => {
    const date = new Date(analysis.created_at);
    return variant === "live"
      ? date.toLocaleDateString("zh-CN")
      : date.toLocaleString("zh-CN");
  }, [analysis.created_at, variant]);

  const handleTitleRef = useCallback(
    (node: HTMLHeadingElement | null) => {
      onTitleRef?.(analysis.id, node);
    },
    [onTitleRef, analysis.id],
  );

  const renderedTitle = useMemo(() => {
    if (!effectiveTitleQuery) return analysis.title;
    const parts = splitTextByQuery(analysis.title, effectiveTitleQuery);
    let titleMatchCursor = 0;
    return parts.map((part, idx) => {
      if (!part.match) {
        return <Fragment key={idx}>{part.text}</Fragment>;
      }
      const currentTitleMatchIdx = titleMatchCursor;
      titleMatchCursor += 1;
      const isActiveTitleMatch = activeTitleMatchIndex === currentTitleMatchIdx;
      return (
        <mark
          key={idx}
          className={
            isActiveTitleMatch
              ? "summary-search-mark is-active"
              : "summary-search-mark"
          }
        >
          {part.text}
        </mark>
      );
    });
  }, [analysis.title, effectiveTitleQuery, activeTitleMatchIndex]);

  if (variant === "live") {
    return (
      <article className="analysis-card">
        <div className="analysis-meta">
          <Sparkles size={13} aria-hidden="true" />
          AI 助手 · {formattedCreatedAt}
        </div>
        <h3>{analysis.title}</h3>
        <SummaryMarkdown
          content={analysis.content}
          className="summary-text"
          onTimestampClick={onTimestampClick}
          activeTimestampMs={activeTimestampMs}
        />
      </article>
    );
  }

  return (
    <article className="record-analysis">
      <h3 ref={handleTitleRef}>{renderedTitle}</h3>
      <p className="record-meta">AI 助手 · {formattedCreatedAt}</p>
      <SummaryMarkdown
        content={analysis.content}
        onTimestampClick={onTimestampClick}
        activeTimestampMs={activeTimestampMs}
        searchQuery={effectiveContentQuery}
        activeMatchIndex={activeContentMatchIndex}
        scrollSeq={scrollSeq}
      />
    </article>
  );
});
