"use client";
import { Search, ChevronUp, ChevronDown, X } from "lucide-react";

export type TranscriptSearchPanelCount = {
  id: string;
  label: string;
  count: number;
  active: boolean;
  onSelect: () => void;
};

export type TranscriptSearchBarProps = {
  query: string;
  onQueryChange: (nextQuery: string) => void;
  matchCount: number;
  activeMatchIndex: number;
  onStepMatch: (delta: number) => void;
  panelCounts?: TranscriptSearchPanelCount[];
  placeholder?: string;
  ariaLabel?: string;
  className?: string;
};

export function TranscriptSearchBar({
  query,
  onQueryChange,
  matchCount,
  activeMatchIndex,
  onStepMatch,
  panelCounts,
  placeholder = "搜索原文或译文",
  ariaLabel = "搜索课堂原文或译文",
  className,
}: TranscriptSearchBarProps) {
  const trimmed = query.trim();
  const clampedIndex = matchCount
    ? Math.min(Math.max(activeMatchIndex, 0), matchCount - 1)
    : 0;
  const containerClassName = className
    ? `record-transcript-search ${className}`
    : "record-transcript-search";

  return (
    <div className={containerClassName}>
      <Search
        size={16}
        aria-hidden="true"
        className="record-search-icon"
      />
      <input
        type="search"
        value={query}
        onChange={(e) => onQueryChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            onStepMatch(e.shiftKey ? -1 : 1);
          } else if (e.key === "Escape" && query) {
            e.preventDefault();
            onQueryChange("");
          }
        }}
        placeholder={placeholder}
        aria-label={ariaLabel}
      />
      {query && (
        <button
          type="button"
          className="record-search-nav-btn"
          aria-label="清除搜索"
          title="清除搜索"
          onClick={() => onQueryChange("")}
        >
          <X size={15} aria-hidden="true" />
        </button>
      )}
      {trimmed && panelCounts && panelCounts.length > 0 && (
        <div
          className="record-search-pills"
          role="group"
          aria-label="各面板匹配数量"
        >
          {panelCounts.map((item) => (
            <button
              key={item.id}
              type="button"
              className={
                "record-search-pill" +
                (item.active ? " is-active" : "") +
                (item.count === 0 ? " is-empty" : "")
              }
              aria-pressed={item.active}
              disabled={item.count === 0}
              onClick={item.onSelect}
            >
              {item.label} {item.count}
            </button>
          ))}
        </div>
      )}
      {trimmed && (
        <span
          className="record-search-count"
          role="status"
          aria-live="polite"
        >
          {matchCount ? `${clampedIndex + 1}/${matchCount}` : "0/0"}
        </span>
      )}
      <div className="record-search-nav">
        <button
          type="button"
          className="record-search-nav-btn"
          aria-label="上一个匹配"
          title="上一个匹配"
          disabled={!matchCount}
          onClick={() => onStepMatch(-1)}
        >
          <ChevronUp size={16} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="record-search-nav-btn"
          aria-label="下一个匹配"
          title="下一个匹配"
          disabled={!matchCount}
          onClick={() => onStepMatch(1)}
        >
          <ChevronDown size={16} aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}
