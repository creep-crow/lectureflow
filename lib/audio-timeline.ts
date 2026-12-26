import type { Segment } from "./classroom-types";

export const PLAYBACK_SPEEDS = [0.75, 1, 1.25, 1.5, 2] as const;
export type PlaybackSpeed = (typeof PLAYBACK_SPEEDS)[number];

export type AudioTimelineSegment = {
  /** Timeline offset in classroom transcript ms (matches segment.offset_ms). */
  timelineStartMs: number;
  /** Timeline end in classroom transcript ms. */
  timelineEndMs: number;
  /** Start position in the concatenated virtual playback timeline in ms. */
  audioStartMs: number;
  /** Recorded audio duration of this segment in ms. */
  durationMs: number;
  /** Recording session index (each MediaRecorder or imported file is one session). */
  sessionIndex: number;
  /** MIME type of this session's audio stream. */
  mimeType: string;
  /** Optional original file name for imported/attached media sessions. */
  fileName?: string;
  /** Inclusive start chunk index in the IndexedDB chunks store. */
  startChunkIndex: number;
  /** Inclusive end chunk index in the IndexedDB chunks store. */
  endChunkIndex: number;
};

export type PlaybackPosition = {
  sessionIndex: number;
  sessionOffsetMs: number;
  virtualAudioMs: number;
};

export type AudioTimelineSessionEntry = {
  segments: readonly AudioTimelineSegment[];
  baseAudioMs: number;
};

export type AudioTimelineIndex = {
  segments: readonly AudioTimelineSegment[];
  bySession: ReadonlyMap<number, AudioTimelineSessionEntry>;
  sessionBaseAudioMs: ReadonlyMap<number, number>;
};

const timelineIndexCache = new WeakMap<
  readonly AudioTimelineSegment[],
  { length: number; index: AudioTimelineIndex }
>();

/**
 * Pre-indexes audio timeline segments by `sessionIndex` with precomputed
 * per-session base audio offsets so `playbackPositionToTimelineMs` runs
 * without per-tick `.filter()` or `.reduce()` allocations.
 */
export function buildAudioTimelineIndex(
  segments: readonly AudioTimelineSegment[],
): AudioTimelineIndex {
  const grouped = new Map<number, AudioTimelineSegment[]>();
  const sessionBaseAudioMs = new Map<number, number>();
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    let list = grouped.get(seg.sessionIndex);
    if (!list) {
      list = [];
      grouped.set(seg.sessionIndex, list);
      sessionBaseAudioMs.set(seg.sessionIndex, seg.audioStartMs);
    } else {
      const prevBase = sessionBaseAudioMs.get(seg.sessionIndex)!;
      if (seg.audioStartMs < prevBase) {
        sessionBaseAudioMs.set(seg.sessionIndex, seg.audioStartMs);
      }
    }
    list.push(seg);
  }
  const bySession = new Map<number, AudioTimelineSessionEntry>();
  for (const [sessionIndex, sessionSegs] of grouped) {
    bySession.set(sessionIndex, {
      segments: sessionSegs,
      baseAudioMs: sessionBaseAudioMs.get(sessionIndex) ?? sessionSegs[0].audioStartMs,
    });
  }
  return { segments, bySession, sessionBaseAudioMs };
}

export function getAudioTimelineIndex(
  segmentsOrIndex: readonly AudioTimelineSegment[] | AudioTimelineIndex,
): AudioTimelineIndex {
  if (!Array.isArray(segmentsOrIndex)) {
    return segmentsOrIndex as AudioTimelineIndex;
  }
  const cached = timelineIndexCache.get(segmentsOrIndex);
  if (cached && cached.length === segmentsOrIndex.length) {
    return cached.index;
  }
  const index = buildAudioTimelineIndex(segmentsOrIndex);
  timelineIndexCache.set(segmentsOrIndex, {
    length: segmentsOrIndex.length,
    index,
  });
  return index;
}

export function nextPlaybackSpeed(current: number): PlaybackSpeed {
  const idx = PLAYBACK_SPEEDS.findIndex((s) => Math.abs(s - current) < 0.01);
  if (idx < 0) return 1;
  return PLAYBACK_SPEEDS[(idx + 1) % PLAYBACK_SPEEDS.length];
}

export function formatPlaybackSpeed(speed: number): string {
  return `${speed}x`;
}

export function totalAudioDurationMs(
  segments: readonly AudioTimelineSegment[],
  fallbackDurationMs = 0,
): number {
  let maxEnd = 0;
  for (const seg of segments) {
    const end = Math.max(0, seg.audioStartMs) + Math.max(0, seg.durationMs);
    if (end > maxEnd) maxEnd = end;
  }
  return Math.max(maxEnd, Math.max(0, fallbackDurationMs));
}

