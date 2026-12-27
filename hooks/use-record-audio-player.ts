"use client";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";
import {
  applySessionDurationUpdate,
  getClassroomAudioStore,
  MAX_AUDIO_STORE_BYTES,
  type LoadedClassroomAudio,
} from "@/lib/audio-store";
import {
  buildAudioDownloadItems,
  buildAudioTimelineIndex,
  findActiveSegmentId,
  nextPlaybackSpeed,
  playbackPositionToTimelineMs,
  shouldHandleAudioShortcut,
  timelineMsToPlaybackPosition,
  totalAudioDurationMs,
  virtualAudioMsToSessionPosition,
  type AudioTimelineIndex,
  type PlaybackSpeed,
} from "@/lib/audio-timeline";
import type { Segment } from "@/lib/classroom-types";
import {
  scanContainerDecodedBounds,
  type SliceableMediaFile,
} from "@/lib/media-demuxer";

export type PlaybackTimeStore = {
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => number;
  getServerSnapshot: () => number;
};

const EMPTY_TIMELINE_INDEX = buildAudioTimelineIndex([]);

type PendingSeek = {
  sessionIndex: number;
  sessionOffsetMs: number;
  autoPlay: boolean;
};

export type MediaBlobProbeResult =
  | { status: "ok"; durationMs: number }
  | { status: "zero_duration"; durationMs: 0 }
  | { status: "unknown_duration" }
  | { status: "decode_error"; mediaErrorCode?: number }
  | { status: "timeout" }
  | { status: "unsupported" };

export type AudioPlaybackErrorKind =
  | "autoplay_blocked"
  | "unsupported_source"
  | "decode_error"
  | "network_error"
  | "playback_failed";

export type AudioPlaybackRecoveryAction = "retry" | "replace_or_delete";

export type AudioPlaybackError = {
  kind: AudioPlaybackErrorKind;
  message: string;
  recovery: AudioPlaybackRecoveryAction;
  fatal: boolean;
};

export function classifyPlayRejection(err: unknown): AudioPlaybackError | null {
  const name =
    err instanceof Error
      ? err.name
      : typeof err === "object" && err !== null && "name" in err
        ? String((err as { name?: unknown }).name ?? "")
        : "";

  if (name === "AbortError") {
    return null;
  }
  if (name === "NotAllowedError") {
    return {
      kind: "autoplay_blocked",
      message: "浏览器阻止了自动播放，请点击“重试播放”继续收听。",
      recovery: "retry",
      fatal: false,
    };
  }
  if (name === "NotSupportedError") {
    return {
      kind: "unsupported_source",
      message: "当前浏览器无法解码或不支持该音频格式，请更换音频或删除本地录音。",
      recovery: "replace_or_delete",
      fatal: true,
    };
  }
  return {
    kind: "playback_failed",
    message: "音频播放启动失败，请点击重试。",
    recovery: "retry",
    fatal: false,
  };
}

export function classifyMediaError(code?: number | null): AudioPlaybackError {
  switch (code) {
    case 1: // MEDIA_ERR_ABORTED
      return {
        kind: "playback_failed",
        message: "音频加载被中断，请点击重试。",
        recovery: "retry",
        fatal: false,
      };
    case 2: // MEDIA_ERR_NETWORK
      return {
        kind: "network_error",
        message: "读取本地音频数据时发生异常，请点击重试。",
        recovery: "retry",
        fatal: false,
      };
    case 3: // MEDIA_ERR_DECODE
      return {
        kind: "decode_error",
        message: "本地音频解码失败，文件可能已损坏，请更换音频或删除本地录音。",
        recovery: "replace_or_delete",
        fatal: true,
      };
    case 4: // MEDIA_ERR_SRC_NOT_SUPPORTED
      return {
        kind: "unsupported_source",
        message: "当前浏览器不支持该音频格式或音频源已失效，请更换音频或删除本地录音。",
        recovery: "replace_or_delete",
        fatal: true,
      };
    default:
      return {
        kind: "decode_error",
        message: "无法加载本地音频，文件可能已损坏或不受支持，请更换音频或删除本地录音。",
        recovery: "replace_or_delete",
        fatal: true,
      };
  }
}

