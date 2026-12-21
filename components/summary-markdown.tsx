"use client";

import { Fragment, useMemo, type ReactNode } from "react";
import {
  parseSummaryMarkdown,
  type InlineNode,
  type MarkdownBlock,
} from "@/lib/summary-markdown";

export type SummaryMarkdownProps = {
  content: string;
  className?: string;
  onTimestampClick?: (offsetMs: number) => void;
  activeTimestampMs?: number | null;
};

function renderInlineNodes(
  nodes: InlineNode[],
  keyPrefix: string,
  onTimestampClick?: (offsetMs: number) => void,
  activeTimestampMs?: number | null,
): ReactNode[] {
  return nodes.map((node, index) => {
    const key = `${keyPrefix}-${index}`;
    switch (node.type) {
      case "text":
        return <Fragment key={key}>{node.value}</Fragment>;
      case "break":
        return <br key={key} />;
      case "code":
        return (
          <code key={key} className="summary-inline-code">
            {node.value}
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
        if (onTimestampClick) {
          return (
            <button
              key={key}
              type="button"
              className={chipClass}
              onClick={() => onTimestampClick(node.offsetMs)}
              aria-label={`跳转到 ${node.label}`}
              title={`跳转到课堂原文 ${node.label}`}
            >
              {node.label}
            </button>
          );
        }
        return (
          <span key={key} className={chipClass}>
            {node.label}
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
              {block.code}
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
}: SummaryMarkdownProps) {
  const blocks = useMemo(() => parseSummaryMarkdown(content), [content]);
  const rootClass = className
    ? `summary-markdown ${className}`
    : "summary-markdown";

  return (
    <div className={rootClass}>
      {renderBlocks(blocks, "md", onTimestampClick, activeTimestampMs)}
    </div>
  );
}