/**
 * Returns the latest classroom-timeline end offset covered by retained audio
 * segments (in ms). Used as a lower bound when appending a subsequent session
 * so new transcript rows and audio do not overlap an earlier session's tail.
 */
export function retainedAudioTimelineEndMs(
  segments: readonly AudioTimelineSegment[],
): number {
  let maxEnd = 0;
  for (const seg of segments) {
    const end = Math.max(
      seg.timelineEndMs,
      seg.timelineStartMs + Math.max(0, seg.durationMs),
    );
    if (Number.isFinite(end) && end > maxEnd) {
      maxEnd = end;
    }
  }
  return maxEnd;
}

/**
 * Maps a classroom transcript timestamp (`segment.offset_ms`) to a playable
 * session index, local offset within that session, and virtual scrubber offset.
 */
export function timelineMsToPlaybackPosition(
  timelineMs: number,
  segments: readonly AudioTimelineSegment[],
): PlaybackPosition {
  const clampedTimeline = Math.max(0, Number.isFinite(timelineMs) ? timelineMs : 0);
  if (!segments.length) {
    return {
      sessionIndex: 0,
      sessionOffsetMs: clampedTimeline,
      virtualAudioMs: clampedTimeline,
    };
  }

  // Group contiguous segments belonging to the same session so we can compute
  // the local offset within a session's Blob accurately.
  const sessionStartAudioMs = new Map<number, number>();
  for (const seg of segments) {
    const existing = sessionStartAudioMs.get(seg.sessionIndex);
    if (existing === undefined || seg.audioStartMs < existing) {
      sessionStartAudioMs.set(seg.sessionIndex, seg.audioStartMs);
    }
  }

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const segSessionBase = sessionStartAudioMs.get(seg.sessionIndex) ?? seg.audioStartMs;
    const segLocalStart = Math.max(0, seg.audioStartMs - segSessionBase);

    // Before this segment (e.g. inside a pause gap before it): snap to start of this segment.
    if (clampedTimeline <= seg.timelineStartMs) {
      return {
        sessionIndex: seg.sessionIndex,
        sessionOffsetMs: segLocalStart,
        virtualAudioMs: Math.max(0, seg.audioStartMs),
      };
    }

    const effectiveEnd = Math.max(
      seg.timelineEndMs,
      seg.timelineStartMs + Math.max(0, seg.durationMs),
    );
    const nextSeg = segments[i + 1];
    const touchesNext =
      nextSeg !== undefined && nextSeg.timelineStartMs <= effectiveEnd;
    const inSegment =
      i === segments.length - 1 ||
      (touchesNext
        ? clampedTimeline < effectiveEnd
        : clampedTimeline <= effectiveEnd);
    if (inSegment) {
      const delta = Math.max(0, clampedTimeline - seg.timelineStartMs);
      const clampedDelta =
        seg.durationMs > 0 ? Math.min(delta, seg.durationMs) : delta;
      return {
        sessionIndex: seg.sessionIndex,
        sessionOffsetMs: segLocalStart + clampedDelta,
        virtualAudioMs: Math.max(0, seg.audioStartMs + clampedDelta),
      };
    }
  }

  const last = segments[segments.length - 1];
  const lastSessionBase = sessionStartAudioMs.get(last.sessionIndex) ?? last.audioStartMs;
  const localOffset = Math.max(0, last.audioStartMs - lastSessionBase) + Math.max(0, last.durationMs);
  return {
    sessionIndex: last.sessionIndex,
    sessionOffsetMs: localOffset,
    virtualAudioMs: Math.max(0, last.audioStartMs + Math.max(0, last.durationMs)),
  };
}

/**
 * Maps the currently playing `<audio>` element's session index and local time
 * (in ms) back to the classroom transcript timeline (matching `segment.offset_ms`).
 */
