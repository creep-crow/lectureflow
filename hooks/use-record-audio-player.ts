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
  findActiveSegmentId,
  nextPlaybackSpeed,
  playbackPositionToTimelineMs,
  shouldHandleAudioShortcut,
  timelineMsToPlaybackPosition,
  totalAudioDurationMs,
  virtualAudioMsToSessionPosition,
  type PlaybackSpeed,
} from "@/lib/audio-timeline";
import type { Segment } from "@/lib/classroom-types";

type PendingSeek = {
  sessionIndex: number;
  sessionOffsetMs: number;
  autoPlay: boolean;
};

export async function measureMediaBlobDurationMs(
  blob: Blob,
  timeoutMs = 4000,
): Promise<number> {
  if (
    typeof document === "undefined" ||
    typeof URL === "undefined" ||
    typeof URL.createObjectURL !== "function"
  ) {
    return 0;
  }
  const url = URL.createObjectURL(blob);
  const el = document.createElement("audio");
  el.preload = "metadata";
  return new Promise<number>((resolve) => {
    let settled = false;
    const finish = (ms: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      el.removeEventListener("loadedmetadata", onLoaded);
      el.removeEventListener("error", onError);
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
      resolve(ms);
    };
    const onLoaded = () => {
      const ms =
        Number.isFinite(el.duration) && el.duration > 0
          ? Math.round(el.duration * 1000)
          : 0;
      finish(ms);
    };
    const onError = () => finish(0);
    const timer = setTimeout(() => finish(0), timeoutMs);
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
  const [currentAudioMs, setCurrentAudioMs] = useState(0);
  const [activeTimelineMs, setActiveTimelineMs] = useState<number | null>(null);
  const [mediaDurationMs, setMediaDurationMs] = useState(0);
  const [playbackRate, setPlaybackRate] = useState<PlaybackSpeed>(1);
  const [deleting, setDeleting] = useState(false);
  const [attaching, setAttaching] = useState(false);
  const [warning, setWarning] = useState<string | null>(null);

  const pendingSeekRef = useRef<PendingSeek | null>(null);
  const urlsRef = useRef<Map<number, string>>(new Map());
  const audioDataRef = useRef<LoadedClassroomAudio | null>(null);
  const currentSessionIndexRef = useRef(0);
  const currentAudioMsRef = useRef(0);
  const playbackRateRef = useRef<PlaybackSpeed>(1);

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
      setAudioData(loaded);
      setPlaying(false);
      setCurrentAudioMs(0);
      currentAudioMsRef.current = 0;
      setActiveTimelineMs(null);
      pendingSeekRef.current = null;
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
    [revokeAllUrls],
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

  const sessionBaseAudioMs = useMemo(() => {
    const map = new Map<number, number>();
    for (const seg of timelineSegments) {
      const existing = map.get(seg.sessionIndex);
      if (existing === undefined || seg.audioStartMs < existing) {
        map.set(seg.sessionIndex, seg.audioStartMs);
      }
    }
    return map;
  }, [timelineSegments]);

  const currentSrc = sessionUrls.get(currentSessionIndex) ?? "";
  const hasAudio = Boolean(audioData && audioData.sessions.length > 0 && currentSrc);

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
      void el.play().catch(() => {});
    }
  }, [audioRef]);

  const seekToSessionOffset = useCallback(
    (
      sessionIndex: number,
      sessionOffsetMs: number,
      virtualAudioMs: number,
      timelineMs: number,
      autoPlay: boolean,
    ) => {
      currentAudioMsRef.current = virtualAudioMs;
      setCurrentAudioMs(virtualAudioMs);
      setActiveTimelineMs(timelineMs);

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
          void el.play().catch(() => {});
        }
        return;
      }

      pendingSeekRef.current = { sessionIndex, sessionOffsetMs, autoPlay };
      if (sessionIndex !== currentSessionIndexRef.current) {
        currentSessionIndexRef.current = sessionIndex;
        setCurrentSessionIndex(sessionIndex);
      } else if (el && autoPlay) {
        el.playbackRate = playbackRateRef.current;
        void el.play().catch(() => {});
      }
    },
    [audioRef],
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
        segs,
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
      el.playbackRate = playbackRateRef.current;
      void el.play().catch(() => {});
    } else {
      el.pause();
    }
  }, [audioRef]);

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
        const measuredDurationMs = await measureMediaBlobDurationMs(file);
        const result = await getClassroomAudioStore().saveMediaBlob({
          classroomId,
          blob: file,
          source: "attached",
          fileName: file.name,
          mimeType: file.type,
          durationMs: measuredDurationMs,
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
    const baseMs = sessionBaseAudioMs.get(currentSessionIndexRef.current) ?? 0;
    const virtualMs = baseMs + localMs;
    currentAudioMsRef.current = virtualMs;
    setCurrentAudioMs(virtualMs);
    const timelineMs = playbackPositionToTimelineMs(
      currentSessionIndexRef.current,
      localMs,
      loaded.meta.timelineSegments,
    );
    setActiveTimelineMs(timelineMs);
  }, [audioRef, sessionBaseAudioMs]);

  const handleLoadedMetadata = useCallback(() => {
    const el = audioRef.current;
    const loaded = audioDataRef.current;
    if (!el || !loaded) return;
    el.playbackRate = playbackRateRef.current;
    if (Number.isFinite(el.duration) && el.duration > 0) {
      const sessionMs = Math.round(el.duration * 1000);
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
        setAudioData(nextLoaded);
        void getClassroomAudioStore().updateSessionDuration?.(
          classroomId,
          sessionIndex,
          sessionMs,
        );
        setMediaDurationMs((prev) => Math.max(prev, updatedMeta.durationMs));
      } else {
        const baseMs = sessionBaseAudioMs.get(sessionIndex) ?? 0;
        setMediaDurationMs((prev) => Math.max(prev, baseMs + sessionMs));
      }
    }
    applyPendingSeek();
  }, [audioRef, applyPendingSeek, classroomId, sessionBaseAudioMs]);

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
      return;
    }
    setPlaying(false);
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

  const activeAudioSegmentId = useMemo(
    () =>
      hasAudio && activeTimelineMs !== null
        ? findActiveSegmentId(segments, activeTimelineMs)
        : null,
    [hasAudio, segments, activeTimelineMs],
  );

  return {
    audioLoaded,
    hasAudio,
    sessionCount: audioData?.sessions.length ?? 0,
    currentSrc,
    playing,
    currentAudioMs,
    durationMs,
    playbackRate,
    activeAudioSegmentId,
    deleting,
    attaching,
    warning,
    dismissWarning: () => setWarning(null),
    togglePlay,
    seekToTimelineMs,
    seekToAudioMs,
    skipSeconds,
    cycleSpeed,
    downloadAudio,
    deleteAudio,
    attachLocalFile,
    audioHandlers: {
      onTimeUpdate: handleTimeUpdate,
      onLoadedMetadata: handleLoadedMetadata,
      onCanPlay: applyPendingSeek,
      onPlay: () => setPlaying(true),
      onPause: () => setPlaying(false),
      onEnded: handleEnded,
    },
  };
}
