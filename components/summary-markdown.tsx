"use client";

import { Fragment, useEffect, useMemo, useRef, type ReactNode } from "react";
import {
  parseSummaryMarkdown,
  type InlineNode,
  type MarkdownBlock,
} from "@/lib/summary-markdown";
import { splitTextByQuery } from "@/lib/transcript-search";

export type SummaryMarkdownProps = {
  content: string;
  className?: string;
  onTimestampClick?: (offsetMs: number) => void;
  activeTimestampMs?: number | null;
  searchQuery?: string;
  activeMatchIndex?: number | null;
  scrollSeq?: number;
};

type HighlightContext = {
  query: string;
  activeMatchIndex: number | null;
  counter: { current: number };
};

function renderHighlightedText(
  text: string,
  keyPrefix: string,
  highlight?: HighlightContext,
): ReactNode {
  if (!highlight || !highlight.query) return text;
  const parts = splitTextByQuery(text, highlight.query);
  if (parts.length === 1 && !parts[0].match) return text;
  return parts.map((part, idx) => {
    if (!part.match) {
      return <Fragment key={`${keyPrefix}-t${idx}`}>{part.text}</Fragment>;
    }
    const matchIndex = highlight.counter.current;
    highlight.counter.current += 1;
    const isActive = highlight.activeMatchIndex === matchIndex;
    return (
      <mark
        key={`${keyPrefix}-m${idx}`}
        data-summary-match-index={matchIndex}
        className={
          isActive ? "summary-search-mark is-active" : "summary-search-mark"
        }
      >
        {part.text}
      </mark>
    );
  });
}

function renderInlineNodes(
  nodes: InlineNode[],
  keyPrefix: string,
  onTimestampClick?: (offsetMs: number) => void,
  activeTimestampMs?: number | null,
  highlight?: HighlightContext,
): ReactNode[] {
  return nodes.map((node, index) => {
    const key = `${keyPrefix}-${index}`;
    switch (node.type) {
      case "text":
        return (
          <Fragment key={key}>
            {renderHighlightedText(node.value, key, highlight)}
          </Fragment>
        );
      case "break":
        return <br key={key} />;
      case "code":
        return (
          <code key={key} className="summary-inline-code">
            {renderHighlightedText(node.value, key, highlight)}
          </code>
        );
      case "strong":
        return (
          <strong key={key}>
            {renderInlineNodes(
              node.children,
              key,
              onTimestampClick,
              activeTimestampMs,
              highlight,
            )}
          </strong>
        );
      case "em":
        return (
          <em key={key}>
            {renderInlineNodes(
              node.children,
              key,
              onTimestampClick,
              activeTimestampMs,
              highlight,
            )}
          </em>
        );
      case "timestamp": {
        const isActive =
          activeTimestampMs !== undefined &&
          activeTimestampMs !== null &&
          activeTimestampMs === node.offsetMs;
        const chipClass = isActive
          ? "summary-timestamp-chip is-active"
          : "summary-timestamp-chip";
        const labelNode = renderHighlightedText(node.label, key, highlight);
        if (onTimestampClick) {
          return (
            <button
              key={key}
              type="button"
              className={chipClass}
              onMouseDown={(e) => {
                if (e.button === 0) e.preventDefault();
              }}
              onClick={() => onTimestampClick(node.offsetMs)}
              aria-label={`跳转到 ${node.label}`}
              title={`跳转到课堂原文 ${node.label}`}
              data-segment-edit-control="true"
            >
              {labelNode}
            </button>
          );
        }
        return (
          <span key={key} className={chipClass}>
            {labelNode}
          </span>
        );
      }
    }
  });
}

function renderBlocks(
  blocks: MarkdownBlock[],
  keyPrefix: string,
  onTimestampClick?: (offsetMs: number) => void,
  activeTimestampMs?: number | null,
  highlight?: HighlightContext,
): ReactNode[] {
  return blocks.map((block, index) => {
    const key = `${keyPrefix}-b${index}`;
    switch (block.type) {
      case "heading": {
        const children = renderInlineNodes(
          block.children,
          key,
          onTimestampClick,
          activeTimestampMs,
          highlight,
        );
        if (block.level === 1) {
          return (
            <h4 key={key} className="summary-heading summary-h1">
              {children}
            </h4>
          );
        }
        if (block.level === 2) {
          return (
            <h4 key={key} className="summary-heading summary-h2">
              {children}
            </h4>
          );
        }
        if (block.level === 3) {
          return (
            <h5 key={key} className="summary-heading summary-h3">
              {children}
            </h5>
          );
        }
        return (
          <h6 key={key} className="summary-heading summary-h4">
            {children}
          </h6>
        );
      }
      case "paragraph":
        return (
          <p key={key}>
            {renderInlineNodes(
              block.children,
              key,
              onTimestampClick,
              activeTimestampMs,
              highlight,
            )}
          </p>
        );
      case "unordered-list":
        return (
          <ul key={key}>
            {block.items.map((item, itemIndex) => (
              <li key={`${key}-li${itemIndex}`}>
                {renderInlineNodes(
                  item,
                  `${key}-li${itemIndex}`,
                  onTimestampClick,
                  activeTimestampMs,
                  highlight,
                )}
              </li>
            ))}
          </ul>
        );
      case "ordered-list":
        return (
          <ol key={key} start={block.start !== 1 ? block.start : undefined}>
            {block.items.map((item, itemIndex) => (
              <li key={`${key}-li${itemIndex}`}>
                {renderInlineNodes(
                  item,
                  `${key}-li${itemIndex}`,
                  onTimestampClick,
                  activeTimestampMs,
                  highlight,
                )}
              </li>
            ))}
          </ol>
        );
      case "blockquote":
        return (
          <blockquote key={key}>
            {renderBlocks(
              block.blocks,
              key,
              onTimestampClick,
              activeTimestampMs,
              highlight,
            )}
          </blockquote>
        );
      case "code-block":
        return (
          <pre key={key} className="summary-code-block">
            <code
              data-language={block.language || undefined}
              className={
                block.language ? `language-${block.language}` : undefined
              }
            >
              {renderHighlightedText(block.code, key, highlight)}
            </code>
          </pre>
        );
      case "hr":
        return <hr key={key} />;
    }
  });
}

export function SummaryMarkdown({
  content,
  className,
  onTimestampClick,
  activeTimestampMs,
  searchQuery,
  activeMatchIndex = null,
  scrollSeq = 0,
}: SummaryMarkdownProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const blocks = useMemo(() => parseSummaryMarkdown(content), [content]);
  const trimmedQuery = searchQuery?.trim() ?? "";
  const rootClass = className
    ? `summary-markdown ${className}`
    : "summary-markdown";

  useEffect(() => {
    if (!scrollSeq || activeMatchIndex === null || !trimmedQuery) return;
    const root = rootRef.current;
    if (!root) return;
    const target = root.querySelector<HTMLElement>(
      `mark[data-summary-match-index="${activeMatchIndex}"]`,
    );
    if (target && typeof target.scrollIntoView === "function") {
      target.scrollIntoView({ block: "center", behavior: "smooth" });
    }
  }, [activeMatchIndex, scrollSeq, trimmedQuery]);

  const highlight: HighlightContext | undefined = trimmedQuery
    ? {
        query: trimmedQuery,
        activeMatchIndex,
        counter: { current: 0 },
      }
    : undefined;

  return (
    <div className={rootClass} ref={rootRef}>
      {renderBlocks(
        blocks,
        "md",
        onTimestampClick,
        activeTimestampMs,
        highlight,
      )}
    </div>
  );
}