export function playbackPositionToTimelineMs(
  sessionIndex: number,
  sessionOffsetMs: number,
  segmentsOrIndex: readonly AudioTimelineSegment[] | AudioTimelineIndex,
): number {
  const clampedOffset = Math.max(0, Number.isFinite(sessionOffsetMs) ? sessionOffsetMs : 0);
  const index = getAudioTimelineIndex(segmentsOrIndex);
  if (!index.segments.length) return clampedOffset;

  const entry = index.bySession.get(sessionIndex);
  if (!entry || !entry.segments.length) {
    return clampedOffset;
  }

  const sessionSegs = entry.segments;
  const virtualAudioMs = entry.baseAudioMs + clampedOffset;

  for (let i = 0; i < sessionSegs.length; i++) {
    const seg = sessionSegs[i];
    const segEndAudioMs = seg.audioStartMs + Math.max(0, seg.durationMs);
    if (virtualAudioMs <= seg.audioStartMs) {
      return Math.max(0, seg.timelineStartMs);
    }
    const nextSeg = sessionSegs[i + 1];
    const touchesNext =
      nextSeg !== undefined && nextSeg.audioStartMs <= segEndAudioMs;
    const inSegment =
      i === sessionSegs.length - 1 ||
      (touchesNext
        ? virtualAudioMs < segEndAudioMs
        : virtualAudioMs <= segEndAudioMs);
    if (inSegment) {
      const delta = Math.max(0, virtualAudioMs - seg.audioStartMs);
      return Math.max(0, Math.round(seg.timelineStartMs + delta));
    }
  }

  const last = sessionSegs[sessionSegs.length - 1];
  return Math.max(0, last.timelineEndMs);
}

/**
 * Maps a virtual scrubber position (0..totalDurationMs) to a specific session
 * index and local offset within that session's Blob.
 */
export function virtualAudioMsToSessionPosition(
  virtualAudioMs: number,
  segments: readonly AudioTimelineSegment[],
): PlaybackPosition {
  const clamped = Math.max(0, Number.isFinite(virtualAudioMs) ? virtualAudioMs : 0);
  if (!segments.length) {
    return {
      sessionIndex: 0,
      sessionOffsetMs: clamped,
      virtualAudioMs: clamped,
    };
  }

  const sessionStartAudioMs = new Map<number, number>();
  for (const seg of segments) {
    const existing = sessionStartAudioMs.get(seg.sessionIndex);
    if (existing === undefined || seg.audioStartMs < existing) {
      sessionStartAudioMs.set(seg.sessionIndex, seg.audioStartMs);
    }
  }

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const segEnd = seg.audioStartMs + Math.max(0, seg.durationMs);
    const nextSeg = segments[i + 1];
    const touchesNext =
      nextSeg !== undefined && nextSeg.audioStartMs <= segEnd;
    const inSegment =
      i === segments.length - 1 ||
      (touchesNext ? clamped < segEnd : clamped <= segEnd);
    if (inSegment) {
      const base = sessionStartAudioMs.get(seg.sessionIndex) ?? seg.audioStartMs;
      const localOffset = Math.max(0, clamped - base);
      return {
        sessionIndex: seg.sessionIndex,
        sessionOffsetMs: localOffset,
        virtualAudioMs: clamped,
      };
    }
  }

  const last = segments[segments.length - 1];
  const base = sessionStartAudioMs.get(last.sessionIndex) ?? last.audioStartMs;
  return {
    sessionIndex: last.sessionIndex,
    sessionOffsetMs: Math.max(0, clamped - base),
    virtualAudioMs: clamped,
  };
}

const sortedSegmentsCache = new WeakMap<
  readonly Pick<Segment, "id" | "offset_ms">[],
  { length: number; sorted: boolean }
>();
let lastSortedSegments: readonly Pick<Segment, "id" | "offset_ms">[] | null = null;
let lastSortedLength = -1;
let lastSortedResult = false;

function isSortedByOffsetMs(
  segments: readonly Pick<Segment, "id" | "offset_ms">[],
): boolean {
  const len = segments.length;
  if (segments === lastSortedSegments && len === lastSortedLength) {
    return lastSortedResult;
  }
  const cached = sortedSegmentsCache.get(segments);
  if (cached && cached.length === len) {
    lastSortedSegments = segments;
    lastSortedLength = len;
    lastSortedResult = cached.sorted;
    return cached.sorted;
  }
  let sorted = true;
  let prev = 0;
  for (let i = 0; i < len; i++) {
    const offset = segments[i].offset_ms;
    if (!Number.isFinite(offset) || offset < prev) {
      sorted = false;
      break;
    }
    prev = offset;
  }
  sortedSegmentsCache.set(segments, { length: len, sorted });
  lastSortedSegments = segments;
  lastSortedLength = len;
  lastSortedResult = sorted;
  return sorted;
}

/**
 * Finds the active transcript segment ID for a given classroom timeline offset.
 * Returns the latest segment whose `offset_ms <= timelineMs` (with a small
 * tolerance of 250ms so clicking a timestamp immediately activates its row).
 */