function probeFailureWarning(probe: Exclude<MediaBlobProbeResult, { status: "ok" }>): string {
  switch (probe.status) {
    case "decode_error":
      return "无法解析所选音频文件，格式可能不受支持或文件已损坏，请更换其他音频文件。";
    case "timeout":
      return "读取音频时长超时，文件可能无法正常解码，请检查文件后重试。";
    case "zero_duration":
      return "所选音频文件时长为 0 或内容为空，无法关联回放，请重新选择有效音频。";
    case "unknown_duration":
      return "无法确认所选音频文件的有效时长，请确认文件包含可播放音频或重新导出后重试。";
    case "unsupported":
      return "当前浏览器环境不支持校验本地音频，请更换浏览器后重试。";
  }
}

const UNKNOWN_DURATION_SEEK_TARGET_SECONDS = 1e7;
const MAX_DECODE_AUDIO_FALLBACK_BYTES = 16 * 1024 * 1024;

type AudioContextCtorLike = new () => {
  decodeAudioData: (audioData: ArrayBuffer) => Promise<{
    duration: number;
    length: number;
  }>;
  close?: () => Promise<void> | void;
};

function resolveAudioContextCtor(): AudioContextCtorLike | null {
  const scope = globalThis as typeof globalThis & {
    AudioContext?: AudioContextCtorLike;
    webkitAudioContext?: AudioContextCtorLike;
  };
  return scope.AudioContext ?? scope.webkitAudioContext ?? null;
}

function readBufferedEndMs(el: HTMLAudioElement): number {
  try {
    const buffered = el.buffered;
    if (!buffered || buffered.length <= 0) return 0;
    const end = buffered.end(buffered.length - 1);
    if (Number.isFinite(end) && end > 0) {
      return Math.round(end * 1000);
    }
  } catch {
    // Ignore TimeRanges errors on synthetic or unready elements.
  }
  return 0;
}

function readClampedCurrentTimeMs(el: HTMLAudioElement): number {
  const current = el.currentTime;
  if (
    Number.isFinite(current) &&
    current > 0 &&
    current < UNKNOWN_DURATION_SEEK_TARGET_SECONDS
  ) {
    return Math.round(current * 1000);
  }
  return 0;
}

function toSliceableMediaFile(blob: Blob): SliceableMediaFile {
  const named = blob as Blob & { name?: unknown };
  return {
    name: typeof named.name === "string" ? named.name : "",
    size: blob.size,
    type: blob.type,
    ...(typeof blob.slice === "function"
      ? {
          slice: (start?: number, end?: number, contentType?: string) =>
            blob.slice(start, end, contentType),
        }
      : {}),
  };
}

