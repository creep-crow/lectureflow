import { RefreshCw } from "lucide-react";
import { formatTime, type Segment } from "@/lib/classroom-types";

export type BilingualTranscriptRowProps = {
  segment: Segment;
  showTranslation: boolean;
  variant?: "live" | "archive";
  onRetryTranslation?: (segment: Segment) => void;
};

export function BilingualTranscriptRow({
  segment,
  showTranslation,
  variant = "live",
  onRetryTranslation,
}: BilingualTranscriptRowProps) {
  if (variant === "archive") {
    return (
      <article className="record-transcript">
        <span>{formatTime(segment.offset_ms)}</span>
        <div>
          <p lang="en">{segment.english}</p>
          {showTranslation && (
            <p className="record-chinese">
              {segment.chinese || "这段尚未保存翻译。"}
            </p>
          )}
        </div>
      </article>
    );
  }

  return (
    <article className="transcript-row">
      <span className="timestamp">{formatTime(segment.offset_ms)}</span>
      <div>
        <p className="english" lang="en">
          {segment.english}
        </p>
        {showTranslation &&
          (segment.chinese ? (
            <>
              <p className="chinese">{segment.chinese}</p>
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
            <p className="chinese pending">正在翻译，完成后立即显示…</p>
          ))}
      </div>
    </article>
  );
}