export function findActiveSegmentId(
  segments: readonly Pick<Segment, "id" | "offset_ms">[],
  timelineMs: number | null,
): string | null {
  if (timelineMs === null || !Number.isFinite(timelineMs) || !segments.length) {
    return null;
  }
  const target = Math.max(0, timelineMs) + 250;
  if (isSortedByOffsetMs(segments)) {
    let lo = 0;
    let hi = segments.length - 1;
    let best = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      if (segments[mid].offset_ms <= target) {
        best = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return best >= 0 ? segments[best].id : segments[0].id;
  }
  let activeId: string | null = null;
  let activeOffset = -1;
  for (const seg of segments) {
    if (seg.offset_ms <= target && seg.offset_ms >= activeOffset) {
      activeOffset = seg.offset_ms;
      activeId = seg.id;
    }
  }
  return activeId ?? segments[0]?.id ?? null;
}

type ShortcutTargetLike = {
  tagName?: string;
  isContentEditable?: boolean;
  getAttribute?: (name: string) => string | null;
  closest?: (selector: string) => unknown;
};

/**
 * Returns true when a global keyboard shortcut (Space, ArrowLeft, ArrowRight)
 * should control audio playback on the record detail page.
 */
export function shouldHandleAudioShortcut(
  event: {
    key: string;
    code?: string;
    metaKey?: boolean;
    ctrlKey?: boolean;
    altKey?: boolean;
    shiftKey?: boolean;
    target?: EventTarget | null;
  },
): boolean {
  if (event.metaKey || event.ctrlKey || event.altKey) return false;
  const isSpace = event.key === " " || event.code === "Space";
  const isArrow = event.key === "ArrowLeft" || event.key === "ArrowRight";
  if (!isSpace && !isArrow) return false;

  const target = event.target as ShortcutTargetLike | null | undefined;
  if (!target) return true;

  const tag = (target.tagName ?? "").toUpperCase();
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
    return false;
  }
  if (target.isContentEditable) {
    return false;
  }
  if (typeof target.getAttribute === "function") {
    const ce = target.getAttribute("contenteditable");
    if (ce !== null && ce !== "false") return false;
  }
  if (typeof target.closest === "function") {
    if (
      target.closest(
        'input, textarea, select, [contenteditable=""], [contenteditable="true"], .notes-editor, [role="dialog"]',
      )
    ) {
      return false;
    }
    if (isSpace && target.closest("button, a, [role='button'], [role='switch']")) {
      return false;
    }
  }
  if (isSpace && (tag === "BUTTON" || tag === "A")) {
    return false;
  }
  return true;
}

/**
 * Suggests a safe file extension for downloading stored classroom audio.
 */
export function audioFileExtension(mimeType: string, fileName?: string): string {
  if (fileName) {
    const match = /\.[a-z0-9]{2,5}$/i.exec(fileName.trim());
    if (match) return match[0].toLowerCase();
  }
  const lower = mimeType.toLowerCase();
  if (lower.includes("webm")) return ".webm";
  if (lower.includes("mp4") || lower.includes("m4a")) return ".m4a";
  if (lower.includes("mpeg") || lower.includes("mp3")) return ".mp3";
  if (lower.includes("wav")) return ".wav";
  if (lower.includes("ogg")) return ".ogg";
  if (lower.includes("flac")) return ".flac";
  return ".webm";
}

export type AudioDownloadItem = {
  filename: string;
  blob: Blob;
  mimeType: string;
  sessionIndex: number;
};

/**
 * Builds one valid downloadable file per recorded/imported session.
 * Never concatenates independently encoded session blobs across containers.
 */
export function buildAudioDownloadItems(
  loaded: {
    meta: { mimeType: string; fileName?: string };
    sessions: readonly {
      sessionIndex: number;
      mimeType: string;
      fileName?: string;
      blob: Blob;
    }[];
  },
  classroomTitle?: string,
): AudioDownloadItem[] {
  if (!loaded.sessions.length) return [];
  const safeTitle =
    (classroomTitle || "lecture-audio")
      .replace(/[\\/:*?"<>|]+/g, "-")
      .trim() || "lecture-audio";

  if (loaded.sessions.length === 1) {
    const session = loaded.sessions[0];
    const mimeType = session.mimeType || loaded.meta.mimeType || "audio/webm";
    const ext = audioFileExtension(
      mimeType,
      session.fileName ?? loaded.meta.fileName,
    );
    return [
      {
        filename: `${safeTitle}${ext}`,
        blob: session.blob,
        mimeType,
        sessionIndex: session.sessionIndex,
      },
    ];
  }

  return loaded.sessions.map((session, idx) => {
    const mimeType = session.mimeType || loaded.meta.mimeType || "audio/webm";
    const ext = audioFileExtension(mimeType, session.fileName);
    return {
      filename: `${safeTitle}-part-${idx + 1}${ext}`,
      blob: session.blob,
      mimeType,
      sessionIndex: session.sessionIndex,
    };
  });
}
