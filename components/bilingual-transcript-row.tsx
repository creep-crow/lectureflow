import { Fragment } from "react";
import { Pause, Play, RefreshCw } from "lucide-react";
import { formatTime, type Segment } from "@/lib/classroom-types";
import { splitTextByQuery } from "@/lib/transcript-search";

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
}: BilingualTranscriptRowProps) {
  if (variant === "archive") {
    const timeLabel = formatTime(segment.offset_ms);
    const articleClass = [
      "record-transcript",
      highlighted ? "is-highlighted" : "",
      isAudioActive ? "is-audio-active" : "",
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
          <p lang="en">{renderHighlightedText(segment.english, searchQuery)}</p>
          {showTranslation && (
            <p className="record-chinese">
              {segment.chinese
                ? renderHighlightedText(segment.chinese, searchQuery)
                : "这段尚未保存翻译。"}
            </p>
          )}
        </div>
      </article>
    );
  }

  return (
    <article
      className={
        highlighted ? "transcript-row is-highlighted" : "transcript-row"
      }
    >
      <span className="timestamp">{formatTime(segment.offset_ms)}</span>
      <div>
        <p className="english" lang="en">
          {renderHighlightedText(segment.english, searchQuery)}
        </p>
        {showTranslation &&
          (segment.chinese ? (
            <>
              <p className="chinese">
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
            <p className="chinese pending">正在翻译，完成后立即显示…</p>
          ))}
      </div>
    </article>
  );
}
