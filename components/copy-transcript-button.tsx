"use client";

import { useEffect, useRef, useState } from "react";
import { Check, Copy } from "lucide-react";
import { LiveStatusRegion } from "@/components/live-status-region";
import {
  formatTranscriptForCopy,
  type ClassroomExportLanguage,
} from "@/lib/classroom-client";
import type { Segment, SpeakerLabels } from "@/lib/classroom-types";

export type CopyTranscriptButtonProps = {
  segments: readonly Segment[];
  showTranslation: boolean;
  speakerLabels?: SpeakerLabels;
  includeSpeakers?: boolean;
  disabled?: boolean;
  resolveSegments?: () => Promise<readonly Segment[] | null>;
  onError?: (message: string) => void;
};

export function CopyTranscriptButton({
  segments,
  showTranslation,
  speakerLabels,
  includeSpeakers = true,
  disabled = false,
  resolveSegments,
  onError,
}: CopyTranscriptButtonProps) {
  const [copying, setCopying] = useState(false);
  const [copied, setCopied] = useState(false);
  const [announcement, setAnnouncement] = useState("");
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, []);

  const isDisabled = disabled || copying || segments.length === 0;

  async function handleCopy() {
    if (isDisabled) return;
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
        onError?.("当前没有可复制的转写内容。");
        return;
      }
      await navigator.clipboard.writeText(text);
      if (timerRef.current) clearTimeout(timerRef.current);
      setCopied(true);
      setAnnouncement(
        showTranslation ? "已复制双语转写内容" : "已复制英文转写内容",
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
        className={"copy-transcript-btn" + (copied ? " is-copied" : "")}
        disabled={isDisabled}
        aria-label={copied ? "已复制转写" : "复制转写"}
        onClick={() => void handleCopy()}
      >
        {copied ? (
          <Check size={14} aria-hidden="true" />
        ) : (
          <Copy size={14} aria-hidden="true" />
        )}
        <span>{copied ? "已复制" : "复制转写"}</span>
      </button>
      <LiveStatusRegion as="div" className="sr-only">
        {announcement}
      </LiveStatusRegion>
    </>
  );
}
