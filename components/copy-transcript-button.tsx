"use client";

import { useEffect, useRef, useState } from "react";
import { Check, Copy } from "lucide-react";
import { LiveStatusRegion } from "@/components/live-status-region";
import {
  formatTranscriptForCopy,
  type ClassroomExportLanguage,
} from "@/lib/classroom-client";
import type { Segment, SpeakerLabels } from "@/lib/classroom-types";

export type CopyTranscriptScope = "all" | "bookmarks";

export type CopyTranscriptButtonProps = {
  segments: readonly Segment[];
  showTranslation: boolean;
  scope?: CopyTranscriptScope;
  speakerLabels?: SpeakerLabels;
  includeSpeakers?: boolean;
  disabled?: boolean;
  resolveSegments?: () => Promise<readonly Segment[] | null>;
  onError?: (message: string) => void;
};

export function CopyTranscriptButton({
  segments,
  showTranslation,
  scope = "all",
  speakerLabels,
  includeSpeakers = true,
  disabled = false,
  resolveSegments,
  onError,
}: CopyTranscriptButtonProps) {
  const [copying, setCopying] = useState(false);
  const [copied, setCopied] = useState(false);
  const [announcement, setAnnouncement] = useState("");
  const [prevScope, setPrevScope] = useState<CopyTranscriptScope>(scope);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scopeSeqRef = useRef(0);

  if (prevScope !== scope) {
    setPrevScope(scope);
    setCopied(false);
    setAnnouncement("");
  }

  useEffect(() => {
    scopeSeqRef.current += 1;
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, [scope]);

  useEffect(() => {
    return () => {
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, []);

  const isBookmarksScope = scope === "bookmarks";
  const segmentCount = segments.length;
  const isDisabled = disabled || copying || segmentCount === 0;
  const showCopied = copied && segmentCount > 0;

  const buttonLabel = showCopied
    ? "已复制"
    : isBookmarksScope
      ? segmentCount > 0
        ? `复制收藏转写 (${segmentCount})`
        : "复制收藏转写"
      : "复制转写";

  const ariaLabel = isBookmarksScope
    ? segmentCount === 0
      ? "复制收藏转写，当前没有收藏的片段可复制"
      : showCopied
        ? "已复制收藏转写"
        : `复制收藏转写 (${segmentCount})`
    : showCopied
      ? "已复制转写"
      : "复制转写";

  const title = isBookmarksScope
    ? segmentCount === 0
      ? "当前没有收藏的片段可复制"
      : showCopied
        ? `已复制 ${segmentCount} 条收藏片段`
        : `复制当前筛选的 ${segmentCount} 条收藏片段`
    : segmentCount === 0
      ? "当前没有可复制的转写内容"
      : showCopied
        ? "已复制转写"
        : "复制转写";

  async function handleCopy() {
    if (isDisabled) return;
    const copySeq = scopeSeqRef.current;
    setCopying(true);
    try {
      const resolved = resolveSegments ? await resolveSegments() : segments;
      if (resolved === null) return;
      const language: ClassroomExportLanguage = showTranslation
        ? "bilingual"
        : "en";
      const text = formatTranscriptForCopy(resolved, {
        language,
        includeTimestamps: true,
        includeSpeakers,
        speakerLabels,
      });
      if (!text.trim()) {
        onError?.(
          isBookmarksScope
            ? "当前没有收藏的片段可复制。"
            : "当前没有可复制的转写内容。",
        );
        return;
      }
      await navigator.clipboard.writeText(text);
      if (scopeSeqRef.current !== copySeq) return;
      if (timerRef.current) clearTimeout(timerRef.current);
      setCopied(true);
      setAnnouncement(
        isBookmarksScope
          ? showTranslation
            ? `已复制 ${resolved.length} 条收藏的双语转写内容`
            : `已复制 ${resolved.length} 条收藏的英文转写内容`
          : showTranslation
            ? "已复制双语转写内容"
            : "已复制英文转写内容",
      );
      timerRef.current = setTimeout(() => {
        setCopied(false);
        setAnnouncement("");
        timerRef.current = null;
      }, 2000);
    } catch {
      onError?.("复制未成功，请手动选择并复制转写内容。");
    } finally {
      setCopying(false);
    }
  }

  return (
    <>
      <button
        type="button"
        className={"copy-transcript-btn" + (showCopied ? " is-copied" : "")}
        disabled={isDisabled}
        aria-label={ariaLabel}
        title={title}
        onClick={() => void handleCopy()}
      >
        {showCopied ? (
          <Check size={14} aria-hidden="true" />
        ) : (
          <Copy size={14} aria-hidden="true" />
        )}
        <span>{buttonLabel}</span>
      </button>
      <LiveStatusRegion as="div" className="sr-only">
        {announcement}
      </LiveStatusRegion>
    </>
  );
}
