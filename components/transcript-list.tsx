"use client";
import { memo } from "react";
import { BilingualTranscriptRow } from "@/components/bilingual-transcript-row";
import type { Segment } from "@/lib/classroom-types";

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
    <BilingualTranscriptRow
      segment={segment}
      showTranslation={showTranslation}
      variant="live"
      onRetryTranslation={onRetryTranslation}
    />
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