export async function measureMediaBlobDurationMs(
  blob: Blob,
  timeoutMs = 4000,
): Promise<MediaBlobProbeResult> {
  if (!blob || blob.size === 0) {
    return { status: "zero_duration", durationMs: 0 };
  }
  if (
    typeof document === "undefined" ||
    typeof URL === "undefined" ||
    typeof URL.createObjectURL !== "function"
  ) {
    return { status: "unsupported" };
  }
  const url = URL.createObjectURL(blob);
  const el = document.createElement("audio");
  el.preload = "metadata";
  return new Promise<MediaBlobProbeResult>((resolve) => {
    let settled = false;
    let resolvingUnknownDuration = false;
    let decodeFallbackStarted = false;
    let observedPlayableMs = 0;
    let seekTimer: ReturnType<typeof setTimeout> | null = null;
    const demuxAbortController = new AbortController();

    const clearSeekTimer = () => {
      if (seekTimer !== null) {
        clearTimeout(seekTimer);
        seekTimer = null;
      }
    };

    const finish = (result: MediaBlobProbeResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearSeekTimer();
      demuxAbortController.abort();
      el.removeEventListener("loadedmetadata", onLoaded);
      el.removeEventListener("error", onError);
      el.removeEventListener("durationchange", onDurationChange);
      el.removeEventListener("seeked", onSeekSettled);
      el.removeEventListener("ended", onSeekSettled);
      el.removeEventListener("timeupdate", onTimeUpdate);
      try {
        el.removeAttribute("src");
        el.load();
      } catch {
        // Ignore cleanup errors on synthetic elements.
      }
      try {
        URL.revokeObjectURL(url);
      } catch {
        // Ignore revoke errors.
      }
      resolve(result);
    };

    const tryResolveFiniteDuration = (): boolean => {
      if (!Number.isFinite(el.duration)) return false;
      if (el.duration > 0) {
        const ms = Math.round(el.duration * 1000);
        if (ms > 0) {
          finish({ status: "ok", durationMs: ms });
          return true;
        }
      }
      finish({ status: "zero_duration", durationMs: 0 });
      return true;
    };

    const runContainerDurationFallback = async (): Promise<boolean> => {
      if (settled || typeof blob.slice !== "function") return false;
      try {
        const bounds = await scanContainerDecodedBounds(
          toSliceableMediaFile(blob),
          { signal: demuxAbortController.signal },
        );
        if (settled) return true;
        if (
          bounds &&
          Number.isFinite(bounds.durationSeconds) &&
          bounds.durationSeconds > 0
        ) {
          const ms = Math.round(bounds.durationSeconds * 1000);
          if (ms > 0) {
            finish({ status: "ok", durationMs: ms });
            return true;
          }
        }
      } catch {
        // Treat container scan errors as unresolved duration below.
      }
      return false;
    };

    const runDecodeAudioFallback = async () => {
      if (settled || decodeFallbackStarted) return;
      decodeFallbackStarted = true;
      clearSeekTimer();

      const AudioCtx = resolveAudioContextCtor();
      if (
        !AudioCtx ||
        blob.size > MAX_DECODE_AUDIO_FALLBACK_BYTES ||
        typeof blob.arrayBuffer !== "function"
      ) {
        if (await runContainerDurationFallback()) {
          return;
        }
        if (!settled) {
          finish({ status: "unknown_duration" });
        }
        return;
      }

      let audioCtx: InstanceType<AudioContextCtorLike> | null = null;
      try {
        const buffer = await blob.arrayBuffer();
        if (settled) return;
        audioCtx = new AudioCtx();
        const decoded = await audioCtx.decodeAudioData(buffer);
        if (settled) return;
        if (
          Number.isFinite(decoded.duration) &&
          decoded.duration > 0 &&
          decoded.length > 0
        ) {
          const ms = Math.round(decoded.duration * 1000);
          if (ms > 0) {
            finish({ status: "ok", durationMs: ms });
            return;
          }
        }
        finish({ status: "zero_duration", durationMs: 0 });
      } catch {
        if (settled) return;
        finish({ status: "decode_error" });
      } finally {
        if (audioCtx) {
          try {
            await audioCtx.close?.();
          } catch {
            // Ignore AudioContext close errors.
          }
        }
      }
    };

    const onDurationChange = () => {
      if (settled || !resolvingUnknownDuration) return;
      tryResolveFiniteDuration();
    };

    const onTimeUpdate = () => {
      if (settled || !resolvingUnknownDuration) return;
      if (tryResolveFiniteDuration()) return;
      const currentMs = readClampedCurrentTimeMs(el);
      if (currentMs > observedPlayableMs) {
        observedPlayableMs = currentMs;
      }
    };

    const onSeekSettled = () => {
      if (settled || !resolvingUnknownDuration) return;
      if (tryResolveFiniteDuration()) return;
      const playableMs = Math.max(
        observedPlayableMs,
        readClampedCurrentTimeMs(el),
        readBufferedEndMs(el),
      );
      if (playableMs > 0) {
        finish({ status: "ok", durationMs: playableMs });
        return;
      }
      void runDecodeAudioFallback();
    };

    const resolveUnknownDuration = () => {
      if (settled || resolvingUnknownDuration) return;
      resolvingUnknownDuration = true;
      el.addEventListener("durationchange", onDurationChange);
      el.addEventListener("seeked", onSeekSettled);
      el.addEventListener("ended", onSeekSettled);
      el.addEventListener("timeupdate", onTimeUpdate);

      const seekBudgetMs = Math.min(
        1500,
        Math.max(10, Math.floor(timeoutMs * 0.5)),
      );
      seekTimer = setTimeout(() => {
        void runDecodeAudioFallback();
      }, seekBudgetMs);

      try {
        el.currentTime = UNKNOWN_DURATION_SEEK_TARGET_SECONDS;
      } catch {
        void runDecodeAudioFallback();
      }
    };

    const onLoaded = () => {
      if (tryResolveFiniteDuration()) return;
      resolveUnknownDuration();
    };
    const onError = () => {
      const code = el.error?.code;
      finish({
        status: "decode_error",
        ...(typeof code === "number" ? { mediaErrorCode: code } : {}),
      });
    };
    const timer = setTimeout(() => finish({ status: "timeout" }), timeoutMs);
    el.addEventListener("loadedmetadata", onLoaded);
    el.addEventListener("error", onError);
    el.src = url;
  });
}

