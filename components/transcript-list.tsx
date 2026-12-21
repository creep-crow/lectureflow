"use client";
import { memo } from "react";
import { RefreshCw } from "lucide-react";
import { formatTime, type Segment } from "@/lib/classroom-types";

export const TranscriptRow = memo(function TranscriptRow({
  segment,
  showTranslation,
  onRetryTranslation,
}: {
  segment: Segment;
  showTranslation: boolean;
  onRetryTranslation: (segment: Segment) => void;
}) {
  return (
    <article className="transcript-row">
      <span className="timestamp">{formatTime(segment.offset_ms)}</span>
      <div>
        <p className="english">{segment.english}</p>
        {showTranslation &&
          (segment.chinese ? (
            <>
              <p className="chinese">{segment.chinese}</p>
              {segment.refinementError && (
                <button
                  className="translation-retry"
                  onClick={() => onRetryTranslation(segment)}
                >
                  <RefreshCw size={11} aria-hidden="true" />
                  初译已保留 · 重试整理译文
                </button>
              )}
            </>
          ) : segment.translationError ? (
            <button
              className="translation-retry"
              onClick={() => onRetryTranslation(segment)}
            >
              <RefreshCw size={11} aria-hidden="true" />
              翻译失败 · 重试此段
            </button>
          ) : (
            <p className="chinese pending">正在翻译，完成后立即显示…</p>
          ))}
      </div>
    </article>
  );
});

export const TranscriptList = memo(function TranscriptList({
  segments,
  showTranslation,
  onRetryTranslation,
}: {
  segments: Segment[];
  showTranslation: boolean;
  onRetryTranslation: (segment: Segment) => void;
}) {
  return (
    <>
      {segments.map((segment) => (
        <TranscriptRow
          key={segment.id}
          segment={segment}
          showTranslation={showTranslation}
          onRetryTranslation={onRetryTranslation}
        />
      ))}
    </>
  );
});