export function useRecordAudioPlayer({
  audioRef,
  classroomId,
  classroomTitle,
  segments,
}: {
  audioRef: RefObject<HTMLAudioElement | null>;
  classroomId: string;
  classroomTitle?: string;
  segments: readonly Segment[];
}) {
  const [audioData, setAudioData] = useState<LoadedClassroomAudio | null>(null);
  const [audioLoaded, setAudioLoaded] = useState(false);
  const [sessionUrls, setSessionUrls] = useState<ReadonlyMap<number, string>>(
    () => new Map(),
  );
  const [currentSessionIndex, setCurrentSessionIndex] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [activeAudioSegmentId, setActiveAudioSegmentId] = useState<string | null>(
    null,
  );
  const [mediaDurationMs, setMediaDurationMs] = useState(0);
  const [playbackRate, setPlaybackRate] = useState<PlaybackSpeed>(1);
  const [deleting, setDeleting] = useState(false);
  const [attaching, setAttaching] = useState(false);
  const [warning, setWarning] = useState<string | null>(null);
  const [playbackError, setPlaybackError] = useState<AudioPlaybackError | null>(
    null,
  );

  const pendingSeekRef = useRef<PendingSeek | null>(null);
  const urlsRef = useRef<Map<number, string>>(new Map());
  const audioDataRef = useRef<LoadedClassroomAudio | null>(null);
  const timelineIndexRef = useRef<AudioTimelineIndex>(EMPTY_TIMELINE_INDEX);
  const currentSessionIndexRef = useRef(0);
  const currentAudioMsRef = useRef(0);
  const activeTimelineMsRef = useRef<number | null>(null);
  const segmentsRef = useRef(segments);
  const playbackRateRef = useRef<PlaybackSpeed>(1);
  const playbackErrorRef = useRef<AudioPlaybackError | null>(null);
  const playbackTimeListenersRef = useRef<Set<() => void>>(new Set());

  const setPlaybackTimeMs = useCallback((nextMs: number) => {
    currentAudioMsRef.current = nextMs;
    for (const listener of playbackTimeListenersRef.current) {
      listener();
    }
  }, []);

  const playbackTimeStore = useMemo<PlaybackTimeStore>(
    () => ({
      subscribe(listener) {
        playbackTimeListenersRef.current.add(listener);
        return () => {
          playbackTimeListenersRef.current.delete(listener);
        };
      },
      getSnapshot() {
        return currentAudioMsRef.current;
      },
      getServerSnapshot() {
        return 0;
      },
    }),
    [],
  );

  const updateActiveSegmentForTimelineMs = useCallback(
    (timelineMs: number | null) => {
      activeTimelineMsRef.current = timelineMs;
      if (timelineMs === null) {
        setActiveAudioSegmentId((prev) => (prev === null ? prev : null));
        return;
      }
      const nextId = findActiveSegmentId(segmentsRef.current, timelineMs);
      setActiveAudioSegmentId((prev) => (prev === nextId ? prev : nextId));
    },
    [],
  );

  const revokeAllUrls = useCallback(() => {
    for (const url of urlsRef.current.values()) {
      try {
        URL.revokeObjectURL(url);
      } catch {
        // Ignore revoke errors.
      }
    }
    urlsRef.current.clear();
  }, []);

  const applyLoadedAudio = useCallback(
    (loaded: LoadedClassroomAudio | null) => {
      revokeAllUrls();
      audioDataRef.current = loaded;
      timelineIndexRef.current = buildAudioTimelineIndex(
        loaded?.meta.timelineSegments ?? [],
      );
      setAudioData(loaded);
      setPlaying(false);
      setPlaybackTimeMs(0);
      updateActiveSegmentForTimelineMs(null);
      pendingSeekRef.current = null;
      playbackErrorRef.current = null;
      setPlaybackError(null);
      setWarning(null);
      if (!loaded || !loaded.sessions.length) {
        setSessionUrls(new Map());
        setCurrentSessionIndex(0);
        currentSessionIndexRef.current = 0;
        setMediaDurationMs(0);
        return;
      }
      const nextMap = new Map<number, string>();
      for (const session of loaded.sessions) {
        nextMap.set(session.sessionIndex, URL.createObjectURL(session.blob));
      }
      urlsRef.current = nextMap;
      setSessionUrls(new Map(nextMap));
      const firstSession = loaded.sessions[0].sessionIndex;
      setCurrentSessionIndex(firstSession);
      currentSessionIndexRef.current = firstSession;
      setMediaDurationMs(
        totalAudioDurationMs(
          loaded.meta.timelineSegments,
          loaded.meta.durationMs,
        ),
      );
    },
    [revokeAllUrls, setPlaybackTimeMs, updateActiveSegmentForTimelineMs],
  );

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const loaded = await getClassroomAudioStore().getClassroomAudio(
        classroomId,
      );
      if (cancelled) return;
      applyLoadedAudio(loaded);
      setAudioLoaded(true);
    })();
    return () => {
      cancelled = true;
      revokeAllUrls();
    };
  }, [classroomId, applyLoadedAudio, revokeAllUrls]);

  const timelineSegments = useMemo(
    () => audioData?.meta.timelineSegments ?? [],
    [audioData],
  );

  const durationMs = useMemo(() => {
    const metaTotal = totalAudioDurationMs(
      timelineSegments,
      audioData?.meta.durationMs ?? 0,
    );
    return Math.max(metaTotal, mediaDurationMs);
  }, [timelineSegments, audioData?.meta.durationMs, mediaDurationMs]);

  const durationMsRef = useRef(durationMs);
  useEffect(() => {
    durationMsRef.current = durationMs;
  }, [durationMs]);

  useEffect(() => {
    segmentsRef.current = segments;
    if (activeTimelineMsRef.current !== null) {
      updateActiveSegmentForTimelineMs(activeTimelineMsRef.current);
    }
  }, [segments, updateActiveSegmentForTimelineMs]);

  const currentSrc = sessionUrls.get(currentSessionIndex) ?? "";
  const hasAudio = Boolean(audioData && audioData.sessions.length > 0 && currentSrc);

  const setStructuredPlaybackError = useCallback(
    (err: AudioPlaybackError | null) => {
      const prevMessage = playbackErrorRef.current?.message ?? null;
      playbackErrorRef.current = err;
      setPlaybackError(err);
      if (err) {
        setWarning(err.message);
      } else if (prevMessage) {
        setWarning((prev) => (prev === prevMessage ? null : prev));
      }
    },
    [],
  );

  const attemptPlay = useCallback(
    (el: HTMLAudioElement) => {
      el.playbackRate = playbackRateRef.current;
      let playPromise: Promise<void> | undefined;
      try {
        playPromise = el.play();
      } catch (err) {
        const mapped = classifyPlayRejection(err);
        if (mapped) {
          setPlaying(false);
          setStructuredPlaybackError(mapped);
        }
        return;
      }
      if (playPromise && typeof playPromise.then === "function") {
        void playPromise.then(
          () => {
            setStructuredPlaybackError(null);
          },
          (err) => {
            const mapped = classifyPlayRejection(err);
            if (!mapped) return;
            setPlaying(false);
            setStructuredPlaybackError(mapped);
          },
        );
      }
    },
    [setStructuredPlaybackError],
  );

  const applyPendingSeek = useCallback(() => {
    const pending = pendingSeekRef.current;
    const el = audioRef.current;
    if (!pending || !el) return;
    if (pending.sessionIndex !== currentSessionIndexRef.current) return;
    pendingSeekRef.current = null;
    try {
      el.currentTime = Math.max(0, pending.sessionOffsetMs / 1000);
    } catch {
      // Ignore seek errors on unready media elements.
    }
    el.playbackRate = playbackRateRef.current;
    if (pending.autoPlay) {
      attemptPlay(el);
    }
  }, [audioRef, attemptPlay]);

  const seekToSessionOffset = useCallback(
    (
      sessionIndex: number,
      sessionOffsetMs: number,
      virtualAudioMs: number,
      timelineMs: number,
      autoPlay: boolean,
    ) => {
      setPlaybackTimeMs(virtualAudioMs);
      updateActiveSegmentForTimelineMs(timelineMs);

      const el = audioRef.current;
      if (
        sessionIndex === currentSessionIndexRef.current &&
        el &&
        el.readyState >= 1
      ) {
        pendingSeekRef.current = null;
        try {
          el.currentTime = Math.max(0, sessionOffsetMs / 1000);
        } catch {
          // Ignore seek errors.
        }
        el.playbackRate = playbackRateRef.current;
        if (autoPlay) {
          attemptPlay(el);
        }
        return;
      }

      pendingSeekRef.current = { sessionIndex, sessionOffsetMs, autoPlay };
      if (sessionIndex !== currentSessionIndexRef.current) {
        currentSessionIndexRef.current = sessionIndex;
        setCurrentSessionIndex(sessionIndex);
      } else if (el && autoPlay) {
        attemptPlay(el);
      }
    },
    [audioRef, attemptPlay, setPlaybackTimeMs, updateActiveSegmentForTimelineMs],
  );

  const seekToTimelineMs = useCallback(
    (timelineMs: number, options?: { autoPlay?: boolean }) => {
      if (!audioDataRef.current) return;
      const segs = audioDataRef.current.meta.timelineSegments;
      const pos = timelineMsToPlaybackPosition(timelineMs, segs);
      seekToSessionOffset(
        pos.sessionIndex,
        pos.sessionOffsetMs,
        pos.virtualAudioMs,
        Math.max(0, timelineMs),
        options?.autoPlay ?? true,
      );
    },
    [seekToSessionOffset],
  );

  const seekToAudioMs = useCallback(
    (virtualMs: number, options?: { autoPlay?: boolean }) => {
      if (!audioDataRef.current) return;
      const clamped = Math.max(
        0,
        durationMsRef.current > 0
          ? Math.min(durationMsRef.current, virtualMs)
          : virtualMs,
      );
      const segs = audioDataRef.current.meta.timelineSegments;
      const pos = virtualAudioMsToSessionPosition(clamped, segs);
      const timelineMs = playbackPositionToTimelineMs(
        pos.sessionIndex,
        pos.sessionOffsetMs,
        timelineIndexRef.current,
      );
      const shouldAutoPlay =
        options?.autoPlay ?? Boolean(audioRef.current && !audioRef.current.paused);
      seekToSessionOffset(
        pos.sessionIndex,
        pos.sessionOffsetMs,
        clamped,
        timelineMs,
        shouldAutoPlay,
      );
    },
    [audioRef, seekToSessionOffset],
  );

  const skipSeconds = useCallback(
    (deltaSeconds: number) => {
      if (!audioDataRef.current) return;
      if (durationMsRef.current <= 0 || playbackErrorRef.current?.fatal) return;
      const nextMs = Math.max(
        0,
        durationMsRef.current > 0
          ? Math.min(
              durationMsRef.current,
              currentAudioMsRef.current + deltaSeconds * 1000,
            )
          : currentAudioMsRef.current + deltaSeconds * 1000,
      );
      seekToAudioMs(nextMs);
    },
    [seekToAudioMs],
  );

  const togglePlay = useCallback(() => {
    const el = audioRef.current;
    if (!el || !audioDataRef.current) return;
    if (el.paused) {
      if (durationMsRef.current <= 0 || playbackErrorRef.current?.fatal) return;
      attemptPlay(el);
    } else {
      el.pause();
    }
  }, [audioRef, attemptPlay]);

  const retryPlay = useCallback(() => {
    const el = audioRef.current;
    if (!el || !audioDataRef.current) return;
    if (playbackErrorRef.current?.fatal) return;
    if (el.error) {
      const mediaErr = classifyMediaError(el.error.code);
      if (mediaErr.fatal) {
        setStructuredPlaybackError(mediaErr);
        return;
      }
      const sessionIndex = currentSessionIndexRef.current;
      const baseMs =
        timelineIndexRef.current.sessionBaseAudioMs.get(sessionIndex) ?? 0;
      const savedOffsetMs = Math.max(0, currentAudioMsRef.current - baseMs);
      const elementOffsetMs =
        Number.isFinite(el.currentTime) && el.currentTime > 0
          ? Math.round(el.currentTime * 1000)
          : 0;
      const sessionOffsetMs =
        savedOffsetMs > 0 ? savedOffsetMs : elementOffsetMs;
      setStructuredPlaybackError(null);
      pendingSeekRef.current = {
        sessionIndex,
        sessionOffsetMs,
        autoPlay: true,
      };
      el.load();
      return;
    }
    setStructuredPlaybackError(null);
    attemptPlay(el);
  }, [audioRef, attemptPlay, setStructuredPlaybackError]);

  const cycleSpeed = useCallback(() => {
    const next = nextPlaybackSpeed(playbackRateRef.current);
    playbackRateRef.current = next;
    setPlaybackRate(next);
    if (audioRef.current) {
      audioRef.current.playbackRate = next;
    }
  }, [audioRef]);

  const downloadAudio = useCallback(() => {
    const loaded = audioDataRef.current;
    if (!loaded || !loaded.sessions.length) return;
    const items = buildAudioDownloadItems(loaded, classroomTitle);
    const triggerDownload = (item: (typeof items)[number]) => {
      const url = URL.createObjectURL(item.blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = item.filename;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => {
        try {
          URL.revokeObjectURL(url);
        } catch {
          // Ignore revoke errors.
        }
      }, 1500);
    };
    items.forEach((item, index) => {
      if (index === 0) {
        triggerDownload(item);
      } else {
        setTimeout(() => triggerDownload(item), index * 150);
      }
    });
  }, [classroomTitle]);

  const deleteAudio = useCallback(async () => {
    setDeleting(true);
    try {
      audioRef.current?.pause();
      await getClassroomAudioStore().deleteClassroomAudio(classroomId);
      applyLoadedAudio(null);
      setWarning(null);
    } catch {
      setWarning("删除本地录音时出错，请重试。");
    } finally {
      setDeleting(false);
    }
  }, [audioRef, classroomId, applyLoadedAudio]);

  const attachLocalFile = useCallback(
    async (file: File) => {
      if (file.size > MAX_AUDIO_STORE_BYTES) {
        setWarning(
          `文件大小超过本地存储上限（${Math.round(MAX_AUDIO_STORE_BYTES / (1024 * 1024))} MB），请选择更小的音频文件。`,
        );
        return;
      }
      setAttaching(true);
      setWarning(null);
      try {
        const probe = await measureMediaBlobDurationMs(file);
        if (probe.status !== "ok") {
          setWarning(probeFailureWarning(probe));
          return;
        }
        const result = await getClassroomAudioStore().saveMediaBlob({
          classroomId,
          blob: file,
          source: "attached",
          fileName: file.name,
          mimeType: file.type,
          durationMs: probe.durationMs,
        });
        if (!result.ok) {
          setWarning(result.message);
          return;
        }
        const loaded = await getClassroomAudioStore().getClassroomAudio(
          classroomId,
        );
        applyLoadedAudio(loaded);
      } catch {
        setWarning("关联本地音频文件失败，请重试。");
      } finally {
        setAttaching(false);
      }
    },
    [classroomId, applyLoadedAudio],
  );

  const handleTimeUpdate = useCallback(() => {
    const el = audioRef.current;
    const loaded = audioDataRef.current;
    if (!el || !loaded) return;
    const localMs = Math.max(0, Math.round(el.currentTime * 1000));
    const sessionIndex = currentSessionIndexRef.current;
    const index = timelineIndexRef.current;
    const baseMs = index.sessionBaseAudioMs.get(sessionIndex) ?? 0;
    const virtualMs = baseMs + localMs;
    setPlaybackTimeMs(virtualMs);
    const timelineMs = playbackPositionToTimelineMs(
      sessionIndex,
      localMs,
      index,
    );
    updateActiveSegmentForTimelineMs(timelineMs);
  }, [audioRef, setPlaybackTimeMs, updateActiveSegmentForTimelineMs]);

  const syncFiniteElementDuration = useCallback(
    (el: HTMLAudioElement, loaded: LoadedClassroomAudio) => {
      if (!Number.isFinite(el.duration) || el.duration <= 0) return;
      const sessionMs = Math.round(el.duration * 1000);
      if (sessionMs <= 0) return;
      const sessionIndex = currentSessionIndexRef.current;
      const updatedMeta = applySessionDurationUpdate(
        loaded.meta,
        sessionIndex,
        sessionMs,
      );
      if (updatedMeta) {
        const nextLoaded: LoadedClassroomAudio = {
          ...loaded,
          meta: updatedMeta,
        };
        audioDataRef.current = nextLoaded;
        timelineIndexRef.current = buildAudioTimelineIndex(
          updatedMeta.timelineSegments,
        );
        setAudioData(nextLoaded);
        void getClassroomAudioStore().updateSessionDuration?.(
          classroomId,
          sessionIndex,
          sessionMs,
        );
        setMediaDurationMs((prev) => Math.max(prev, updatedMeta.durationMs));
      } else {
        const baseMs =
          timelineIndexRef.current.sessionBaseAudioMs.get(sessionIndex) ?? 0;
        setMediaDurationMs((prev) => Math.max(prev, baseMs + sessionMs));
      }
    },
    [classroomId],
  );

  const handleLoadedMetadata = useCallback(() => {
    const el = audioRef.current;
    const loaded = audioDataRef.current;
    if (!el || !loaded) return;
    el.playbackRate = playbackRateRef.current;
    syncFiniteElementDuration(el, loaded);
    applyPendingSeek();
  }, [audioRef, applyPendingSeek, syncFiniteElementDuration]);

  const handleDurationChange = useCallback(() => {
    const el = audioRef.current;
    const loaded = audioDataRef.current;
    if (!el || !loaded) return;
    syncFiniteElementDuration(el, loaded);
  }, [audioRef, syncFiniteElementDuration]);

  const handleEnded = useCallback(() => {
    const loaded = audioDataRef.current;
    if (!loaded) {
      setPlaying(false);
      return;
    }
    const idx = loaded.sessions.findIndex(
      (s) => s.sessionIndex === currentSessionIndexRef.current,
    );
    if (idx >= 0 && idx + 1 < loaded.sessions.length) {
      const nextSession = loaded.sessions[idx + 1];
      pendingSeekRef.current = {
        sessionIndex: nextSession.sessionIndex,
        sessionOffsetMs: 0,
        autoPlay: true,
      };
      currentSessionIndexRef.current = nextSession.sessionIndex;
      setCurrentSessionIndex(nextSession.sessionIndex);
      const index = timelineIndexRef.current;
      const nextBaseMs =
        index.sessionBaseAudioMs.get(nextSession.sessionIndex) ??
        currentAudioMsRef.current;
      setPlaybackTimeMs(nextBaseMs);
      const nextTimelineMs = playbackPositionToTimelineMs(
        nextSession.sessionIndex,
        0,
        index,
      );
      updateActiveSegmentForTimelineMs(nextTimelineMs);
      return;
    }
    setPlaying(false);
  }, [setPlaybackTimeMs, updateActiveSegmentForTimelineMs]);

  const handleAudioError = useCallback(
    (event?: {
      currentTarget?: { error?: { code?: number } | null } | null;
    }) => {
      if (!audioDataRef.current) return;
      pendingSeekRef.current = null;
      setPlaying(false);
      const code =
        event?.currentTarget?.error?.code ?? audioRef.current?.error?.code;
      setStructuredPlaybackError(classifyMediaError(code));
    },
    [audioRef, setStructuredPlaybackError],
  );

  const handlePlay = useCallback(() => {
    setPlaying(true);
    setStructuredPlaybackError(null);
  }, [setStructuredPlaybackError]);

  const dismissWarning = useCallback(() => {
    setWarning(null);
    if (!playbackErrorRef.current?.fatal) {
      playbackErrorRef.current = null;
      setPlaybackError(null);
    }
  }, []);

  useEffect(() => {
    if (!hasAudio) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (!shouldHandleAudioShortcut(event)) return;
      if (event.key === " " || event.code === "Space") {
        event.preventDefault();
        togglePlay();
      } else if (event.key === "ArrowLeft") {
        event.preventDefault();
        skipSeconds(-5);
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        skipSeconds(5);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [hasAudio, togglePlay, skipSeconds]);

  const handlePause = useCallback(() => {
    setPlaying(false);
  }, []);

  const audioHandlers = useMemo(
    () => ({
      onTimeUpdate: handleTimeUpdate,
      onLoadedMetadata: handleLoadedMetadata,
      onDurationChange: handleDurationChange,
      onCanPlay: applyPendingSeek,
      onPlay: handlePlay,
      onPause: handlePause,
      onEnded: handleEnded,
      onError: handleAudioError,
    }),
    [
      handleTimeUpdate,
      handleLoadedMetadata,
      handleDurationChange,
      applyPendingSeek,
      handlePlay,
      handlePause,
      handleEnded,
      handleAudioError,
    ],
  );

  const getCurrentTimelineMs = useCallback((): number | null => {
    if (!hasAudio) return null;
    return activeTimelineMsRef.current ?? currentAudioMsRef.current;
  }, [hasAudio]);

  return {
    audioLoaded,
    hasAudio,
    sessionCount: audioData?.sessions.length ?? 0,
    currentSrc,
    playing,
    playbackTimeStore,
    durationMs,
    playbackRate,
    activeAudioSegmentId: hasAudio ? activeAudioSegmentId : null,
    getCurrentTimelineMs,
    deleting,
    attaching,
    warning,
    playbackError,
    dismissWarning,
    togglePlay,
    retryPlay,
    seekToTimelineMs,
    seekToAudioMs,
    skipSeconds,
    cycleSpeed,
    downloadAudio,
    deleteAudio,
    attachLocalFile,
    audioHandlers,
  };
}
