"use client";
import {
  useState,
  useRef,
  useEffect,
  useCallback,
  useMemo,
  useSyncExternalStore,
} from "react";
import {
  api,
  computeResumeBase,
  downloadClassroom,
  downloadGroupedClassroomBackup,
  isAuthRecoveryError,
  readFullClassroom,
  refreshClassroomIfStale,
  toRecoveryError,
  type RecoveryError,
} from "@/lib/classroom-client";
import {
  ClassroomExportController,
  type ExportDeliveryHandler,
} from "@/lib/export-recovery";
import { useNotesAutosave } from "@/hooks/use-notes-autosave";
import {
  mergeClassroomPreservingSpeakers,
  SpeakerLabelRenameQueue,
} from "@/lib/classroom-types";
import {
  localJournal,
  type JournalStorageState,
} from "@/lib/local-journal";
import { splitFinalizedUtterance } from "@/lib/segment-sync";
import { reauthenticateInline } from "@/lib/reauth";
import {
  analysesChanged,
  buildClassroomPollPath,
  hasNewerRevision,
  isClassroomPollUnchanged,
  nextLocalSegmentsRevision,
  startClassroomPolling,
  type ClassroomPollResponse,
} from "@/lib/classroom-polling";
import {
  GeminiFailoverController,
  type FailoverProbeState,
  type GeminiFailoverCallbacks,
} from "@/lib/gemini-failover";
import {
  subscribeAudioDeviceChanges,
  type CaptureHealthEvent,
} from "@/lib/mic-capture";
import {
  getClassroomAudioStore,
  readAudioMetadataWithRetry,
} from "@/lib/audio-store";
import { retainedAudioTimelineEndMs } from "@/lib/audio-timeline";
import { LiveAudioRecorder } from "@/lib/live-audio-recorder";
import {
  clearConnectionSettings,
  readConnectionSettings,
  saveConnectionSettings,
  translationKeys,
} from "@/lib/connection-preferences";
import { TranslationKeyPool } from "@/lib/translation-key-pool";
import { createTranslationCallbacks } from "@/lib/translation-request";
import {
  clampSegmentOffset,
  drainSaves,
  flushSegmentBatch,
  normalizeSegmentForSave,
  type QueuedSegmentItem,
} from "@/lib/save-queue";
import {
  applyPendingBookmarkEdits,
  applyPendingSpeakerEdits,
  collectRefinedSegmentIds,
  createSegmentJournal,
  filterQuarantinedForClassroom,
  findSupersededPendingEntries,
  groupOrphanedQuarantined,
  journalKey,
  mergePendingSegments,
  type PendingBookmarkEntry,
  type PendingJournalEntry,
  type PendingSpeakerEntry,
  type PersistedSegment,
  type QuarantinedSegment,
  type SegmentJournal,
} from "@/lib/segment-journal";
import { summarizeWorkspaceSyncScope } from "@/lib/sync-scope";
import {
  DEEPSEEK_URL,
  type TranslationProtocol,
} from "@/lib/translation-config";
import {
  applyReloadTranslationErrors,
  displaySegments,
} from "@/lib/semantic-translation";
import {
  FastTranslator,
  applyRefinement,
  snapshotMatches,
} from "@/lib/fast-translation";
import {
  runChunkedMediaImport,
  type ImportDestination,
  type ImportPreview,
  type ImportProgressEvent,
  type ImportRunResult,
} from "@/lib/media-import";
import {
  applyLocalSegmentEdit,
  applyOptimisticSegmentEdit,
  reconcileConflictSegment,
  revertOptimisticSegmentEdit,
  type SegmentEditOptimisticPatch,
  type SegmentEditPatchResult,
} from "@/lib/segment-edit";
import {
  EMPTY_SPEAKER_LABELS,
  LIVE_MODEL,
  TRANSLATION_MODEL,
  deserializeAvailableSpeakers,
  serializeAvailableSpeakers,
  type Classroom,
  type ClassroomData,
  type Segment,
  type SegmentGroupResponse,
  type SegmentWriteResponse,
  type SpeakerLabels,
  type Analysis,
} from "@/lib/classroom-types";
export function maxSegmentOffset(
  segments: readonly Pick<Segment, "offset_ms">[],
): number {
  let maxOffset = 0;
  for (const segment of segments) {
    const offset = clampSegmentOffset(segment.offset_ms);
    if (offset > maxOffset) {
      maxOffset = offset;
    }
  }
  return maxOffset;
}
export type Settings = {
  geminiKey: string;
  deepseekKey: string;
  translationKeys: string[];
  translationConcurrency: number;
  translationStream: boolean;
  translationThinking: boolean;
  translationThinkingControl: boolean;
  translationUrl: string;
  translationProtocol: TranslationProtocol;
  liveModel: string;
  translationModel: string;
  deviceId: string;
  mode: "chunks" | "live";
  chunkModel: string;
  retainLocalAudio: boolean;
  customVocabulary: string;
};
export const initialSettings: Settings = {
  geminiKey: "",
  deepseekKey: "",
  translationKeys: [],
  translationConcurrency: 2,
  translationStream: false,
  translationThinking: false,
  translationThinkingControl: false,
  translationUrl: DEEPSEEK_URL,
  translationProtocol: "deepseek",
  liveModel: LIVE_MODEL,
  translationModel: TRANSLATION_MODEL,
  deviceId: "",
  mode: "live",
  chunkModel: "gemini-3.5-transcribe",
  retainLocalAudio: false,
  customVocabulary: "",
};
export type CaptureAlert = {
  kind: "stalled" | "fallback";
  source?: "mic" | "live-failover";
  reason?: string;
  message: string;
  needsUserGesture?: boolean;
};

function failoverAlertMessage(probeState: FailoverProbeState): string {
  switch (probeState) {
    case "exhausted":
      return "Live 连接中断，已自动切换至分段转写，后台恢复已停止。";
    case "manual_retrying":
      return "正在尝试重新连接 Gemini Live 实时转写…";
    case "auth_failed":
      return "Live 认证失败，后台恢复已停止，请检查连接设置。";
    case "probing":
    default:
      return "Live 连接中断，已自动切换至分段转写，正在后台检测恢复。";
  }
}
function persistedSegmentsEqual(
  a: PersistedSegment,
  b: PersistedSegment,
): boolean {
  if (
    a.id !== b.id ||
    a.english !== b.english ||
    a.chinese !== b.chinese ||
    a.offset_ms !== b.offset_ms ||
    (a.speaker ?? null) !== (b.speaker ?? null)
  ) {
    return false;
  }
  const ag = a.translation_group ?? [];
  const bg = b.translation_group ?? [];
  if (ag.length !== bg.length) return false;
  for (let i = 0; i < ag.length; i++) {
    if (ag[i] !== bg[i]) return false;
  }
  return true;
}

export { ApiError } from "@/lib/classroom-client";
async function readRetainedAudioTimelineEndMs(
  classroomId: string,
  options?: {
    shouldCancel?: () => boolean;
    signal?: AbortSignal;
  },
): Promise<number> {
  const result = await readAudioMetadataWithRetry(
    getClassroomAudioStore(),
    classroomId,
    {
      maxAttempts: 3,
      retryDelayMs: 50,
      shouldCancel: options?.shouldCancel,
      signal: options?.signal,
    },
  );
  return result.ok && result.meta
    ? retainedAudioTimelineEndMs(result.meta.timelineSegments)
    : 0;
}

export function useClassroom() {
  const [settings, setSettingsState] = useState(initialSettings),
    [classrooms, setClassrooms] = useState<Classroom[]>([]),
    [current, setCurrent] = useState<Classroom | null>(null),
    [segments, setSegments] = useState<Segment[]>([]),
    [analyses, setAnalyses] = useState<Analysis[]>([]),
    [errorInfo, setErrorInfo] = useState<RecoveryError | null>(null),
    [busy, setBusy] = useState(true),
    [status, setStatus] = useState<
      "idle" | "connecting" | "live" | "reconnecting" | "stopping"
    >("idle"),
    [activeMode, setActiveMode] = useState<"chunks" | "live">(
      initialSettings.mode,
    ),
    [fallbackActive, setFallbackActive] = useState(false),
    [failoverProbeState, setFailoverProbeState] =
      useState<FailoverProbeState>("idle"),
    [interim, setInterim] = useState(""),
    [elapsedBase, setElapsedBase] = useState(0),
    [recordingStartedAt, setRecordingStartedAt] = useState(0),
    [demo, setDemoState] = useState(false),
    [unsaved, setUnsaved] = useState(0),
    [unsavedByClassroom, setUnsavedByClassroom] = useState<
      Record<string, number>
    >({}),
    [pendingSignatureByClassroom, setPendingSignatureByClassroom] = useState<
      Record<string, string>
    >({}),
    [queuedSegmentIds, setQueuedSegmentIds] = useState<ReadonlySet<string>>(
      () => new Set(),
    ),
    [exportedPendingByClassroom, setExportedPendingByClassroom] = useState<
      Record<string, string>
    >({}),
    [quarantined, setQuarantined] = useState<QuarantinedSegment[]>([]),
    [pausedClassrooms, setPausedClassrooms] = useState<string[]>([]),
    [reauthenticating, setReauthenticating] = useState(false),
    [translationPending, setTranslationPending] = useState(0),
    [draftPending, setDraftPending] = useState(0),
    [refining, setRefining] = useState(false),
    [refiningSegmentIds, setRefiningSegmentIds] = useState<ReadonlySet<string>>(
      () => new Set(),
    ),
    [streamCharacters, setStreamCharacters] = useState(0),
    [thinkingActive, setThinkingActive] = useState(false),
    [devices, setDevices] = useState<MediaDeviceInfo[]>([]),
    [capturePaused, setCapturePaused] = useState(false),
    [captureAlert, setCaptureAlert] = useState<CaptureAlert | null>(null),
    [audioStorageWarning, setAudioStorageWarning] = useState(""),
    [importing, setImporting] = useState(false),
    [demoSpeakerLabels, setDemoSpeakerLabels] = useState<SpeakerLabels>(
      EMPTY_SPEAKER_LABELS,
    );
  const currentRef = useRef<Classroom | null>(null),
    settingsRef = useRef(settings),
    segmentsRef = useRef<Segment[]>([]),
    analysesRef = useRef<Analysis[]>([]),
    statusRef = useRef<
      "idle" | "connecting" | "live" | "reconnecting" | "stopping"
    >("idle"),
    recorder = useRef<GeminiFailoverController | null>(null),
    audioRecorderRef = useRef<LiveAudioRecorder | null>(null),
    audioStopPromiseRef = useRef<Promise<void> | null>(null),
    started = useRef(0),
    offset = useRef(0),
    elapsedRef = useRef(0),
    levelRef = useRef(0),
    levelListeners = useRef(new Set<() => void>()),
    loading = useRef(0),
    loadAbort = useRef<AbortController | null>(null),
    exportAbortRef = useRef<AbortController | null>(null),
    queue = useRef(new Map<string, QueuedSegmentItem>()),
    journalRef = useRef<SegmentJournal | null>(null),
    quarantinedRef = useRef<QuarantinedSegment[]>([]),
    nextVersionRef = useRef(0),
    nextSeqRef = useRef(0),
    flushing = useRef<Promise<boolean> | null>(null),
    pausedClassroomsRef = useRef(new Set<string>()),
    exportedPendingByClassroomRef = useRef<Record<string, string>>({}),
    semantic = useRef<FastTranslator | null>(null),
    semanticId = useRef(""),
    pendingRef = useRef(0),
    demoRef = useRef(false),
    cancellingConnectRef = useRef(false),
    connectAbortRef = useRef<AbortController | null>(null),
    startRunRef = useRef(0),
    previousElapsedRef = useRef(0),
    capturePausedRef = useRef(false),
    activeDeviceIdRef = useRef(""),
    segmentsRevisionKnownRef = useRef(true),
    segmentEditRevisionRef = useRef(new Map<string, number>()),
    draftEnqueueRevisionRef = useRef(new Map<string, number>()),
    explicitRetrySegmentKeysRef = useRef(new Set<string>()),
    pendingEditCancelledDraftRef = useRef(
      new Map<string, { translator: FastTranslator; revision: number }>(),
    ),
    pendingEditPinsRef = useRef(
      new Map<string, { translator: FastTranslator; revision: number }>(),
    ),
    speakerAssignSeqRef = useRef(0),
    speakerAssignTokenBySegRef = useRef(new Map<string, number>()),
    confirmedSpeakerBySegRef = useRef(new Map<string, string | null>()),
    inFlightSpeakerTargetsRef = useRef(new Set<string>()),
    speakerJournalWriteKeysRef = useRef(new Map<string, number>()),
    pendingSpeakerAssignmentsRef = useRef(
      new Map<string, PendingSpeakerEntry>(),
    ),
    speakerPatchInFlightRef = useRef(new Set<Promise<boolean>>()),
    flushPendingSpeakerAssignmentsRef = useRef<
      (classroomId?: string) => Promise<boolean>
    >(async () => true),
    bookmarkToggleSeqRef = useRef(0),
    bookmarkToggleTokenBySegRef = useRef(new Map<string, number>()),
    confirmedBookmarkBySegRef = useRef(new Map<string, boolean>()),
    inFlightBookmarkTargetsRef = useRef(new Set<string>()),
    bookmarkJournalWriteKeysRef = useRef(new Map<string, number>()),
    pendingBookmarkTogglesRef = useRef(
      new Map<string, PendingBookmarkEntry>(),
    ),
    bookmarkPatchInFlightRef = useRef(new Set<Promise<boolean>>()),
    flushPendingBookmarkTogglesRef = useRef<
      (classroomId?: string) => Promise<boolean>
    >(async () => true),
    autoRebindCountRef = useRef(0),
    rebindingRef = useRef(false),
    stopPromiseRef = useRef<Promise<void> | null>(null),
    importingRef = useRef(false),
    importGenerationRef = useRef(0),
    importAbortRef = useRef<AbortController | null>(null);
  const [exportController] = useState(
    () =>
      new ClassroomExportController({
        getActiveClassroomId: () =>
          demoRef.current ? null : (currentRef.current?.id ?? null),
      }),
  );
  const exportState = useSyncExternalStore(
    exportController.subscribe,
    exportController.getSnapshot,
    exportController.getSnapshot,
  );
  const exporting = exportState.exporting;
  const exportError = exportState.error;
  const keyPool = useRef<{
    signature: string;
    pool: TranslationKeyPool;
  } | null>(null);
  const persistSettings = useCallback(
    (value: Settings) => saveConnectionSettings(localStorage, value),
    [],
  );
  function setSettings(value: Settings) {
    persistSettings(value);
    settingsRef.current = value;
    setSettingsState(value);
    if (value.mode === "chunks") {
      recorder.current?.cancelProbes();
    }
  }
  function clearSettings() {
    clearConnectionSettings(localStorage);
    const reset = { ...initialSettings, translationKeys: [] };
    settingsRef.current = reset;
    setSettingsState(reset);
    return reset;
  }
  const poolFor = useCallback((config: Settings) => {
    const keys = translationKeys(config);
    const signature = JSON.stringify([
      config.translationUrl,
      config.translationProtocol,
      keys,
      config.translationConcurrency,
    ]);
    if (keyPool.current?.signature !== signature) {
      keyPool.current?.pool.dispose?.();
      keyPool.current = {
        signature,
        pool: new TranslationKeyPool(keys, config.translationConcurrency),
      };
    }
    return keyPool.current.pool;
  }, []);
  const publishLevel = useCallback((next: number) => {
    if (levelRef.current === next) return;
    levelRef.current = next;
    for (const listener of levelListeners.current) listener();
  }, []);
  const subscribeLevel = useCallback((listener: () => void) => {
    levelListeners.current.add(listener);
    return () => {
      levelListeners.current.delete(listener);
    };
  }, []);
  const getLevel = useCallback(() => levelRef.current, []);
  const setElapsedBoundary = useCallback((ms: number) => {
    started.current = 0;
    offset.current = ms;
    elapsedRef.current = ms;
    setElapsedBase(ms);
    setRecordingStartedAt(0);
  }, []);
  const finalizeElapsed = useCallback(() => {
    if (!started.current) return;
    const total = Math.max(
      elapsedRef.current,
      Math.round(
        offset.current + Math.max(0, performance.now() - started.current),
      ),
    );
    started.current = 0;
    offset.current = total;
    elapsedRef.current = total;
    setElapsedBase(total);
    setRecordingStartedAt(0);
  }, []);
  const getCurrentElapsedMs = useCallback(() => {
    if (!started.current) return elapsedRef.current;
    return Math.max(
      elapsedRef.current,
      Math.round(
        offset.current + Math.max(0, performance.now() - started.current),
      ),
    );
  }, []);
  const stopAudioRecorder = useCallback((target: LiveAudioRecorder | null) => {
    if (!target) {
      return audioStopPromiseRef.current ?? Promise.resolve();
    }
    if (audioRecorderRef.current === target) {
      audioRecorderRef.current = null;
    }
    const prev = audioStopPromiseRef.current;
    const stopTask = target.stop().catch(() => undefined);
    const run = (
      prev
        ? Promise.allSettled([prev, stopTask]).then(() => undefined)
        : stopTask
    ).finally(() => {
      if (audioStopPromiseRef.current === run) {
        audioStopPromiseRef.current = null;
      }
    });
    audioStopPromiseRef.current = run;
    return run;
  }, []);
  const pauseCaptureTimer = useCallback(() => {
    if (capturePausedRef.current) return;
    capturePausedRef.current = true;
    finalizeElapsed();
    audioRecorderRef.current?.pause(elapsedRef.current);
    setCapturePaused(true);
  }, [finalizeElapsed]);
  const resumeCaptureTimer = useCallback(() => {
    if (!capturePausedRef.current) return;
    capturePausedRef.current = false;
    const resumedAt = performance.now();
    started.current = resumedAt;
    setRecordingStartedAt(resumedAt);
    audioRecorderRef.current?.resume(elapsedRef.current);
    setCapturePaused(false);
  }, []);
  const clearCaptureHealth = useCallback(() => {
    capturePausedRef.current = false;
    activeDeviceIdRef.current = "";
    autoRebindCountRef.current = 0;
    rebindingRef.current = false;
    setCapturePaused(false);
    setCaptureAlert(null);
  }, []);
  const handleCaptureHealth = useCallback(
    (event: CaptureHealthEvent) => {
      if (event.state === "stalled") {
        pauseCaptureTimer();
        publishLevel(0);
        setCaptureAlert({
          kind: "stalled",
          reason: event.reason,
          message: event.message,
          needsUserGesture: event.needsUserGesture,
        });
      } else if (event.state === "recovered") {
        resumeCaptureTimer();
        autoRebindCountRef.current = 0;
        setCaptureAlert(null);
      } else if (event.state === "fallback") {
        activeDeviceIdRef.current = "";
        setCaptureAlert({
          kind: "fallback",
          source: "mic",
          reason: event.reason,
          message: event.message,
          needsUserGesture: false,
        });
      }
    },
    [pauseCaptureTimer, publishLevel, resumeCaptureTimer],
  );
  useEffect(() => {
    settingsRef.current = settings;
  }, [settings]);
  const updateStatus = useCallback(
    (next: "idle" | "connecting" | "live" | "reconnecting" | "stopping") => {
      statusRef.current = next;
      setStatus(next);
    },
    [],
  );
  useEffect(() => {
    statusRef.current = status;
  }, [status]);
  const applyAnalyses = useCallback((next: Analysis[]) => {
    if (!analysesChanged(analysesRef.current, next)) return;
    analysesRef.current = next;
    setAnalyses(next);
  }, []);
  const advanceLocalSegmentsRevision = useCallback(
    (classroomId: string, returnedRevision: number | undefined) => {
      const active = currentRef.current;
      if (!active || active.id !== classroomId) return;
      const local = active.segments_revision ?? 0;
      const next = nextLocalSegmentsRevision(local, returnedRevision);
      if (next === local) return;
      const merged: Classroom = {
        ...active,
        segments_revision: next,
      };
      currentRef.current = merged;
      setCurrent(merged);
    },
    [],
  );
  const isBatchReflectedInSnapshot = useCallback(
    (
      classroomId: string,
      batchSegments: readonly PersistedSegment[],
      batchItems?: readonly QueuedSegmentItem[],
    ) => {
      if (currentRef.current?.id !== classroomId) return false;
      const byId = new Map<string, Segment>();
      for (const row of segmentsRef.current) {
        byId.set(row.id, row);
      }
      for (let i = 0; i < batchSegments.length; i++) {
        const sent = batchSegments[i];
        const local = byId.get(sent.id);
        if (!local) return false;
        const normalizedLocal = normalizeSegmentForSave(local);
        if (persistedSegmentsEqual(normalizedLocal, sent)) continue;
        const item = batchItems?.[i];
        if (item) {
          if (
            persistedSegmentsEqual(
              normalizedLocal,
              normalizeSegmentForSave(item.segment),
            )
          ) {
            continue;
          }
          const queued = queue.current.get(sent.id);
          if (
            queued &&
            queued.classroomId === classroomId &&
            queued.version > item.version
          ) {
            continue;
          }
        }
        return false;
      }
      return true;
    },
    [],
  );
  const speakerLabelQueueRef = useRef<SpeakerLabelRenameQueue | null>(null);
  const notesAutosave = useNotesAutosave({
    onSaved: (saved) => {
      if (currentRef.current?.id === saved.id) {
        const active = currentRef.current;
        const hasPendingSpeakers = Boolean(
          speakerLabelQueueRef.current?.hasPending(saved.id),
        );
        const merged = mergeClassroomPreservingSpeakers(
          active,
          saved,
          hasPendingSpeakers,
        );
        currentRef.current = merged;
        setCurrent(merged);
        if (!hasPendingSpeakers) {
          speakerLabelQueueRef.current?.syncClassroom(saved);
        }
      }
    },
    onConflictLoaded: (latest) => {
      if (currentRef.current?.id === latest.classroom.id) {
        const active = currentRef.current;
        const hasPendingSpeakers = Boolean(
          speakerLabelQueueRef.current?.hasPending(latest.classroom.id),
        );
        const merged = mergeClassroomPreservingSpeakers(
          active,
          latest.classroom,
          hasPendingSpeakers,
        );
        currentRef.current = merged;
        setCurrent(merged);
        if (!hasPendingSpeakers) {
          speakerLabelQueueRef.current?.syncClassroom(latest.classroom);
        }
        applyAnalyses(latest.analyses);
      }
    },
  });
  const {
    draft: notes,
    dirty,
    saveState: notesSaveState,
    localDraftState: notesLocalDraftState,
    error: notesError,
    errorInfo: notesErrorInfo,
    conflict: notesConflict,
    setDraft: setNotes,
    saveNow: saveNotes,
    flush: flushNotes,
    discard: discardNotes,
    loadClassroom: loadNotesForClassroom,
    syncFromServer: syncNotesFromServer,
    hasPendingWork: hasPendingNotes,
    retryPending: retryPendingNotes,
  } = notesAutosave;
  const journalStorageState = useSyncExternalStore(
    localJournal.subscribe,
    localJournal.getStorageState,
    () => "unknown" as JournalStorageState,
  );
  function setDemo(value: boolean) {
    demoRef.current = value;
    setDemoState(value);
  }
  const error = errorInfo?.message ?? "";
  const setError = useCallback((value: string) => {
    setErrorInfo(value ? { message: value } : null);
  }, []);
  const report = useCallback(
    (e: unknown) => setErrorInfo(toRecoveryError(e)),
    [],
  );
  const updateSegments = useCallback((fn: (rows: Segment[]) => Segment[]) => {
    segmentsRef.current = fn(segmentsRef.current);
    setSegments(segmentsRef.current);
  }, []);
  const getJournal = useCallback(() => {
    if (!journalRef.current) {
      journalRef.current = createSegmentJournal();
    }
    return journalRef.current;
  }, []);
  const syncQuarantinedState = useCallback((next: QuarantinedSegment[]) => {
    quarantinedRef.current = next;
    setQuarantined(next);
  }, []);
  const syncQueueState = useCallback(() => {
    const counts: Record<string, number> = {};
    const versionsByClassroom = new Map<string, string[]>();
    const ids = new Set<string>();
    for (const item of queue.current.values()) {
      counts[item.classroomId] = (counts[item.classroomId] ?? 0) + 1;
      ids.add(`${item.classroomId}:${item.segment.id}`);
      const list = versionsByClassroom.get(item.classroomId);
      const token = `${item.segment.id}:${item.version}`;
      if (list) {
        list.push(token);
      } else {
        versionsByClassroom.set(item.classroomId, [token]);
      }
    }
    const signatures: Record<string, string> = {};
    for (const [classroomId, tokens] of versionsByClassroom.entries()) {
      signatures[classroomId] = tokens.sort().join("|");
    }
    setUnsaved(queue.current.size);
    setUnsavedByClassroom(counts);
    setPendingSignatureByClassroom(signatures);
    setQueuedSegmentIds(ids);
  }, []);
  const markPendingExported = useCallback(
    (classroomId: string, pending: readonly PendingJournalEntry[]) => {
      if (!pending.length) return;
      const signature = pending
        .map((item) => `${item.segment.id}:${item.version}`)
        .sort()
        .join("|");
      if (exportedPendingByClassroomRef.current[classroomId] === signature) {
        return;
      }
      const next = {
        ...exportedPendingByClassroomRef.current,
        [classroomId]: signature,
      };
      exportedPendingByClassroomRef.current = next;
      setExportedPendingByClassroom(next);
    },
    [],
  );
  const pauseClassroom = useCallback((classroomId: string) => {
    if (pausedClassroomsRef.current.has(classroomId)) return;
    pausedClassroomsRef.current.add(classroomId);
    setPausedClassrooms([...pausedClassroomsRef.current]);
  }, []);
  const unpauseClassroom = useCallback((classroomId: string) => {
    if (!pausedClassroomsRef.current.has(classroomId)) return;
    pausedClassroomsRef.current.delete(classroomId);
    setPausedClassrooms([...pausedClassroomsRef.current]);
  }, []);
  const unpauseAllClassrooms = useCallback(() => {
    if (!pausedClassroomsRef.current.size) return;
    pausedClassroomsRef.current.clear();
    setPausedClassrooms([]);
  }, []);
  const hydrateJournal = useCallback(async () => {
    const journal = getJournal();
    const [
      pendingRows,
      quarantinedRows,
      pendingSpeakerRows,
      pendingBookmarkRows,
    ] = await Promise.all([
      journal.listAllPending(),
      journal.listAllQuarantined(),
      journal.listAllPendingSpeakers(),
      journal.listAllPendingBookmarks(),
    ]);
    for (const entry of pendingRows) {
      if (entry.version > nextVersionRef.current) {
        nextVersionRef.current = entry.version;
      }
      if (entry.seq > nextSeqRef.current) {
        nextSeqRef.current = entry.seq;
      }
      const existing = queue.current.get(entry.segment.id);
      if (!existing || existing.version < entry.version) {
        queue.current.set(entry.segment.id, {
          classroomId: entry.classroomId,
          segment: normalizeSegmentForSave(entry.segment),
          version: entry.version,
          seq: entry.seq,
        });
      }
    }
    for (const entry of pendingSpeakerRows) {
      if (entry.token > speakerAssignSeqRef.current) {
        speakerAssignSeqRef.current = entry.token;
      }
      const existing = pendingSpeakerAssignmentsRef.current.get(entry.key);
      if (!existing || existing.token < entry.token) {
        pendingSpeakerAssignmentsRef.current.set(entry.key, entry);
      }
      const ids = entry.targetIds.includes(entry.anchorId)
        ? entry.targetIds
        : [entry.anchorId, ...entry.targetIds];
      for (const segId of ids) {
        const segKey = `${entry.classroomId}:${segId}`;
        const prevToken = speakerAssignTokenBySegRef.current.get(segKey) ?? 0;
        if (entry.token > prevToken) {
          speakerAssignTokenBySegRef.current.set(segKey, entry.token);
        }
      }
    }
    for (const entry of pendingBookmarkRows) {
      if (entry.token > bookmarkToggleSeqRef.current) {
        bookmarkToggleSeqRef.current = entry.token;
      }
      const existing = pendingBookmarkTogglesRef.current.get(entry.key);
      if (!existing || existing.token < entry.token) {
        pendingBookmarkTogglesRef.current.set(entry.key, entry);
      }
      const ids = entry.targetIds.includes(entry.anchorId)
        ? entry.targetIds
        : [entry.anchorId, ...entry.targetIds];
      for (const segId of ids) {
        const segKey = `${entry.classroomId}:${segId}`;
        const prevToken = bookmarkToggleTokenBySegRef.current.get(segKey) ?? 0;
        if (entry.token > prevToken) {
          bookmarkToggleTokenBySegRef.current.set(segKey, entry.token);
        }
      }
    }
    syncQueueState();
    syncQuarantinedState(quarantinedRows);
  }, [getJournal, syncQuarantinedState, syncQueueState]);
  const pendingSpeakersForClassroom = useCallback(
    (classroomId: string): PendingSpeakerEntry[] =>
      [...pendingSpeakerAssignmentsRef.current.values()].filter(
        (item) => item.classroomId === classroomId,
      ),
    [],
  );
  const pendingBookmarksForClassroom = useCallback(
    (classroomId: string): PendingBookmarkEntry[] =>
      [...pendingBookmarkTogglesRef.current.values()].filter(
        (item) => item.classroomId === classroomId,
      ),
    [],
  );
  const pendingForClassroom = useCallback(
    (classroomId: string): PendingJournalEntry[] =>
      [...queue.current.values()]
        .filter((item) => item.classroomId === classroomId)
        .map((item) => ({
          key: journalKey(item.classroomId, item.segment.id),
          classroomId: item.classroomId,
          segment: item.segment,
          version: item.version,
          seq: item.seq,
          updatedAt: 0,
        })),
    [],
  );
  const pruneSupersededPending = useCallback(
    (
      classroomId: string,
      serverSegments: Segment[],
      pending: PendingJournalEntry[],
      retiredSegmentIds?: readonly string[],
    ) => {
      const superseded = findSupersededPendingEntries(
        serverSegments,
        pending,
        retiredSegmentIds,
      );
      if (!superseded.length) return;
      const journal = getJournal();
      let removed = false;
      for (const entry of superseded) {
        const queued = queue.current.get(entry.segment.id);
        if (
          queued &&
          queued.classroomId === classroomId &&
          queued.version === entry.version
        ) {
          queue.current.delete(entry.segment.id);
          removed = true;
        }
        void journal
          .ackPending(classroomId, entry.segment.id, entry.version)
          .catch(() => undefined);
      }
      if (removed) {
        syncQueueState();
      }
    },
    [getJournal, syncQueueState],
  );
  const cancelPendingExports = useCallback(() => {
    exportAbortRef.current?.abort();
    exportAbortRef.current = null;
    exportController.setScope(null);
  }, [exportController]);
  const applyClassroomData = useCallback(
    (data: ClassroomData) => {
      cancelPendingExports();
      currentRef.current = data.classroom;
      setCurrent(data.classroom);
      exportController.setScope(data.classroom.id);
      const pending = pendingForClassroom(data.classroom.id);
      pruneSupersededPending(
        data.classroom.id,
        data.segments,
        pending,
        data.retired_segment_ids,
      );
      const mergedBase = mergePendingSegments(
        applyReloadTranslationErrors(data.segments),
        pending,
        data.retired_segment_ids,
      );
      const pendingSpeakers = pendingSpeakersForClassroom(data.classroom.id);
      if (pendingSpeakers.length) {
        const targetedIds = new Set<string>();
        for (const entry of pendingSpeakers) {
          targetedIds.add(entry.anchorId);
          for (const targetId of entry.targetIds) {
            targetedIds.add(targetId);
          }
        }
        for (const row of mergedBase) {
          if (!targetedIds.has(row.id)) continue;
          const segKey = `${data.classroom.id}:${row.id}`;
          if (!confirmedSpeakerBySegRef.current.has(segKey)) {
            confirmedSpeakerBySegRef.current.set(
              segKey,
              row.speaker?.trim() || null,
            );
          }
        }
      }
      const pendingBookmarks = pendingBookmarksForClassroom(data.classroom.id);
      if (pendingBookmarks.length) {
        const targetedIds = new Set<string>();
        for (const entry of pendingBookmarks) {
          targetedIds.add(entry.anchorId);
          for (const targetId of entry.targetIds) {
            targetedIds.add(targetId);
          }
        }
        for (const row of mergedBase) {
          if (!targetedIds.has(row.id)) continue;
          const segKey = `${data.classroom.id}:${row.id}`;
          if (!confirmedBookmarkBySegRef.current.has(segKey)) {
            confirmedBookmarkBySegRef.current.set(
              segKey,
              Boolean(row.bookmarked),
            );
          }
        }
      }
      const withSpeakers = applyPendingSpeakerEdits(mergedBase, pendingSpeakers);
      const merged = applyPendingBookmarkEdits(withSpeakers, pendingBookmarks);
      updateSegments(() => merged);
      loadNotesForClassroom(data.classroom);
      applyAnalyses(data.analyses);
      setElapsedBoundary(maxSegmentOffset(merged));
    },
    [
      applyAnalyses,
      cancelPendingExports,
      exportController,
      loadNotesForClassroom,
      pendingBookmarksForClassroom,
      pendingForClassroom,
      pendingSpeakersForClassroom,
      pruneSupersededPending,
      setElapsedBoundary,
      updateSegments,
    ],
  );
  const enqueue = useCallback(
    (classroomId: string, segment: Segment) => {
      const normalized = normalizeSegmentForSave({
        id: segment.id,
        english: segment.english,
        chinese: segment.chinese,
        offset_ms: segment.offset_ms,
        translation_group: segment.translation_group,
        ...(segment.speaker ? { speaker: segment.speaker } : {}),
        explicit_retry: segment.explicit_retry,
      });
      const version = ++nextVersionRef.current;
      const existing = queue.current.get(normalized.id);
      const sameClassroom = existing?.classroomId === classroomId;
      const seq = sameClassroom ? existing.seq : ++nextSeqRef.current;
      if (existing && !sameClassroom) {
        queue.current.delete(normalized.id);
      }
      const key = journalKey(classroomId, normalized.id);
      queue.current.set(normalized.id, {
        classroomId,
        segment: normalized,
        version,
        seq,
      });
      if (quarantinedRef.current.some((item) => item.key === key)) {
        syncQuarantinedState(
          quarantinedRef.current.filter((item) => item.key !== key),
        );
        void getJournal()
          .deleteQuarantined(classroomId, normalized.id)
          .catch(() => undefined);
      }
      syncQueueState();
      void getJournal()
        .putPending({
          key,
          classroomId,
          segment: normalized,
          version,
          seq,
          updatedAt: Date.now(),
        })
        .catch(() => undefined);
    },
    [getJournal, syncQuarantinedState, syncQueueState],
  );
  const flush = useCallback(async () => {
    if (flushing.current) return flushing.current;
    if (!queue.current.size) return true;
    const hasUnpaused = [...queue.current.values()].some(
      (item) => !pausedClassroomsRef.current.has(item.classroomId),
    );
    if (!hasUnpaused) return false;
    const task = (async () => {
      try {
        const journal = getJournal();
        const result = await flushSegmentBatch({
          queue: queue.current,
          pausedClassrooms: pausedClassroomsRef.current,
          postBatch: async (classroomId, batchSegments, batchItems) => {
            const res = await api<SegmentWriteResponse>(
              "/api/classrooms/" + classroomId + "/segments",
              {
                method: "POST",
                body: JSON.stringify({ segments: batchSegments }),
              },
            );
            if (
              typeof res?.segments_revision === "number" &&
              (typeof res?.saved !== "number" ||
                res.saved >= batchSegments.length) &&
              isBatchReflectedInSnapshot(classroomId, batchSegments, batchItems)
            ) {
              advanceLocalSegmentsRevision(classroomId, res.segments_revision);
            } else if (currentRef.current?.id === classroomId) {
              segmentsRevisionKnownRef.current = false;
            }
          },
          onAck: async (item) => {
            try {
              await journal.ackPending(
                item.classroomId,
                item.segment.id,
                item.version,
              );
            } catch (error) {
              console.warn(
                "[use-classroom] Failed to acknowledge persisted segment in local journal:",
                error,
              );
            }
            if (queue.current.get(item.segment.id)?.version === item.version) {
              queue.current.delete(item.segment.id);
            }
            syncQueueState();
          },
          onAckBatch: async (items) => {
            if (!items.length) return;
            if (typeof journal.ackPendingBatch === "function") {
              try {
                await journal.ackPendingBatch(
                  items[0].classroomId,
                  items.map((item) => ({
                    segmentId: item.segment.id,
                    version: item.version,
                  })),
                );
              } catch (error) {
                console.warn(
                  "[use-classroom] Failed to acknowledge persisted segments in local journal:",
                  error,
                );
              }
            } else {
              for (const item of items) {
                try {
                  await journal.ackPending(
                    item.classroomId,
                    item.segment.id,
                    item.version,
                  );
                } catch (error) {
                  console.warn(
                    "[use-classroom] Failed to acknowledge persisted segment in local journal:",
                    error,
                  );
                }
              }
            }
            for (const item of items) {
              if (
                queue.current.get(item.segment.id)?.version === item.version
              ) {
                queue.current.delete(item.segment.id);
              }
            }
            syncQueueState();
          },
          onQuarantine: async (item, statusCode, reason) => {
            if (queue.current.get(item.segment.id)?.version !== item.version) {
              return "superseded";
            }
            const entry: QuarantinedSegment = {
              key: journalKey(item.classroomId, item.segment.id),
              classroomId: item.classroomId,
              segment: item.segment,
              status: statusCode,
              reason,
              quarantinedAt: Date.now(),
            };
            const moved = await journal.quarantinePending(entry, item.version);
            if (!moved) {
              if (
                queue.current.get(item.segment.id)?.version !== item.version
              ) {
                return "superseded";
              }
              return false;
            }
            if (queue.current.get(item.segment.id)?.version === item.version) {
              queue.current.delete(item.segment.id);
            }
            const nextQuarantined = [
              ...quarantinedRef.current.filter((q) => q.key !== entry.key),
              entry,
            ];
            syncQuarantinedState(nextQuarantined);
            syncQueueState();
            return true;
          },
        });
        if (pendingSpeakerAssignmentsRef.current.size > 0) {
          void flushPendingSpeakerAssignmentsRef.current();
        }
        if (pendingBookmarkTogglesRef.current.size > 0) {
          void flushPendingBookmarkTogglesRef.current();
        }
        if (result.deferredClassrooms?.length) {
          for (const deferredId of result.deferredClassrooms) {
            pauseClassroom(deferredId);
          }
        }
        if (result.pauseSync) {
          if (result.classroomId) {
            pauseClassroom(result.classroomId);
          }
          const base = toRecoveryError(result.error, "保存失败。");
          setErrorInfo({
            ...base,
            message:
              base.message +
              " 该课堂自动保存已暂停，内容仍保留在页面。请导出课堂备份，处理问题后点击重试同步。",
          });
          return false;
        }
        if (result.quarantinedCount > 0) {
          if (result.quarantined404Count) {
            setError(
              `有 ${result.quarantined404Count} 段内容因对应课堂已删除或移入回收站，已移入本地隔离区，其余课堂已继续自动保存。可导出备份、移除，或在回收站恢复课堂后点击重试。`,
            );
          } else {
            setError(
              `有 ${result.quarantinedCount} 段内容因格式校验未通过已移入隔离区，其余内容已继续自动保存。可导出课堂备份或点击重试同步。`,
            );
          }
        }
        if (!result.ok && result.error) {
          report(result.error);
        }
        return result.ok;
      } catch (e) {
        report(e);
        return false;
      } finally {
        flushing.current = null;
      }
    })();
    flushing.current = task;
    return task;
  }, [
    advanceLocalSegmentsRevision,
    getJournal,
    isBatchReflectedInSnapshot,
    pauseClassroom,
    report,
    setError,
    syncQuarantinedState,
    syncQueueState,
  ]);
  const drainAllSaves = useCallback(async () => {
    const ok = await drainSaves(
      () => queue.current,
      flush,
      () => !!flushing.current,
    );
    const speakersOk = await flushPendingSpeakerAssignmentsRef.current();
    const bookmarksOk = await flushPendingBookmarkTogglesRef.current();
    return (
      ok &&
      speakersOk &&
      bookmarksOk &&
      pendingSpeakerAssignmentsRef.current.size === 0 &&
      speakerPatchInFlightRef.current.size === 0 &&
      pendingBookmarkTogglesRef.current.size === 0 &&
      bookmarkPatchInFlightRef.current.size === 0
    );
  }, [flush]);
  const collectAffectedEditIds = useCallback(
    (anchorId: string, clearedIds?: readonly string[]) => {
      const affected = new Set<string>([anchorId]);
      if (clearedIds) {
        for (const id of clearedIds) affected.add(id);
      }
      const anchor = segmentsRef.current.find((row) => row.id === anchorId);
      if (anchor?.translation_group?.length) {
        for (const memberId of anchor.translation_group) {
          affected.add(memberId);
        }
      }
      return [...affected];
    },
    [],
  );
  const markSegmentEdited = useCallback(
    (
      classroomId: string,
      anchorId: string,
      clearedIds?: readonly string[],
      options?: { commit?: boolean },
    ) => {
      const affected = collectAffectedEditIds(anchorId, clearedIds);
      const translator =
        semantic.current && semanticId.current === classroomId
          ? semantic.current
          : null;
      const newlyPinnedSet = new Set<string>();
      if (translator && !options?.commit) {
        for (const segId of affected) {
          if (!translator.isPinned?.(segId)) {
            newlyPinnedSet.add(segId);
          }
        }
      }
      const nextRevisions = new Map<string, number>();
      for (const segId of affected) {
        const key = `${classroomId}:${segId}`;
        const nextRev = (segmentEditRevisionRef.current.get(key) ?? 0) + 1;
        segmentEditRevisionRef.current.set(key, nextRev);
        nextRevisions.set(segId, nextRev);
        explicitRetrySegmentKeysRef.current.delete(key);
      }
      let cancelledNow = false;
      if (translator) {
        const hadAnchorPending = Boolean(translator.has?.(anchorId));
        const invalidated = translator.invalidate?.(affected);
        cancelledNow = Array.isArray(invalidated)
          ? invalidated.includes(anchorId)
          : hadAnchorPending;
      }
      if (options?.commit) {
        for (const segId of affected) {
          const key = `${classroomId}:${segId}`;
          pendingEditPinsRef.current.delete(key);
          pendingEditCancelledDraftRef.current.delete(key);
        }
        return cancelledNow;
      }
      if (translator) {
        for (const segId of affected) {
          const key = `${classroomId}:${segId}`;
          const nextRev = nextRevisions.get(segId) ?? 0;
          const prevPin = pendingEditPinsRef.current.get(key);
          if (newlyPinnedSet.has(segId) || prevPin?.translator === translator) {
            pendingEditPinsRef.current.set(key, {
              translator,
              revision: nextRev,
            });
          }
        }
        const anchorKey = `${classroomId}:${anchorId}`;
        const prevCancelled =
          pendingEditCancelledDraftRef.current.get(anchorKey);
        const inheritedCancelled =
          prevCancelled !== undefined &&
          prevCancelled.translator === translator;
        if (cancelledNow || inheritedCancelled) {
          pendingEditCancelledDraftRef.current.set(anchorKey, {
            translator,
            revision: nextRevisions.get(anchorId) ?? 0,
          });
          return true;
        }
      }
      return cancelledNow;
    },
    [collectAffectedEditIds],
  );
  const appendForTranslation = useCallback(
    (
      translator: FastTranslator,
      classroomId: string,
      fragment: { id: string; text: string; speaker?: string | null },
      options?: { explicitRetry?: boolean },
    ) => {
      const key = `${classroomId}:${fragment.id}`;
      draftEnqueueRevisionRef.current.set(
        key,
        segmentEditRevisionRef.current.get(key) ?? 0,
      );
      pendingEditCancelledDraftRef.current.delete(key);
      pendingEditPinsRef.current.delete(key);
      if (options?.explicitRetry) {
        explicitRetrySegmentKeysRef.current.add(key);
      } else {
        explicitRetrySegmentKeysRef.current.delete(key);
      }
      translator.append(fragment);
    },
    [],
  );
  const semanticFor = useCallback(
    (id: string) => {
      if (semantic.current && semanticId.current === id)
        return semantic.current;
      semantic.current?.dispose();
      semanticId.current = id;
      const { translate, refine } = createTranslationCallbacks({
        classroomId: id,
        getConfig: () => ({ ...settingsRef.current }),
        getPool: (config) => poolFor(config),
        getSignal: () =>
          importingRef.current ? importAbortRef.current?.signal : undefined,
        onProgress: (event) => {
          if (currentRef.current?.id !== id) return;
          setThinkingActive(event.thinking);
          if (event.characters)
            setStreamCharacters((n) => n + event.characters);
        },
      });
      semantic.current = new FastTranslator({
        concurrency: () => poolFor(settingsRef.current).concurrency,
        snapshot: () => segmentsRef.current,
        glossary: () => settingsRef.current.customVocabulary,
        translate,
        refine,
        onDraft: (fragment, translation) => {
          if (currentRef.current?.id !== id) return;
          const editKey = `${id}:${fragment.id}`;
          if (
            (draftEnqueueRevisionRef.current.get(editKey) ?? 0) !==
            (segmentEditRevisionRef.current.get(editKey) ?? 0)
          ) {
            return;
          }
          if (collectRefinedSegmentIds(segmentsRef.current).has(fragment.id)) {
            return;
          }
          let anchor: Segment | undefined;
          updateSegments((rows) =>
            rows.map((s) => {
              if (s.id === fragment.id) {
                anchor = {
                  ...s,
                  chinese: translation,
                  translation_group: [],
                  translationError: false,
                  refinementError: false,
                };
                return anchor;
              }
              return s;
            }),
          );
          if (anchor) {
            const explicitRetry =
              explicitRetrySegmentKeysRef.current.delete(editKey);
            enqueue(
              id,
              explicitRetry ? { ...anchor, explicit_retry: true } : anchor,
            );
            void flush();
          }
        },
        onRefined: async (window, groups) => {
          const translator = semantic.current;
          const windowIds = window.expected.map((r) => r.id);
          if (
            currentRef.current?.id !== id ||
            translator?.hasInvalidatedDuringRefine?.(windowIds) ||
            !snapshotMatches(segmentsRef.current, window.expected)
          )
            return false;
          const included = new Set(windowIds);
          // Wait for initial translations to be saved; never re-upload stale prior groups.
          if (
            !(await drainSaves(
              () => queue.current,
              flush,
              () => !!flushing.current,
              included,
            ))
          )
            throw new Error("初译尚未保存，保留现有译文，请先重试同步。");
          if (
            currentRef.current?.id !== id ||
            translator?.hasInvalidatedDuringRefine?.(windowIds) ||
            !snapshotMatches(segmentsRef.current, window.expected)
          )
            return false;
          let res: SegmentWriteResponse;
          try {
            res = await api<SegmentWriteResponse>(
              "/api/classrooms/" + id + "/refine",
              {
                method: "POST",
                body: JSON.stringify({ expected: window.expected, groups }),
              },
            );
          } catch (err) {
            const status = (err as { status?: number } | null | undefined)
              ?.status;
            if (
              status === 409 &&
              (currentRef.current?.id !== id ||
                translator?.hasInvalidatedDuringRefine?.(windowIds) ||
                !snapshotMatches(segmentsRef.current, window.expected))
            ) {
              if (currentRef.current?.id === id) {
                segmentsRevisionKnownRef.current = false;
              }
              return false;
            }
            throw err;
          }
          if (
            currentRef.current?.id !== id ||
            translator?.hasInvalidatedDuringRefine?.(windowIds) ||
            !snapshotMatches(segmentsRef.current, window.expected)
          ) {
            if (currentRef.current?.id === id) {
              segmentsRevisionKnownRef.current = false;
            }
            return false;
          }
          updateSegments((rows) =>
            applyRefinement(rows, window.expected, groups),
          );
          if (typeof res?.segments_revision === "number") {
            advanceLocalSegmentsRevision(id, res.segments_revision);
          } else {
            segmentsRevisionKnownRef.current = false;
          }
          return true;
        },
        onPending: (count, polishing) => {
          pendingRef.current = count + (polishing ? 1 : 0);
          setTranslationPending(pendingRef.current);
          setDraftPending(count);
          setRefining(polishing);
          const activeRefiningIds =
            semantic.current?.getRefiningIds?.() ?? new Set<string>();
          setRefiningSegmentIds((prev) => {
            if (
              prev.size === activeRefiningIds.size &&
              [...activeRefiningIds].every((segId) => prev.has(segId))
            ) {
              return prev;
            }
            return new Set(activeRefiningIds);
          });
          if (!pendingRef.current) setThinkingActive(false);
        },
        onError: (message, ids, stage) => {
          if (currentRef.current?.id !== id) return;
          if (importingRef.current && importAbortRef.current?.signal.aborted) {
            return;
          }
          const activeIds =
            stage === "draft"
              ? ids.filter((segId) => {
                  const editKey = `${id}:${segId}`;
                  return (
                    (draftEnqueueRevisionRef.current.get(editKey) ?? 0) ===
                    (segmentEditRevisionRef.current.get(editKey) ?? 0)
                  );
                })
              : ids;
          if (!activeIds.length) return;
          updateSegments((rows) =>
            rows.map((s) =>
              activeIds.includes(s.id)
                ? {
                    ...s,
                    ...(stage === "draft"
                      ? { translationError: true }
                      : { refinementError: true }),
                  }
                : s,
            ),
          );
          setError(
            message +
              (stage === "draft"
                ? " 原文仍保留，可重试翻译。"
                : " 初译仍保留，可重试整理译文。"),
          );
        },
      });
      return semantic.current;
    },
    [
      advanceLocalSegmentsRevision,
      enqueue,
      flush,
      poolFor,
      setError,
      updateSegments,
    ],
  );
  function resetSemantic() {
    semantic.current?.dispose();
    semantic.current = null;
    semanticId.current = "";
    draftEnqueueRevisionRef.current.clear();
    explicitRetrySegmentKeysRef.current.clear();
    pendingEditCancelledDraftRef.current.clear();
    pendingEditPinsRef.current.clear();
    keyPool.current?.pool.dispose?.();
    keyPool.current = null;
    pendingRef.current = 0;
    setTranslationPending(0);
    setDraftPending(0);
    setRefining(false);
    setRefiningSegmentIds((prev) => (prev.size === 0 ? prev : new Set()));
    setStreamCharacters(0);
    setThinkingActive(false);
  }
  useEffect(() => {
    const abort = new AbortController();
    void Promise.resolve().then(() => {
      if (abort.signal.aborted) return;
      try {
        const restored = readConnectionSettings(localStorage, initialSettings);
        settingsRef.current = restored;
        setSettingsState(restored);
      } catch {
        report(new Error("浏览器未允许读取已保存的连接设置。"));
      }
    });
    void (async () => {
      try {
        await hydrateJournal();
        if (abort.signal.aborted) return;
        const r = await api<{ classrooms: Classroom[] }>("/api/classrooms", {
          signal: abort.signal,
        });
        if (abort.signal.aborted) return;
        setClassrooms(r.classrooms);
        const id = new URL(location.href).searchParams.get("classroom");
        if (id) {
          const data = await readFullClassroom(id, abort.signal);
          if (abort.signal.aborted) return;
          applyClassroomData(data);
        }
        if (queue.current.size) void flush();
        if (pendingSpeakerAssignmentsRef.current.size > 0) {
          void flushPendingSpeakerAssignmentsRef.current();
        }
        if (pendingBookmarkTogglesRef.current.size > 0) {
          void flushPendingBookmarkTogglesRef.current();
        }
      } catch (e) {
        if (abort.signal.aborted) return;
        const id = new URL(location.href).searchParams.get("classroom");
        if (id) {
          const pending = pendingForClassroom(id);
          const pendingSpeakers = pendingSpeakersForClassroom(id);
          const pendingBookmarks = pendingBookmarksForClassroom(id);
          if (pending.length) {
            const merged = applyPendingBookmarkEdits(
              applyPendingSpeakerEdits(
                mergePendingSegments([], pending),
                pendingSpeakers,
              ),
              pendingBookmarks,
            );
            updateSegments(() => merged);
            setElapsedBoundary(maxSegmentOffset(merged));
          }
        }
        report(e);
      } finally {
        if (!abort.signal.aborted) setBusy(false);
      }
    })();
    const timer = setInterval(() => {
      void flush();
      void flushPendingSpeakerAssignmentsRef.current();
      void flushPendingBookmarkTogglesRef.current();
      void retryPendingNotes();
    }, 4000);
    const handleOnline = () => {
      void flush();
      void flushPendingSpeakerAssignmentsRef.current();
      void flushPendingBookmarkTogglesRef.current();
      void retryPendingNotes();
    };
    const unload = (e: BeforeUnloadEvent) => {
      if (
        queue.current.size ||
        pendingSpeakerAssignmentsRef.current.size ||
        speakerPatchInFlightRef.current.size ||
        pendingBookmarkTogglesRef.current.size ||
        bookmarkPatchInFlightRef.current.size ||
        hasPendingNotes() ||
        recorder.current ||
        importingRef.current ||
        pendingRef.current
      ) {
        e.preventDefault();
        e.returnValue = "";
      }
    };
    const startRun = startRunRef;
    window.addEventListener("online", handleOnline);
    window.addEventListener("beforeunload", unload);
    return () => {
      startRun.current++;
      abort.abort();
      loadAbort.current?.abort();
      exportAbortRef.current?.abort();
      exportAbortRef.current = null;
      exportController.setScope(null);
      connectAbortRef.current?.abort();
      importAbortRef.current?.abort();
      clearInterval(timer);
      window.removeEventListener("online", handleOnline);
      window.removeEventListener("beforeunload", unload);
      void recorder.current?.cleanup();
      void stopAudioRecorder(audioRecorderRef.current);
      semantic.current?.dispose();
      keyPool.current?.pool.dispose?.();
      keyPool.current = null;
      journalRef.current?.close();
    };
  }, [
    applyClassroomData,
    exportController,
    flush,
    hasPendingNotes,
    hydrateJournal,
    pendingBookmarksForClassroom,
    pendingForClassroom,
    pendingSpeakersForClassroom,
    report,
    retryPendingNotes,
    setElapsedBoundary,
    stopAudioRecorder,
    updateSegments,
  ]);
  const isIdleForSegmentSync = useCallback(
    () =>
      statusRef.current === "idle" &&
      !recorder.current &&
      !importingRef.current &&
      queue.current.size === 0 &&
      !flushing.current &&
      pendingSpeakerAssignmentsRef.current.size === 0 &&
      speakerPatchInFlightRef.current.size === 0 &&
      pendingBookmarkTogglesRef.current.size === 0 &&
      bookmarkPatchInFlightRef.current.size === 0 &&
      pendingRef.current === 0 &&
      !quarantinedRef.current.some(
        (q) => q.classroomId === currentRef.current?.id,
      ),
    [],
  );
  const reconcileClassroomMetadata = useCallback(
    (
      incoming: Classroom,
      options?: { syncSegmentsRevision?: boolean },
    ): boolean => {
      const active = currentRef.current;
      if (!active || active.id !== incoming.id) return false;
      const syncSegmentsRevision = Boolean(options?.syncSegmentsRevision);
      const hasPendingSpeakers = Boolean(
        speakerLabelQueueRef.current?.hasPending(incoming.id),
      );
      const notesChanged =
        !hasPendingNotes() &&
        hasNewerRevision(active.revision, incoming.revision);
      const speakerLabelsChanged = hasNewerRevision(
        active.speaker_labels_revision,
        incoming.speaker_labels_revision ?? 0,
      );
      if (!notesChanged && !speakerLabelsChanged && !syncSegmentsRevision) {
        return false;
      }
      const mergedBase = mergeClassroomPreservingSpeakers(
        active,
        incoming,
        hasPendingSpeakers,
        { preserveSegmentsRevision: !syncSegmentsRevision },
      );
      const merged: Classroom = notesChanged
        ? mergedBase
        : {
            ...active,
            ...(syncSegmentsRevision
              ? { segments_revision: mergedBase.segments_revision ?? 0 }
              : {}),
            speaker_labels: mergedBase.speaker_labels,
            speaker_labels_revision: mergedBase.speaker_labels_revision,
          };
      if (notesChanged) {
        syncNotesFromServer(merged);
      }
      currentRef.current = merged;
      setCurrent(merged);
      if (notesChanged || speakerLabelsChanged) {
        setClassrooms((rows) =>
          rows.map((row) =>
            row.id === incoming.id
              ? {
                  ...row,
                  ...(notesChanged
                    ? {
                        title: merged.title,
                        revision: merged.revision,
                      }
                    : {}),
                  speaker_labels: merged.speaker_labels,
                  speaker_labels_revision: merged.speaker_labels_revision,
                }
              : row,
          ),
        );
      }
      if (!hasPendingSpeakers) {
        speakerLabelQueueRef.current?.syncClassroom(incoming);
      }
      return true;
    },
    [hasPendingNotes, syncNotesFromServer],
  );
  const reconcileRefreshedSegments = useCallback(
    (
      classroomId: string,
      incomingSegments: Segment[],
      retiredSegmentIds?: string[],
      options?: { advanceElapsedWhenBusy?: boolean },
    ): { applied: boolean; segments: Segment[] } => {
      if (!isIdleForSegmentSync()) {
        if (options?.advanceElapsedWhenBusy && incomingSegments.length > 0) {
          elapsedRef.current = Math.max(
            elapsedRef.current,
            maxSegmentOffset(incomingSegments) + 1000,
          );
        }
        return { applied: false, segments: segmentsRef.current };
      }
      const pending = pendingForClassroom(classroomId);
      pruneSupersededPending(
        classroomId,
        incomingSegments,
        pending,
        retiredSegmentIds,
      );
      const mergedBase = mergePendingSegments(
        incomingSegments,
        pending,
        retiredSegmentIds,
      );
      const mergedWithSpeakers = applyPendingSpeakerEdits(
        mergedBase,
        pendingSpeakersForClassroom(classroomId),
      );
      const mergedSegments = applyPendingBookmarkEdits(
        mergedWithSpeakers,
        pendingBookmarksForClassroom(classroomId),
      );
      updateSegments(() => mergedSegments);
      return { applied: true, segments: mergedSegments };
    },
    [
      isIdleForSegmentSync,
      pendingBookmarksForClassroom,
      pendingForClassroom,
      pendingSpeakersForClassroom,
      pruneSupersededPending,
      updateSegments,
    ],
  );
  const currentId = current?.id;
  useEffect(() => {
    return subscribeAudioDeviceChanges((audioInputs) => {
      setDevices(audioInputs);
      const active = recorder.current;
      if (!active || rebindingRef.current) return;
      const activeId = activeDeviceIdRef.current || active.getActiveDeviceId();
      const noMic = audioInputs.length === 0;
      const activeMissing =
        Boolean(activeId) &&
        activeId !== "default" &&
        !audioInputs.some((d) => d.deviceId === activeId);
      if (!noMic && !activeMissing) return;
      pauseCaptureTimer();
      publishLevel(0);
      if (noMic) {
        setCaptureAlert({
          kind: "stalled",
          reason: "device-missing",
          message: "未检测到可用麦克风，请连接麦克风后点击“恢复采集”。",
          needsUserGesture: true,
        });
        return;
      }
      if (autoRebindCountRef.current >= 2) {
        setCaptureAlert({
          kind: "stalled",
          reason: "device-missing",
          message: "当前麦克风已断开，自动切换次数已达上限，请点击“恢复采集”。",
          needsUserGesture: true,
        });
        return;
      }
      autoRebindCountRef.current++;
      rebindingRef.current = true;
      setCaptureAlert({
        kind: "stalled",
        reason: "device-rebinding",
        message: "当前麦克风已断开，正在自动切换至系统默认麦克风…",
        needsUserGesture: false,
      });
      void active
        .rebindMic("")
        .then((rebound) => {
          if (recorder.current !== active) return;
          if (rebound) {
            activeDeviceIdRef.current = active.getActiveDeviceId();
            resumeCaptureTimer();
            setCaptureAlert({
              kind: "fallback",
              reason: "device-unavailable",
              message: "原麦克风已断开，已自动切换至系统默认麦克风。",
              needsUserGesture: false,
            });
          } else {
            setCaptureAlert({
              kind: "stalled",
              reason: "device-missing",
              message: "未能自动切换到默认麦克风，请点击“恢复采集”。",
              needsUserGesture: true,
            });
          }
        })
        .catch((e) => {
          if (recorder.current !== active) return;
          setCaptureAlert({
            kind: "stalled",
            reason: "device-missing",
            message:
              e instanceof Error && e.message
                ? e.message
                : "原麦克风已断开且切换默认麦克风失败，请点击“恢复采集”。",
            needsUserGesture: true,
          });
        })
        .finally(() => {
          rebindingRef.current = false;
        });
    });
  }, [pauseCaptureTimer, publishLevel, resumeCaptureTimer]);
  useEffect(() => {
    if (!currentId || demo) return;
    const id = currentId;
    return startClassroomPolling({
      intervalMs: 6000,
      poll: async (signal) => {
        const importGeneration = importGenerationRef.current;
        const known =
          currentRef.current?.id === id
            ? {
                revision: currentRef.current.revision,
                segmentsRevision: currentRef.current.segments_revision ?? 0,
                speakerLabelsRevision:
                  currentRef.current.speaker_labels_revision ?? 0,
                analysisCount: analysesRef.current.length,
                latestAnalysisId: analysesRef.current[0]?.id ?? "",
              }
            : undefined;
        const requestSignal =
          typeof AbortSignal.any === "function" &&
          typeof AbortSignal.timeout === "function"
            ? AbortSignal.any([signal, AbortSignal.timeout(55000)])
            : signal;
        const data = await api<ClassroomPollResponse>(
          buildClassroomPollPath(id, known),
          { signal: requestSignal },
        );
        if (
          signal.aborted ||
          currentRef.current?.id !== id ||
          demoRef.current ||
          importGenerationRef.current !== importGeneration ||
          isClassroomPollUnchanged(data)
        )
          return;
        applyAnalyses(data.analyses);
        const segmentsChanged = hasNewerRevision(
          currentRef.current?.segments_revision,
          data.classroom.segments_revision ?? 0,
        );
        reconcileClassroomMetadata(data.classroom, {
          syncSegmentsRevision: false,
        });
        if (segmentsChanged && isIdleForSegmentSync()) {
          const full = await readFullClassroom(id, requestSignal, {
            prefetchedMeta: {
              classroom: data.classroom,
              analyses: data.analyses,
              ...(data.retired_segment_ids !== undefined
                ? { retired_segment_ids: data.retired_segment_ids }
                : {}),
            },
          });
          if (
            signal.aborted ||
            currentRef.current?.id !== id ||
            demoRef.current ||
            importGenerationRef.current !== importGeneration
          )
            return;
          const segmentSync = reconcileRefreshedSegments(
            id,
            full.segments,
            full.retired_segment_ids,
          );
          if (!segmentSync.applied) return;
          applyAnalyses(full.analyses);
          setElapsedBoundary(
            clampSegmentOffset(
              Math.max(
                elapsedRef.current,
                maxSegmentOffset(segmentSync.segments),
              ),
            ),
          );
          reconcileClassroomMetadata(full.classroom, {
            syncSegmentsRevision: true,
          });
        }
      },
    });
  }, [
    applyAnalyses,
    currentId,
    demo,
    isIdleForSegmentSync,
    reconcileClassroomMetadata,
    reconcileRefreshedSegments,
    setElapsedBoundary,
  ]);
  function hasActiveClassroomBlockingPendingSaves(): boolean {
    const activeId = currentRef.current?.id;
    if (!activeId) return false;
    const tokens: string[] = [];
    for (const item of queue.current.values()) {
      if (item.classroomId === activeId) {
        tokens.push(`${item.segment.id}:${item.version}`);
      }
    }
    if (!tokens.length) return false;
    const activePendingSignature = tokens.sort().join("|");
    const activeSyncPaused = pausedClassroomsRef.current.has(activeId);
    const activeClassroomExported = Boolean(
      activePendingSignature &&
        exportedPendingByClassroomRef.current[activeId] ===
          activePendingSignature,
    );
    return !(activeSyncPaused && activeClassroomExported);
  }
  function hasActiveClassroomPendingSpeakerEdits(): boolean {
    const activeId = currentRef.current?.id;
    if (!activeId) return false;
    for (const entry of pendingSpeakerAssignmentsRef.current.values()) {
      if (entry.classroomId === activeId) return true;
    }
    const prefix = `${activeId}:`;
    for (const segKey of inFlightSpeakerTargetsRef.current) {
      if (segKey.startsWith(prefix)) return true;
    }
    return false;
  }
  function hasActiveClassroomPendingBookmarkEdits(): boolean {
    const activeId = currentRef.current?.id;
    if (!activeId) return false;
    for (const entry of pendingBookmarkTogglesRef.current.values()) {
      if (entry.classroomId === activeId) return true;
    }
    const prefix = `${activeId}:`;
    for (const segKey of inFlightBookmarkTargetsRef.current) {
      if (segKey.startsWith(prefix)) return true;
    }
    return false;
  }
  function hasClassroomTransitionBlocker(options?: {
    ignoreImporting?: boolean;
  }): boolean {
    return (
      statusRef.current !== "idle" ||
      status !== "idle" ||
      cancellingConnectRef.current ||
      (!options?.ignoreImporting && importingRef.current) ||
      hasActiveClassroomBlockingPendingSaves() ||
      hasActiveClassroomPendingSpeakerEdits() ||
      hasActiveClassroomPendingBookmarkEdits() ||
      pendingRef.current > 0 ||
      translationPending > 0
    );
  }
  async function loadClassroom(id: string): Promise<boolean> {
    if (hasClassroomTransitionBlocker()) {
      setError("请先停止听讲或等待导入、转写与翻译同步完成。");
      return false;
    }
    if (id === currentRef.current?.id && !demoRef.current) return true;
    if (!(await flushNotes())) {
      return false;
    }
    loadAbort.current?.abort();
    cancelPendingExports();
    const abort = new AbortController();
    loadAbort.current = abort;
    const version = ++loading.current;
    setBusy(true);
    setError("");
    try {
      const data = await readFullClassroom(id, abort.signal);
      if (abort.signal.aborted || version !== loading.current) return false;
      while (hasPendingNotes()) {
        if (!(await flushNotes())) {
          return false;
        }
        if (abort.signal.aborted || version !== loading.current) return false;
      }
      resetSemantic();
      applyClassroomData(data);
      setDemo(false);
      return true;
    } catch (e) {
      if (!abort.signal.aborted && version === loading.current) report(e);
      return false;
    } finally {
      if (version === loading.current) {
        if (loadAbort.current === abort) loadAbort.current = null;
        setBusy(false);
      }
    }
  }
  const prepareRename = useCallback(async (): Promise<number | null> => {
    const activeId = currentRef.current?.id;
    if (!activeId) return null;
    if (hasPendingNotes()) {
      await flushNotes();
    }
    return currentRef.current?.id === activeId
      ? currentRef.current.revision
      : null;
  }, [flushNotes, hasPendingNotes]);
  const applyRenamedClassroom = useCallback(
    (updated: Classroom) => {
      if (currentRef.current?.id === updated.id) {
        const merged: Classroom = {
          ...updated,
          segments_revision: currentRef.current.segments_revision ?? 0,
        };
        syncNotesFromServer(merged);
        currentRef.current = merged;
        setCurrent(merged);
        setClassrooms((prev) =>
          prev.map((item) => (item.id === merged.id ? merged : item)),
        );
        return;
      }
      setClassrooms((prev) =>
        prev.map((item) =>
          item.id === updated.id
            ? {
                ...updated,
                segments_revision:
                  item.segments_revision ?? updated.segments_revision ?? 0,
              }
            : item,
        ),
      );
    },
    [syncNotesFromServer],
  );
  async function newClassroom(title: string, folderId?: string | null) {
    if (hasClassroomTransitionBlocker())
      throw new Error("请先停止听讲或等待导入与同步完成。");
    if (!(await flushNotes()))
      throw new Error("当前课堂笔记尚未保存，请先重试保存或放弃更改后再新建课堂。");
    const row = await api<Classroom>("/api/classrooms", {
      method: "POST",
      body: JSON.stringify({
        title,
        ...(folderId ? { folder_id: folderId } : {}),
      }),
    });
    setClassrooms((c) => [row, ...c]);
    while (hasPendingNotes()) {
      if (!(await flushNotes())) {
        throw new Error(
          "当前课堂笔记尚未保存，请先重试保存或放弃更改后再切换到新建课堂。",
        );
      }
    }
    cancelPendingExports();
    currentRef.current = row;
    setDemo(false);
    exportController.setScope(row.id);
    resetSemantic();
    setCurrent(row);
    updateSegments(() => []);
    loadNotesForClassroom(row);
    applyAnalyses([]);
    setElapsedBoundary(0);
    return row;
  }
  async function start() {
    if (
      busy ||
      status !== "idle" ||
      importingRef.current ||
      cancellingConnectRef.current
    )
      return;
    const runId = ++startRunRef.current;
    cancellingConnectRef.current = false;
    clearCaptureHealth();
    setError("");
    setBusy(true);
    let previousElapsed = elapsedRef.current;
    previousElapsedRef.current = previousElapsed;
    let live: GeminiFailoverController | null = null;
    let liveAudioRecorder: LiveAudioRecorder | null = null;
    let reportedError = false;
    try {
      let c = currentRef.current;
      let fresh = false;
      if (!c || demoRef.current) {
        c = await newClassroom(
          "英语课堂 · " + new Date().toLocaleString("zh-CN"),
        );
        fresh = true;
        previousElapsed = 0;
        previousElapsedRef.current = 0;
      }
      if (startRunRef.current !== runId || cancellingConnectRef.current) return;
      const id = c.id;
      if (!fresh) {
        const refreshed = await refreshClassroomIfStale({
          classroom: c,
          segments: segmentsRef.current,
          analyses: analysesRef.current,
        });
        if (startRunRef.current !== runId || cancellingConnectRef.current)
          return;
        if (refreshed.changed && currentRef.current?.id === id) {
          applyAnalyses(refreshed.analyses);
          let segmentsApplied = false;
          if (refreshed.segmentsReloaded) {
            const segmentSync = reconcileRefreshedSegments(
              id,
              refreshed.segments,
              refreshed.retired_segment_ids,
              { advanceElapsedWhenBusy: true },
            );
            if (segmentSync.applied) {
              segmentsApplied = true;
              const syncedElapsed = clampSegmentOffset(
                Math.max(
                  previousElapsed,
                  maxSegmentOffset(segmentSync.segments),
                ),
              );
              previousElapsed = syncedElapsed;
              previousElapsedRef.current = syncedElapsed;
              elapsedRef.current = syncedElapsed;
            }
          }
          reconcileClassroomMetadata(refreshed.classroom, {
            syncSegmentsRevision: segmentsApplied,
          });
        }
      }
      while (audioStopPromiseRef.current) {
        await audioStopPromiseRef.current;
        if (startRunRef.current !== runId || cancellingConnectRef.current)
          return;
      }
      const connectAbort = new AbortController();
      connectAbortRef.current = connectAbort;
      const retainedAudioEndMs = !fresh
        ? await readRetainedAudioTimelineEndMs(id, {
            shouldCancel: () =>
              startRunRef.current !== runId || cancellingConnectRef.current,
            signal: connectAbort.signal,
          })
        : 0;
      if (startRunRef.current !== runId || cancellingConnectRef.current) return;
      const translator = semanticFor(id);
      // `elapsedRef.current` holds the previous session's end time for this classroom
      // (or the last segment offset right after loadClassroom / resume refresh).
      const resumeBase = Math.max(
        computeResumeBase(segmentsRef.current, elapsedRef.current, fresh),
        retainedAudioEndMs,
      );
      const startTime = performance.now();
      offset.current = resumeBase;
      started.current = startTime;
      elapsedRef.current = resumeBase;
      setElapsedBase(resumeBase);
      setRecordingStartedAt(startTime);
      let instanceStopped = false;
      liveAudioRecorder = settingsRef.current.retainLocalAudio
        ? new LiveAudioRecorder({
            classroomId: id,
            onWarning: (message) => {
              if (startRunRef.current !== runId) return;
              setAudioStorageWarning(message);
            },
          })
        : null;
      audioRecorderRef.current = liveAudioRecorder;
      setAudioStorageWarning("");
      const callbacks: Omit<GeminiFailoverCallbacks, "token" | "transcribe"> = {
        onFinal: (text: string, at?: number, speaker?: string) => {
          if (startRunRef.current !== runId) return;
          if (!text.trim()) return;
          const lastOffset = maxSegmentOffset(segmentsRef.current);
          const deltaMs = started.current
            ? Math.max(0, (at ?? performance.now()) - started.current)
            : 0;
          const nextOffset = clampSegmentOffset(
            Math.max(
              elapsedRef.current,
              lastOffset,
              Math.round(offset.current + deltaMs),
            ),
          );
          const parts = splitFinalizedUtterance(
            text,
            nextOffset,
            undefined,
            undefined,
            speaker,
          );
          if (!parts.length) return;
          elapsedRef.current = parts[parts.length - 1].offset_ms;
          updateSegments((rows) => [...rows, ...parts]);
          for (const segment of parts) {
            enqueue(id, segment);
            appendForTranslation(translator, id, {
              id: segment.id,
              text: segment.english,
              ...(segment.speaker ? { speaker: segment.speaker } : {}),
            });
          }
          void flush();
        },
        onInterim: (text: string) => {
          if (startRunRef.current !== runId) return;
          setInterim(text);
        },
        onLevel: (level: number) => {
          if (
            startRunRef.current !== runId ||
            instanceStopped ||
            (live !== null && recorder.current !== live)
          ) {
            return;
          }
          publishLevel(level);
        },
        onError: (message: string) => {
          if (startRunRef.current !== runId) return;
          reportedError = Boolean(message);
          setError(message);
        },
        onModeChange: ({
          activeMode: nextMode,
          fallbackActive: nextFallback,
          probeState: nextProbeState,
          reason,
        }) => {
          if (
            startRunRef.current !== runId ||
            cancellingConnectRef.current ||
            instanceStopped ||
            (live !== null && recorder.current !== live)
          )
            return;
          setActiveMode(nextMode);
          setFallbackActive(nextFallback);
          setFailoverProbeState(nextProbeState);
          if (nextFallback) {
            setCaptureAlert((prev) => {
              if (prev?.kind === "stalled") return prev;
              return {
                kind: "fallback",
                source: "live-failover",
                reason,
                message: failoverAlertMessage(nextProbeState),
                needsUserGesture: false,
              };
            });
          } else {
            setCaptureAlert((prev) =>
              prev?.source === "live-failover" ? null : prev,
            );
          }
        },
        onCaptureHealth: (event: CaptureHealthEvent) => {
          if (
            startRunRef.current !== runId ||
            cancellingConnectRef.current ||
            instanceStopped ||
            (live !== null && recorder.current !== live)
          )
            return;
          handleCaptureHealth(event);
        },
        onStream: (stream: MediaStream | null) => {
          if (
            startRunRef.current !== runId ||
            cancellingConnectRef.current ||
            instanceStopped ||
            (live !== null && recorder.current !== live)
          )
            return;
          void liveAudioRecorder?.attachStream(stream, getCurrentElapsedMs());
        },
        onState: (s) => {
          if (
            startRunRef.current !== runId ||
            cancellingConnectRef.current ||
            instanceStopped ||
            (live !== null && recorder.current !== live)
          )
            return;
          if (s === "stopped") {
            instanceStopped = true;
          }
          updateStatus(s === "stopped" ? "idle" : s);
          if (s === "reconnecting") {
            setInterim("");
          }
          if (s === "stopped") {
            setInterim("");
            setFallbackActive(false);
            setFailoverProbeState("idle");
            finalizeElapsed();
            publishLevel(0);
            clearCaptureHealth();
            if (recorder.current === live) recorder.current = null;
            void stopAudioRecorder(liveAudioRecorder);
            void translator.finish();
          }
        },
      };
      setActiveMode(settingsRef.current.mode);
      setFallbackActive(false);
      setFailoverProbeState("idle");
      live = new GeminiFailoverController(
        {
          ...callbacks,
          onUsage: (usageEvent) => {
            void fetch("/api/usage", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                classroomId: id,
                ...usageEvent,
              }),
              keepalive: true,
            }).catch(() => {});
          },
          token: (tokenSignal) => {
            const s = settingsRef.current;
            const externalSignal =
              connectAbortRef.current === connectAbort
                ? connectAbort.signal
                : undefined;
            const signal =
              tokenSignal && externalSignal
                ? typeof AbortSignal.any === "function"
                  ? AbortSignal.any([tokenSignal, externalSignal])
                  : tokenSignal
                : (tokenSignal ?? externalSignal);
            return api("/api/gemini/token", {
              method: "POST",
              signal,
              headers: s.geminiKey ? { "x-gemini-key": s.geminiKey } : {},
              body: JSON.stringify({ model: s.liveModel }),
            });
          },
          transcribe: async (audio, previousTranscript, previousSpeakers) => {
            const s = settingsRef.current;
            const customVocabulary = s.customVocabulary.trim();
            const result = await api<{
              text: string;
              turns?: { speaker?: string; text: string }[];
            }>("/api/gemini/transcribe", {
              method: "POST",
              headers: s.geminiKey ? { "x-gemini-key": s.geminiKey } : {},
              body: JSON.stringify({
                audio,
                model: s.chunkModel,
                classroomId: id,
                diarize: true,
                ...(previousTranscript ? { previousTranscript } : {}),
                ...(previousSpeakers?.length ? { previousSpeakers } : {}),
                ...(customVocabulary ? { customVocabulary } : {}),
              }),
            });
            return result;
          },
        },
        (() => {
          const customVocabulary = settingsRef.current.customVocabulary.trim();
          return {
            preferredMode: settingsRef.current.mode,
            ...(customVocabulary ? { liveOptions: { customVocabulary } } : {}),
          };
        })(),
      );
      recorder.current = live;
      await live.start(settingsRef.current.deviceId);
      activeDeviceIdRef.current =
        live.getActiveDeviceId() || settingsRef.current.deviceId;
      if (connectAbortRef.current === connectAbort)
        connectAbortRef.current = null;
      if (startRunRef.current !== runId || cancellingConnectRef.current) {
        await live.cleanup();
        await stopAudioRecorder(liveAudioRecorder);
        if (startRunRef.current === runId) {
          setInterim("");
          setElapsedBoundary(previousElapsed);
          publishLevel(0);
          setFallbackActive(false);
          setFailoverProbeState("idle");
          clearCaptureHealth();
          updateStatus("idle");
          if (recorder.current === live) recorder.current = null;
        }
        return;
      }
      translator.resume();
      const list = await navigator.mediaDevices.enumerateDevices();
      if (startRunRef.current === runId)
        setDevices(list.filter((d) => d.kind === "audioinput"));
    } catch (e) {
      if (startRunRef.current !== runId) return;
      if (cancellingConnectRef.current) {
        await stopAudioRecorder(liveAudioRecorder);
        setInterim("");
        setElapsedBoundary(previousElapsed);
        publishLevel(0);
        setFallbackActive(false);
        setFailoverProbeState("idle");
        clearCaptureHealth();
        updateStatus("idle");
        if (recorder.current === live) recorder.current = null;
      } else {
        await recorder.current?.cleanup();
        await stopAudioRecorder(liveAudioRecorder);
        setInterim("");
        setElapsedBoundary(previousElapsed);
        publishLevel(0);
        setFallbackActive(false);
        setFailoverProbeState("idle");
        clearCaptureHealth();
        if (!reportedError) report(e);
        updateStatus("idle");
        if (recorder.current === live) recorder.current = null;
      }
    } finally {
      if (startRunRef.current === runId) {
        connectAbortRef.current = null;
        cancellingConnectRef.current = false;
        setBusy(false);
      }
    }
  }
  async function cancelConnect() {
    if (status !== "connecting" || cancellingConnectRef.current) return;
    cancellingConnectRef.current = true;
    startRunRef.current++;
    connectAbortRef.current?.abort();
    connectAbortRef.current = null;
    const active = recorder.current;
    recorder.current = null;
    const activeAudio = audioRecorderRef.current;
    audioRecorderRef.current = null;
    setBusy(true);
    setError("");
    setInterim("");
    setElapsedBoundary(previousElapsedRef.current);
    publishLevel(0);
    setFallbackActive(false);
    setFailoverProbeState("idle");
    clearCaptureHealth();
    try {
      await Promise.allSettled([
        active?.cleanup() ?? Promise.resolve(),
        stopAudioRecorder(activeAudio),
      ]);
    } finally {
      cancellingConnectRef.current = false;
      updateStatus("idle");
      setBusy(false);
    }
  }
  async function stop() {
    if (stopPromiseRef.current) return stopPromiseRef.current;
    const active = recorder.current;
    const activeAudio = audioRecorderRef.current;
    audioRecorderRef.current = null;
    if (!active) {
      const audioStop = stopAudioRecorder(activeAudio);
      setInterim("");
      setFallbackActive(false);
      setFailoverProbeState("idle");
      clearCaptureHealth();
      updateStatus("idle");
      await audioStop;
      return;
    }
    updateStatus("stopping");
    const run = (async () => {
      try {
        await Promise.allSettled([
          active.stop(),
          stopAudioRecorder(activeAudio),
        ]);
      } finally {
        if (recorder.current === active) recorder.current = null;
        finalizeElapsed();
        publishLevel(0);
        setFallbackActive(false);
        setFailoverProbeState("idle");
        clearCaptureHealth();
        updateStatus("idle");
        setInterim("");
      }
      await drainAllSaves();
      void semantic.current?.finish().finally(() => void drainAllSaves());
    })().finally(() => {
      if (stopPromiseRef.current === run) stopPromiseRef.current = null;
    });
    stopPromiseRef.current = run;
    return run;
  }
  async function resumeCapture(): Promise<boolean> {
    const active = recorder.current;
    if (!active) return false;
    autoRebindCountRef.current = 0;
    try {
      const resumed = await active.resumeCapture();
      if (resumed) {
        resumeCaptureTimer();
        setCaptureAlert(null);
        return true;
      }
      const rebound = await active.rebindMic("");
      if (rebound) {
        activeDeviceIdRef.current = active.getActiveDeviceId();
        resumeCaptureTimer();
        setCaptureAlert(null);
        await refreshDevices();
      }
      return rebound;
    } catch (e) {
      setCaptureAlert({
        kind: "stalled",
        reason: "resume-failed",
        message:
          e instanceof Error && e.message
            ? e.message
            : "恢复麦克风采集失败，请检查设备权限后重试。",
        needsUserGesture: true,
      });
      return false;
    }
  }
  const dismissCaptureAlert = useCallback(() => {
    setCaptureAlert(null);
  }, []);
  const dismissAudioStorageWarning = useCallback(() => {
    setAudioStorageWarning("");
  }, []);
  const retryLiveNow = useCallback(async (): Promise<boolean> => {
    const active = recorder.current;
    if (!active || statusRef.current !== "live") return false;
    return active.retryLiveNow();
  }, []);
  async function refreshDevices() {
    try {
      if (!navigator.mediaDevices)
        throw new Error("当前浏览器无法列出麦克风。");
      const list = await navigator.mediaDevices.enumerateDevices();
      setDevices(list.filter((d) => d.kind === "audioinput"));
    } catch (e) {
      report(e);
    }
  }
  const retryTranslation = useCallback(
    (segment: Segment) => {
      const active = currentRef.current;
      if (!active || demoRef.current) return;
      const translator = semanticFor(active.id);
      if (segment.chinese.trim()) {
        translator.retryRefinement(segment.id);
        return;
      }
      if (!translator.has(segment.id)) {
        const visible = displaySegments(segmentsRef.current);
        const index = visible.findIndex((s) => s.id === segment.id);
        if (index !== -1) {
          for (const s of visible.slice(index, index + 20)) {
            if (s.chinese.trim()) break;
            appendForTranslation(
              translator,
              active.id,
              {
                id: s.id,
                text: s.english,
              },
              { explicitRetry: true },
            );
          }
        }
      } else {
        const key = `${active.id}:${segment.id}`;
        draftEnqueueRevisionRef.current.set(
          key,
          segmentEditRevisionRef.current.get(key) ?? 0,
        );
        pendingEditCancelledDraftRef.current.delete(key);
        pendingEditPinsRef.current.delete(key);
        explicitRetrySegmentKeysRef.current.add(key);
      }
      updateSegments((rows) =>
        rows.map((s) =>
          s.id === segment.id ? { ...s, translationError: false } : s,
        ),
      );
      void translator.finish();
    },
    [appendForTranslation, semanticFor, updateSegments],
  );
  async function showDemo(): Promise<boolean> {
    if (hasClassroomTransitionBlocker()) {
      setError("请先停止听讲或等待导入与同步完成。");
      return false;
    }
    while (hasPendingNotes()) {
      if (!(await flushNotes())) {
        return false;
      }
    }
    cancelPendingExports();
    setDemo(true);
    resetSemantic();
    setError("");
    currentRef.current = null;
    exportController.setScope(null);
    setCurrent(null);
    loadNotesForClassroom(null);
    applyAnalyses([]);
    setElapsedBoundary(46000);
    updateSegments(() => [
      {
        id: "demo1",
        offset_ms: 12000,
        english:
          "Today, we’re going to explore a fundamental question: how do machines learn from experience?",
        chinese: "今天，我们将探讨一个基本问题：机器如何从经验中学习？",
      },
      {
        id: "demo2",
        offset_ms: 28000,
        english:
          "In supervised learning, we give the model examples of inputs along with their correct outputs. Think of it as learning with a teacher.",
        chinese:
          "在监督学习中，我们为模型提供输入及其正确输出的示例。你可以把它理解为有老师指导的学习。",
      },
      {
        id: "demo3",
        offset_ms: 46000,
        english:
          "The goal is not to memorize the training data, but to generalize — to make accurate predictions on examples the model has never seen before.",
        chinese:
          "目标不是记住训练数据，而是泛化——对模型从未见过的样本做出准确预测。",
      },
    ]);
    return true;
  }
  const visibleSegments = useMemo(() => displaySegments(segments), [segments]);
  const hasTranslationErrors = useMemo(
    () =>
      segments.some(
        (s) =>
          (!s.chinese && s.translationError) ||
          (Boolean(s.chinese) && s.refinementError),
      ),
    [segments],
  );
  const syncScope = useMemo(() => {
    const activeClassroomId = current?.id ?? null;
    const activePendingSignature = activeClassroomId
      ? (pendingSignatureByClassroom[activeClassroomId] ?? "")
      : "";
    const activeClassroomExported = Boolean(
      activeClassroomId &&
        activePendingSignature &&
        exportedPendingByClassroom[activeClassroomId] ===
          activePendingSignature,
    );
    return summarizeWorkspaceSyncScope({
      activeClassroomId,
      unsavedByClassroom,
      pausedClassrooms,
      quarantined,
      hasTranslationErrors,
      translationPending,
      activeClassroomExported,
    });
  }, [
    current,
    unsavedByClassroom,
    pendingSignatureByClassroom,
    exportedPendingByClassroom,
    pausedClassrooms,
    quarantined,
    hasTranslationErrors,
    translationPending,
  ]);
  const syncPaused = syncScope.syncPaused;
  const requeueQuarantined = useCallback(
    async (
      classroomId?: string,
      segmentId?: string,
      options?: { include404?: boolean },
    ) => {
      const include404 = options?.include404 ?? Boolean(segmentId);
      const targets = quarantinedRef.current.filter(
        (q) =>
          (!classroomId || q.classroomId === classroomId) &&
          (!segmentId || q.segment.id === segmentId) &&
          (include404 || q.status !== 404),
      );
      if (!targets.length) return true;
      const journal = getJournal();
      let allRestored = true;
      for (const item of targets) {
        const normalized = normalizeSegmentForSave({
          id: item.segment.id,
          english: item.segment.english,
          chinese: item.segment.chinese,
          offset_ms: item.segment.offset_ms,
          translation_group: item.segment.translation_group,
          ...(item.segment.speaker ? { speaker: item.segment.speaker } : {}),
        });
        const version = ++nextVersionRef.current;
        const seq = ++nextSeqRef.current;
        const pendingEntry: PendingJournalEntry = {
          key: journalKey(item.classroomId, normalized.id),
          classroomId: item.classroomId,
          segment: normalized,
          version,
          seq,
          updatedAt: Date.now(),
        };
        try {
          const result = await journal.restoreQuarantined(pendingEntry);
          if (result.restored) {
            if (!queue.current.has(normalized.id)) {
              queue.current.set(normalized.id, {
                classroomId: pendingEntry.classroomId,
                segment: pendingEntry.segment,
                version: pendingEntry.version,
                seq: pendingEntry.seq,
              });
              syncQueueState();
            }
          } else if (
            result.pending &&
            !queue.current.has(result.pending.segment.id)
          ) {
            if (result.pending.version > nextVersionRef.current) {
              nextVersionRef.current = result.pending.version;
            }
            if (result.pending.seq > nextSeqRef.current) {
              nextSeqRef.current = result.pending.seq;
            }
            queue.current.set(result.pending.segment.id, {
              classroomId: result.pending.classroomId,
              segment: normalizeSegmentForSave(result.pending.segment),
              version: result.pending.version,
              seq: result.pending.seq,
            });
            syncQueueState();
          }
          syncQuarantinedState(
            quarantinedRef.current.filter((q) => q.key !== item.key),
          );
        } catch (err) {
          allRestored = false;
          report(err);
        }
      }
      return allRestored;
    },
    [getJournal, report, syncQuarantinedState, syncQueueState],
  );
  const clearExportError = useCallback(() => {
    exportController.clearError();
  }, [exportController]);
  const retryExport = useCallback(() => {
    return exportController.retryExport();
  }, [exportController]);
  const exportLocalSnapshot = useCallback(() => {
    return exportController.exportLocalSnapshot();
  }, [exportController]);
  async function exportClassroom(onPrepared?: ExportDeliveryHandler) {
    const deliver: ExportDeliveryHandler =
      onPrepared ??
      ((payload) => {
        downloadClassroom(payload.data, payload.options);
        payload.markBackupExported?.();
      });
    const active = currentRef.current;
    const draftNotes = notes;
    if (demoRef.current || !active) {
      exportController.clearError();
      const payload = {
        data: {
          classroom: {
            title: demoRef.current ? "示例课堂" : "课堂",
            notes: draftNotes,
            speaker_labels: active?.speaker_labels ?? {},
          },
          segments: [...segmentsRef.current],
          analyses: [...analysesRef.current],
        },
      };
      deliver(payload);
      return payload;
    }
    const capturedSegments = [...segmentsRef.current];
    const capturedAnalyses = [...analysesRef.current];
    const capturedPending = pendingForClassroom(active.id);
    const existingIds = new Set(capturedSegments.map((s) => s.id));
    const extraQuarantined = filterQuarantinedForClassroom(
      quarantinedRef.current,
      active.id,
    )
      .filter((item) => !existingIds.has(item.segment.id))
      .map((item) => item.segment);
    const fallbackBase = extraQuarantined.length
      ? [...capturedSegments, ...extraQuarantined].sort(
          (a, b) => a.offset_ms - b.offset_ms,
        )
      : capturedSegments;
    const fallbackSegments = capturedPending.length
      ? mergePendingSegments(fallbackBase, capturedPending)
      : fallbackBase;
    const fallback = {
      data: {
        classroom: {
          title: active.title || "课堂",
          notes: draftNotes,
          speaker_labels: active.speaker_labels ?? {},
        },
        segments: fallbackSegments,
        analyses: capturedAnalyses,
      },
      options: { stale: true },
      markBackupExported: () => markPendingExported(active.id, capturedPending),
    };
    return exportController.runExport({
      classroomId: active.id,
      fallback,
      deliver,
      refresh: async (isCurrent) => {
        if (importingRef.current) {
          return fallback;
        }
        const importGeneration = importGenerationRef.current;
        exportAbortRef.current?.abort();
        const abort = new AbortController();
        exportAbortRef.current = abort;
        try {
          const refreshed = await refreshClassroomIfStale({
            classroom: active,
            segments: capturedSegments,
            analyses: capturedAnalyses,
            signal: abort.signal,
          });
          if (
            !isCurrent() ||
            abort.signal.aborted ||
            importGenerationRef.current !== importGeneration
          ) {
            return fallback;
          }
          const pending = pendingForClassroom(active.id);
          if (refreshed.segmentsReloaded) {
            pruneSupersededPending(
              active.id,
              refreshed.segments,
              pending,
              refreshed.retired_segment_ids,
            );
          }
          const pendingIds = new Set(pending.map((item) => item.segment.id));
          const quarantinedEntries: PendingJournalEntry[] =
            filterQuarantinedForClassroom(quarantinedRef.current, active.id)
              .filter((item) => !pendingIds.has(item.segment.id))
              .map((item, idx) => ({
                key: item.key,
                classroomId: item.classroomId,
                segment: item.segment,
                version: 0,
                seq: -1000000 + idx,
                updatedAt: item.quarantinedAt,
              }));
          const exportSegments = mergePendingSegments(
            refreshed.segments,
            [...quarantinedEntries, ...pending],
            refreshed.retired_segment_ids,
          );
          if (
            refreshed.changed &&
            isCurrent() &&
            currentRef.current?.id === active.id &&
            !demoRef.current &&
            importGenerationRef.current === importGeneration
          ) {
            applyAnalyses(refreshed.analyses);
            let segmentsApplied = false;
            if (refreshed.segmentsReloaded) {
              const segmentSync = reconcileRefreshedSegments(
                active.id,
                refreshed.segments,
                refreshed.retired_segment_ids,
              );
              if (segmentSync.applied) {
                segmentsApplied = true;
                setElapsedBoundary(
                  clampSegmentOffset(
                    Math.max(
                      elapsedRef.current,
                      maxSegmentOffset(segmentSync.segments),
                    ),
                  ),
                );
              }
            }
            reconcileClassroomMetadata(refreshed.classroom, {
              syncSegmentsRevision: segmentsApplied,
            });
          }
          return {
            data: {
              classroom: {
                title: refreshed.classroom.title || active.title || "课堂",
                notes: draftNotes,
                speaker_labels:
                  refreshed.classroom.speaker_labels ??
                  active.speaker_labels ??
                  {},
              },
              segments: exportSegments,
              analyses: refreshed.analyses,
            },
            markBackupExported: () => markPendingExported(active.id, pending),
          };
        } finally {
          if (exportAbortRef.current === abort) {
            exportAbortRef.current = null;
          }
        }
      },
    });
  }
  function exportOrphanedQuarantined(targetClassroomId?: string) {
    const orphanedItems = quarantinedRef.current.filter(
      (item) =>
        item.status === 404 &&
        (!targetClassroomId || item.classroomId === targetClassroomId),
    );
    const groups = groupOrphanedQuarantined(
      orphanedItems.length ? orphanedItems : quarantinedRef.current,
      orphanedItems.length ? null : (currentRef.current?.id ?? null),
      targetClassroomId,
    );
    if (!groups.length) return false;
    const sections = groups.map((group) => ({
      classroomId: group.classroomId,
      title: classrooms.find((item) => item.id === group.classroomId)?.title,
      segments: group.items.map((item) => item.segment),
    }));
    const title =
      sections.length === 1
        ? sections[0].title
          ? `${sections[0].title} (${sections[0].classroomId})`
          : `已删除课堂备份 (${sections[0].classroomId})`
        : `已删除课堂备份 (${sections.length} 个课堂)`;
    downloadGroupedClassroomBackup({ title, groups: sections });
    return true;
  }
  function exportBackgroundRetryableQuarantined() {
    const activeId = currentRef.current?.id ?? null;
    const backgroundItems = quarantinedRef.current.filter(
      (item) =>
        item.status !== 404 && (!activeId || item.classroomId !== activeId),
    );
    const groups = groupOrphanedQuarantined(backgroundItems, null);
    if (!groups.length) return false;
    const sections = groups.map((group) => ({
      classroomId: group.classroomId,
      title: classrooms.find((item) => item.id === group.classroomId)?.title,
      segments: group.items.map((item) => item.segment),
    }));
    const title =
      sections.length === 1
        ? sections[0].title
          ? `${sections[0].title} (${sections[0].classroomId})`
          : `其他课堂异常分段备份 (${sections[0].classroomId})`
        : `其他课堂异常分段备份 (${sections.length} 个课堂)`;
    downloadGroupedClassroomBackup({ title, groups: sections });
    return true;
  }
  async function retryQuarantinedGroup(scope: "active" | "background") {
    const activeId = currentRef.current?.id;
    setError("");
    if (scope === "active") {
      if (!activeId) return false;
      unpauseClassroom(activeId);
      const restored = await requeueQuarantined(activeId, undefined, {
        include404: false,
      });
      const saved = await drainAllSaves();
      return restored && saved;
    }
    const backgroundTargets = quarantinedRef.current.filter(
      (item) =>
        item.status !== 404 && (!activeId || item.classroomId !== activeId),
    );
    const classroomIds = new Set(
      backgroundTargets.map((item) => item.classroomId),
    );
    for (const classroomId of classroomIds) {
      unpauseClassroom(classroomId);
    }
    let allRestored = true;
    for (const classroomId of classroomIds) {
      const ok = await requeueQuarantined(classroomId, undefined, {
        include404: false,
      });
      if (!ok) allRestored = false;
    }
    const saved = await drainAllSaves();
    return allRestored && saved;
  }
  async function dismissOrphanedQuarantined(targetClassroomId?: string) {
    const targets = quarantinedRef.current.filter(
      (item) =>
        item.status === 404 &&
        (!targetClassroomId || item.classroomId === targetClassroomId),
    );
    if (!targets.length) return;
    const journal = getJournal();
    for (const target of targets) {
      await journal.deleteQuarantined(target.classroomId, target.segment.id);
    }
    const targetKeys = new Set(targets.map((item) => item.key));
    syncQuarantinedState(
      quarantinedRef.current.filter((item) => !targetKeys.has(item.key)),
    );
  }
  async function retryQuarantinedSegment(
    segmentId: string,
    targetClassroomId?: string,
  ) {
    const matched = quarantinedRef.current.find(
      (item) =>
        item.segment.id === segmentId &&
        (targetClassroomId
          ? item.classroomId === targetClassroomId
          : !currentRef.current?.id ||
            item.classroomId === currentRef.current.id ||
            item.status === 404),
    );
    const classroomId =
      targetClassroomId ?? matched?.classroomId ?? currentRef.current?.id;
    if (classroomId) {
      unpauseClassroom(classroomId);
    }
    setError("");
    const restored = await requeueQuarantined(classroomId, segmentId);
    const saved = await drainAllSaves();
    return restored && saved;
  }
  async function dismissQuarantinedSegment(
    segmentId: string,
    targetClassroomId?: string,
  ) {
    const classroomId = targetClassroomId ?? currentRef.current?.id;
    const targets = quarantinedRef.current.filter(
      (item) =>
        item.segment.id === segmentId &&
        (targetClassroomId
          ? item.classroomId === targetClassroomId
          : !classroomId ||
            item.classroomId === classroomId ||
            item.status === 404),
    );
    if (!targets.length) return;
    const journal = getJournal();
    for (const target of targets) {
      await journal.deleteQuarantined(target.classroomId, target.segment.id);
    }
    const targetKeys = new Set(targets.map((item) => item.key));
    syncQuarantinedState(
      quarantinedRef.current.filter((item) => !targetKeys.has(item.key)),
    );
  }
  async function reauthenticate() {
    if (reauthenticating) return false;
    setReauthenticating(true);
    try {
      const returnTo =
        typeof location !== "undefined"
          ? location.pathname + location.search
          : "/";
      const result = await reauthenticateInline(returnTo);
      if (!result.ok) {
        setErrorInfo((prev) => {
          const code =
            prev && isAuthRecoveryError(prev) && prev.code
              ? prev.code
              : notesErrorInfo &&
                  isAuthRecoveryError(notesErrorInfo) &&
                  notesErrorInfo.code
                ? notesErrorInfo.code
                : undefined;
          return {
            message: result.message,
            status: 401,
            ...(code ? { code } : {}),
          };
        });
        return false;
      }
      setError("");
      exportController.clearError();
      if (!classrooms.length) {
        try {
          const list = await api<{ classrooms: Classroom[] }>("/api/classrooms");
          setClassrooms(list.classrooms);
          if (!currentRef.current) {
            const id = new URL(location.href).searchParams.get("classroom");
            if (id) {
              const data = await readFullClassroom(id);
              applyClassroomData(data);
            }
          }
        } catch (e) {
          report(e);
        }
      }
      void flush();
      void flushPendingSpeakerAssignmentsRef.current();
      void flushPendingBookmarkTogglesRef.current();
      void retryPendingNotes();
      return true;
    } finally {
      setReauthenticating(false);
    }
  }
  const retrySync = async () => {
    const id = currentRef.current?.id;
    unpauseAllClassrooms();
    setError("");
    const restoredAll = await requeueQuarantined();
    const saved = await drainAllSaves();
    if (saved && id && currentRef.current?.id === id) {
      const failedDrafts = segmentsRef.current.filter(
        (s) => !s.chinese.trim() && s.translationError && s.english.trim(),
      );
      const failedRefinements = segmentsRef.current
        .filter((s) => s.chinese && s.refinementError)
        .map((s) => s.id);
      if (failedDrafts.length) {
        const translator = semanticFor(id);
        const failedIds = new Set(failedDrafts.map((s) => s.id));
        updateSegments((rows) =>
          rows.map((s) =>
            failedIds.has(s.id) ? { ...s, translationError: false } : s,
          ),
        );
        for (const seg of failedDrafts) {
          if (!translator.has(seg.id)) {
            appendForTranslation(
              translator,
              id,
              {
                id: seg.id,
                text: seg.english,
              },
              { explicitRetry: true },
            );
          } else {
            const key = `${id}:${seg.id}`;
            draftEnqueueRevisionRef.current.set(
              key,
              segmentEditRevisionRef.current.get(key) ?? 0,
            );
            pendingEditCancelledDraftRef.current.delete(key);
            pendingEditPinsRef.current.delete(key);
            explicitRetrySegmentKeysRef.current.add(key);
          }
        }
        void translator.finish();
      }
      if (failedRefinements.length) {
        semanticFor(id).retryRefinements(failedRefinements);
      }
    }
    return restoredAll && saved;
  };
  const cancelImport = useCallback(() => {
    importAbortRef.current?.abort();
  }, []);
  async function importMedia(params: {
    file: File;
    title: string;
    destination: ImportDestination;
    retainLocalAudio?: boolean;
    onProgress: (event: ImportProgressEvent) => void;
  }): Promise<ImportRunResult> {
    if (
      importingRef.current ||
      statusRef.current !== "idle" ||
      cancellingConnectRef.current
    ) {
      throw new Error("当前正在录音或导入，请等待完成后再试。");
    }
    const willSwitchClassroom = () =>
      params.destination === "new" || !currentRef.current || demoRef.current;
    if (willSwitchClassroom()) {
      if (hasClassroomTransitionBlocker()) {
        throw new Error("请先停止听讲或等待导入与同步完成。");
      }
    } else if (pendingRef.current > 0 || translationPending > 0) {
      throw new Error("当前课堂仍有进行中的翻译任务，请等待翻译完成后再追加导入。");
    }
    const abortController = new AbortController();
    importAbortRef.current = abortController;
    importingRef.current = true;
    importGenerationRef.current += 1;
    setImporting(true);
    setError("");
    const importedSegmentIds = new Set<string>();
    let latestPreview: ImportPreview | undefined;
    const getImportCounts = (classroomId: string | null) => {
      const transcribedSegments = importedSegmentIds.size;
      if (!classroomId || transcribedSegments === 0) {
        return {
          transcribedSegments,
          savedSegments: 0,
          queuedSegments: 0,
          quarantinedSegments: 0,
          retryableQuarantinedSegments: 0,
          failedTranslations: 0,
        };
      }
      let queuedSegments = 0;
      let quarantinedSegments = 0;
      let retryableQuarantinedSegments = 0;
      for (const id of importedSegmentIds) {
        if (queue.current.has(id)) {
          queuedSegments++;
        } else {
          const quarantinedEntry = quarantinedRef.current.find(
            (q) => q.classroomId === classroomId && q.segment.id === id,
          );
          if (quarantinedEntry) {
            quarantinedSegments++;
            if (quarantinedEntry.status !== 404) {
              retryableQuarantinedSegments++;
            }
          }
        }
      }
      const savedSegments = Math.max(
        0,
        transcribedSegments - queuedSegments - quarantinedSegments,
      );
      const failedTranslations = segmentsRef.current.filter(
        (s) =>
          importedSegmentIds.has(s.id) &&
          Boolean(s.translationError || s.refinementError),
      ).length;
      return {
        transcribedSegments,
        savedSegments,
        queuedSegments,
        quarantinedSegments,
        retryableQuarantinedSegments,
        failedTranslations,
      };
    };
    const toPublicCounts = (classroomId: string) => {
      const counts = getImportCounts(classroomId);
      return {
        savedSegments: counts.savedSegments,
        queuedSegments: counts.queuedSegments,
        failedTranslations: counts.failedTranslations,
        transcribedSegments: counts.transcribedSegments,
      };
    };
    try {
      return await runChunkedMediaImport({
        file: params.file,
        signal: abortController.signal,
        onProgress: params.onProgress,
        setup: async ({ getDurationSeconds, emitChunkProgress }) => {
          let targetClassroom = currentRef.current;
          let baseOffsetMs = 0;
          let isAppendingToCurrent = false;
          if (
            params.destination === "new" ||
            !targetClassroom ||
            demoRef.current
          ) {
            if (hasClassroomTransitionBlocker({ ignoreImporting: true })) {
              throw new Error("请先停止听讲或等待导入与同步完成。");
            }
            if (!(await flushNotes())) {
              throw new Error(
                "当前课堂笔记尚未保存，请先重试保存或放弃更改后再新建课堂。",
              );
            }
            if (hasClassroomTransitionBlocker({ ignoreImporting: true })) {
              throw new Error("请先停止听讲或等待导入与同步完成。");
            }
            const created = await api<Classroom>("/api/classrooms", {
              method: "POST",
              signal: abortController.signal,
              body: JSON.stringify({
                title: params.title.trim() || "导入的英语课堂",
              }),
            });
            setClassrooms((prev) => [created, ...prev]);
            while (hasPendingNotes()) {
              if (!(await flushNotes())) {
                throw new Error(
                  "当前课堂笔记尚未保存，请先重试保存或放弃更改后再切换到新建课堂。",
                );
              }
            }
            if (hasClassroomTransitionBlocker({ ignoreImporting: true })) {
              throw new Error("请先停止听讲或等待导入与同步完成。");
            }
            cancelPendingExports();
            currentRef.current = created;
            setDemo(false);
            exportController.setScope(created.id);
            resetSemantic();
            setCurrent(created);
            updateSegments(() => []);
            loadNotesForClassroom(created);
            applyAnalyses([]);
            setElapsedBoundary(0);
            targetClassroom = created;
            baseOffsetMs = 0;
          } else {
            if (pendingRef.current > 0 || translationPending > 0) {
              throw new Error(
                "当前课堂仍有进行中的翻译任务，请等待翻译完成后再追加导入。",
              );
            }
            const retainedAudioEndMs = await readRetainedAudioTimelineEndMs(
              targetClassroom.id,
              {
                shouldCancel: () => abortController.signal.aborted,
                signal: abortController.signal,
              },
            );
            baseOffsetMs = Math.max(
              computeResumeBase(segmentsRef.current, elapsedRef.current, false),
              retainedAudioEndMs,
            );
            isAppendingToCurrent = true;
          }

          const classroomId = targetClassroom.id;
          const shouldRetainAudio =
            params.retainLocalAudio ?? settingsRef.current.retainLocalAudio;
          const audioStore = shouldRetainAudio ? getClassroomAudioStore() : null;
          let savedAudioDurationMs = 0;
          let retainedSessionIndex: number | null = null;
          let audioRetentionOp: Promise<void> | null = null;
          let audioWarningEmitted = false;
          const emitAudioWarning = (message: string) => {
            if (audioWarningEmitted) return;
            audioWarningEmitted = true;
            setAudioStorageWarning(
              message.trim() || "本地音频保存失败，转写与笔记不受影响。",
            );
          };
          const startAudioRetention = () => {
            if (!audioStore || audioRetentionOp) return;
            savedAudioDurationMs = Math.max(
              0,
              Math.round((getDurationSeconds() ?? 0) * 1000),
            );
            audioRetentionOp = Promise.resolve()
              .then(() =>
                audioStore.saveMediaBlob({
                  classroomId,
                  blob: params.file,
                  source: "import",
                  fileName: params.file.name,
                  mimeType: params.file.type,
                  durationMs: savedAudioDurationMs,
                  timelineStartMs: baseOffsetMs,
                  append: isAppendingToCurrent,
                }),
              )
              .then((res) => {
                if (res.ok) {
                  retainedSessionIndex = res.sessionIndex ?? 0;
                } else {
                  emitAudioWarning(res.message);
                }
              })
              .catch((err) => {
                const message =
                  err instanceof Error && err.message.trim()
                    ? err.message.trim()
                    : "本地音频保存失败，转写与笔记不受影响。";
                emitAudioWarning(message);
              });
          };
          const translator = semanticFor(classroomId);

          return {
            classroomId,
            transcribeConfig: () => ({
              geminiKey: settingsRef.current.geminiKey,
              chunkModel: settingsRef.current.chunkModel,
              diarize: true,
              customVocabulary: settingsRef.current.customVocabulary,
            }),
            onChunkTranscript: ({
              text,
              turns,
              offsetMs,
              chunkIndex,
              totalChunks,
            }) => {
              const lastOffset = maxSegmentOffset(segmentsRef.current);
              let nextOffset = clampSegmentOffset(
                Math.max(
                  elapsedRef.current,
                  lastOffset,
                  baseOffsetMs + offsetMs,
                ),
              );
              const parts: Segment[] = [];
              if (turns && turns.length > 0) {
                for (const turn of turns) {
                  const turnParts = splitFinalizedUtterance(
                    turn.text,
                    nextOffset,
                    undefined,
                    undefined,
                    turn.speaker,
                  );
                  if (turnParts.length > 0) {
                    parts.push(...turnParts);
                    nextOffset = clampSegmentOffset(
                      turnParts[turnParts.length - 1].offset_ms + 1,
                    );
                  }
                }
              } else {
                parts.push(...splitFinalizedUtterance(text, nextOffset));
              }
              if (!parts.length) return;
              startAudioRetention();
              const finalOffset = parts[parts.length - 1].offset_ms;
              setElapsedBoundary(finalOffset);
              updateSegments((rows) => [...rows, ...parts]);
              for (const segment of parts) {
                importedSegmentIds.add(segment.id);
              }
              const lastPart = parts[parts.length - 1];
              latestPreview = {
                segmentId: lastPart.id,
                offsetMs: lastPart.offset_ms,
                english: lastPart.english,
                chinese: "",
              };
              for (const segment of parts) {
                enqueue(classroomId, segment);
                appendForTranslation(translator, classroomId, {
                  id: segment.id,
                  text: segment.english,
                  ...(segment.speaker ? { speaker: segment.speaker } : {}),
                });
              }
              void flush();
              emitChunkProgress(chunkIndex, totalChunks);
            },
            hasImportedSegments: () => importedSegmentIds.size > 0,
            getCounts: () => toPublicCounts(classroomId),
            isPartial: () => {
              const counts = getImportCounts(classroomId);
              return (
                counts.queuedSegments > 0 ||
                counts.quarantinedSegments > 0 ||
                counts.failedTranslations > 0
              );
            },
            finishTranslation: () => translator.finish(),
            drainSaves: () => drainAllSaves(),
            disposeTranslator: () => {
              if (importedSegmentIds.size === 0) return;
              if (semantic.current === translator) {
                resetSemantic();
              } else {
                translator.dispose();
              }
              if (currentRef.current?.id !== classroomId) return;
              updateSegments((rows) => {
                const reloaded = applyReloadTranslationErrors(rows);
                let changed = false;
                const next = rows.map((row, index) => {
                  if (!importedSegmentIds.has(row.id)) return row;
                  const nextError = reloaded[index].translationError;
                  if (Boolean(row.translationError) === nextError) return row;
                  changed = true;
                  return { ...row, translationError: nextError };
                });
                return changed ? next : rows;
              });
            },
            getPreview: () => latestPreview,
            onAbortProgress: ({ counts, preview }) => {
              params.onProgress({
                phase: "cancelled",
                completedChunks: 0,
                currentChunk: 0,
                totalChunks: 0,
                classroomId,
                ...counts,
                preview,
              });
            },
            cleanup: async () => {
              if (!audioRetentionOp) return;
              await audioRetentionOp;
              if (!audioStore) return;
              const finalCounts = getImportCounts(classroomId);
              if (
                !isAppendingToCurrent &&
                finalCounts.savedSegments === 0 &&
                finalCounts.queuedSegments === 0 &&
                finalCounts.retryableQuarantinedSegments === 0
              ) {
                try {
                  await audioStore.deleteClassroomAudio(classroomId);
                } catch {
                  // Never mask the primary import error with cleanup failures.
                }
              } else if (retainedSessionIndex !== null) {
                const finalDurationMs = Math.max(
                  0,
                  Math.round((getDurationSeconds() ?? 0) * 1000),
                );
                if (finalDurationMs > savedAudioDurationMs) {
                  await audioStore
                    .updateSessionDuration?.(
                      classroomId,
                      retainedSessionIndex,
                      finalDurationMs,
                    )
                    ?.catch(() => undefined);
                }
              }
            },
          };
        },
      });
    } finally {
      if (importAbortRef.current === abortController) {
        importAbortRef.current = null;
      }
      importingRef.current = false;
      setImporting(false);
    }
  }
  const prependAnalysis = useCallback((analysis: Analysis) => {
    setAnalyses((prev) => {
      const next = [analysis, ...prev.filter((item) => item.id !== analysis.id)];
      analysesRef.current = next;
      return next;
    });
  }, []);
  const unpersistedSegmentIds = useMemo(() => {
    const activeId = current?.id;
    const ids = new Set<string>();
    if (!activeId) return ids;
    const prefix = `${activeId}:`;
    for (const entry of queuedSegmentIds) {
      if (entry.startsWith(prefix)) {
        ids.add(entry.slice(prefix.length));
      }
    }
    for (const item of quarantined) {
      if (item.classroomId === activeId) {
        ids.add(item.segment.id);
      }
    }
    return ids;
  }, [current?.id, queuedSegmentIds, quarantined]);
  const getExpectedSegmentsRevisionForEdit = useCallback(() => {
    if (!segmentsRevisionKnownRef.current) return undefined;
    return currentRef.current?.segments_revision;
  }, []);
  const purgePendingForEditedSegments = useCallback(
    (
      classroomId: string,
      anchorId: string,
      clearedIds?: readonly string[],
    ) => {
      const affected = new Set<string>([anchorId]);
      if (clearedIds) {
        for (const id of clearedIds) affected.add(id);
      }
      const anchor = segmentsRef.current.find((row) => row.id === anchorId);
      if (anchor?.translation_group?.length) {
        for (const memberId of anchor.translation_group) {
          affected.add(memberId);
        }
      }
      const journal = getJournal();
      let removed = false;
      for (const segId of affected) {
        const queued = queue.current.get(segId);
        if (queued && queued.classroomId === classroomId) {
          queue.current.delete(segId);
          removed = true;
          void journal
            .ackPending(classroomId, segId, queued.version)
            .catch(() => undefined);
        }
      }
      if (removed) {
        syncQueueState();
      }
    },
    [getJournal, syncQueueState],
  );
  const cancelSegmentEdit = useCallback(
    (classroomId: string, anchorId: string, clearedIds?: readonly string[]) => {
      if (demoRef.current || currentRef.current?.id !== classroomId) return;
      const affected = collectAffectedEditIds(anchorId, clearedIds);
      const translator =
        semantic.current && semanticId.current === classroomId
          ? semantic.current
          : null;
      if (translator) {
        const toRelease: string[] = [];
        for (const segId of affected) {
          const key = `${classroomId}:${segId}`;
          const pin = pendingEditPinsRef.current.get(key);
          const currentRev = segmentEditRevisionRef.current.get(key) ?? 0;
          if (
            pin &&
            pin.translator === translator &&
            pin.revision === currentRev
          ) {
            pendingEditPinsRef.current.delete(key);
            toRelease.push(segId);
          }
        }
        if (toRelease.length) {
          translator.unpin?.(toRelease);
        }
      }
      const editKey = `${classroomId}:${anchorId}`;
      const cancelled = pendingEditCancelledDraftRef.current.get(editKey);
      const currentAnchorRev = segmentEditRevisionRef.current.get(editKey) ?? 0;
      if (
        !translator ||
        !cancelled ||
        cancelled.translator !== translator ||
        cancelled.revision !== currentAnchorRev
      ) {
        return;
      }
      pendingEditCancelledDraftRef.current.delete(editKey);
      updateSegments((rows) => {
        let markedRetryable = false;
        const next = rows.map((row) => {
          if (
            row.id === anchorId &&
            row.chinese === "" &&
            !row.translationError &&
            !row.translation_group?.length
          ) {
            markedRetryable = true;
            return { ...row, translationError: true };
          }
          return row;
        });
        return markedRetryable ? next : rows;
      });
    },
    [collectAffectedEditIds, updateSegments],
  );
  const applySegmentEditOptimistic = useCallback(
    (
      classroomId: string,
      anchorId: string,
      english: string,
      chinese: string,
      clearedIds?: readonly string[],
    ) => {
      if (demoRef.current || currentRef.current?.id !== classroomId) {
        return () => {};
      }
      const translatorAtApply =
        semantic.current && semanticId.current === classroomId
          ? semantic.current
          : null;
      const affectedIds = collectAffectedEditIds(anchorId, clearedIds);
      const cancelledActiveDraft = markSegmentEdited(
        classroomId,
        anchorId,
        clearedIds,
      );
      purgePendingForEditedSegments(classroomId, anchorId, clearedIds);
      const editKey = `${classroomId}:${anchorId}`;
      const editRevisionAtApply =
        segmentEditRevisionRef.current.get(editKey) ?? 0;
      const pinnableRevisionsAtApply = new Map<string, number>();
      if (translatorAtApply) {
        for (const segId of affectedIds) {
          const key = `${classroomId}:${segId}`;
          const pin = pendingEditPinsRef.current.get(key);
          if (pin && pin.translator === translatorAtApply) {
            pinnableRevisionsAtApply.set(segId, pin.revision);
          }
        }
      }
      let patch: SegmentEditOptimisticPatch | null = null;
      updateSegments((rows) => {
        const applied = applyOptimisticSegmentEdit(
          rows,
          classroomId,
          anchorId,
          english,
          chinese,
          clearedIds,
        );
        patch = applied.patch;
        return applied.segments;
      });
      let rolledBack = false;
      return () => {
        if (rolledBack || !patch) return;
        rolledBack = true;
        if (demoRef.current || currentRef.current?.id !== classroomId) return;
        if (
          translatorAtApply &&
          semantic.current === translatorAtApply &&
          semanticId.current === classroomId &&
          pinnableRevisionsAtApply.size > 0
        ) {
          const toRelease: string[] = [];
          for (const [segId, revAtApply] of pinnableRevisionsAtApply) {
            const key = `${classroomId}:${segId}`;
            const pin = pendingEditPinsRef.current.get(key);
            if (
              (segmentEditRevisionRef.current.get(key) ?? 0) === revAtApply &&
              pin &&
              pin.translator === translatorAtApply &&
              pin.revision === revAtApply
            ) {
              pendingEditPinsRef.current.delete(key);
              toRelease.push(segId);
            }
          }
          if (toRelease.length) {
            translatorAtApply.unpin?.(toRelease);
          }
        }
        const appliedPatch = patch;
        const canRecoverCancelledDraft =
          cancelledActiveDraft &&
          translatorAtApply !== null &&
          semantic.current === translatorAtApply &&
          semanticId.current === classroomId &&
          (segmentEditRevisionRef.current.get(editKey) ?? 0) ===
            editRevisionAtApply;
        if (canRecoverCancelledDraft) {
          pendingEditCancelledDraftRef.current.delete(editKey);
        }
        updateSegments((rows) => {
          const reverted = revertOptimisticSegmentEdit(
            rows,
            currentRef.current?.id,
            appliedPatch,
          );
          if (!canRecoverCancelledDraft) {
            return reverted;
          }
          let markedRetryable = false;
          const next = reverted.map((row) => {
            if (
              row.id === anchorId &&
              row.english === appliedPatch.previousEnglish &&
              row.chinese === "" &&
              !row.translationError &&
              !row.translation_group?.length
            ) {
              markedRetryable = true;
              return { ...row, translationError: true };
            }
            return row;
          });
          return markedRetryable ? next : reverted;
        });
      };
    },
    [
      collectAffectedEditIds,
      markSegmentEdited,
      purgePendingForEditedSegments,
      updateSegments,
    ],
  );
  const commitSegmentEditResult = useCallback(
    (classroomId: string, result: SegmentEditPatchResult) => {
      if (demoRef.current || currentRef.current?.id !== classroomId) return;
      markSegmentEdited(
        classroomId,
        result.segment.id,
        result.cleared_segment_ids,
        { commit: true },
      );
      purgePendingForEditedSegments(
        classroomId,
        result.segment.id,
        result.cleared_segment_ids,
      );
      if (
        result.segment.translation_group?.length === 0 &&
        result.cleared_segment_ids.length > 0
      ) {
        pruneSupersededPending(
          classroomId,
          [],
          pendingForClassroom(classroomId),
          result.cleared_segment_ids,
        );
      }
      updateSegments((rows) =>
        applyLocalSegmentEdit(
          rows,
          result.segment.id,
          result.segment.english,
          result.segment.chinese,
          result.cleared_segment_ids,
          result.segment.translation_group,
          result.segment.manually_edited ?? true,
        ),
      );
      if (currentRef.current && currentRef.current.id === classroomId) {
        const localRev = currentRef.current.segments_revision ?? 0;
        const nextRev = nextLocalSegmentsRevision(
          localRev,
          result.segments_revision,
        );
        if (nextRev === result.segments_revision) {
          segmentsRevisionKnownRef.current = true;
        } else if (result.segments_revision > localRev) {
          segmentsRevisionKnownRef.current = false;
        }
        advanceLocalSegmentsRevision(classroomId, result.segments_revision);
      }
    },
    [
      advanceLocalSegmentsRevision,
      markSegmentEdited,
      pendingForClassroom,
      pruneSupersededPending,
      purgePendingForEditedSegments,
      updateSegments,
    ],
  );
  const refreshSegmentsForConflict = useCallback(
    async (conflictSegmentId?: string) => {
      const active = currentRef.current;
      if (!active || demoRef.current) return null;
      const idleBeforeFetch = isIdleForSegmentSync();
      if (!idleBeforeFetch && conflictSegmentId) {
        let targeted: SegmentGroupResponse | null = null;
        try {
          targeted = await api<SegmentGroupResponse>(
            `/api/classrooms/${encodeURIComponent(active.id)}/segments/${encodeURIComponent(conflictSegmentId)}`,
          );
        } catch (err) {
          const status = (err as { status?: number } | null | undefined)?.status;
          if (status !== 404 && status !== 405) {
            throw err;
          }
        }
        if (
          targeted &&
          targeted.classroom &&
          Array.isArray(targeted.segments)
        ) {
          if (currentRef.current?.id !== active.id) return null;
          const localRev = currentRef.current.segments_revision ?? 0;
          const fetchedRev = targeted.classroom.segments_revision ?? 0;
          if (fetchedRev < localRev) return null;
          pruneSupersededPending(
            active.id,
            targeted.segments,
            pendingForClassroom(active.id),
            targeted.retired_segment_ids,
          );
          let reconciledSegments: Segment[] = segmentsRef.current;
          const pendingBookmarks = pendingBookmarksForClassroom(active.id);
          updateSegments((rows) => {
            reconciledSegments = applyPendingBookmarkEdits(
              reconcileConflictSegment(
                rows,
                targeted.segments,
                conflictSegmentId,
              ),
              pendingBookmarks,
            );
            return reconciledSegments;
          });
          segmentsRevisionKnownRef.current = false;
          if (targeted.classroom.title !== currentRef.current.title) {
            const updatedClassroom: Classroom = {
              ...currentRef.current,
              title: targeted.classroom.title,
              segments_revision: localRev,
            };
            currentRef.current = updatedClassroom;
            setCurrent(updatedClassroom);
          }
          return {
            segmentsRevision: undefined,
            segments: displaySegments(reconciledSegments),
          };
        }
      }
      const full = await readFullClassroom(active.id);
      if (currentRef.current?.id !== active.id) return null;
      const localRev = currentRef.current.segments_revision ?? 0;
      const fetchedRev = full.classroom.segments_revision ?? 0;
      if (fetchedRev < localRev) return null;
      if (idleBeforeFetch && isIdleForSegmentSync()) {
        const pending = pendingForClassroom(active.id);
        pruneSupersededPending(
          active.id,
          full.segments,
          pending,
          full.retired_segment_ids,
        );
        const mergedSegments = applyPendingBookmarkEdits(
          mergePendingSegments(
            full.segments,
            pending,
            full.retired_segment_ids,
          ),
          pendingBookmarksForClassroom(active.id),
        );
        updateSegments(() => mergedSegments);
        segmentsRevisionKnownRef.current = true;
        const updatedClassroom: Classroom = {
          ...currentRef.current,
          title: full.classroom.title,
          segments_revision: fetchedRev,
        };
        currentRef.current = updatedClassroom;
        setCurrent(updatedClassroom);
        applyAnalyses(full.analyses);
        return {
          segmentsRevision: fetchedRev,
          segments: displaySegments(mergedSegments),
        };
      }
      let reconciledSegments: Segment[] = segmentsRef.current;
      const pendingBookmarks = pendingBookmarksForClassroom(active.id);
      updateSegments((rows) => {
        reconciledSegments = applyPendingBookmarkEdits(
          reconcileConflictSegment(
            rows,
            full.segments,
            conflictSegmentId,
          ),
          pendingBookmarks,
        );
        return reconciledSegments;
      });
      segmentsRevisionKnownRef.current = false;
      if (full.classroom.title !== currentRef.current.title) {
        const updatedClassroom: Classroom = {
          ...currentRef.current,
          title: full.classroom.title,
          segments_revision: localRev,
        };
        currentRef.current = updatedClassroom;
        setCurrent(updatedClassroom);
      }
      return {
        segmentsRevision: undefined,
        segments: displaySegments(reconciledSegments),
      };
    },
    [
      applyAnalyses,
      isIdleForSegmentSync,
      pendingBookmarksForClassroom,
      pendingForClassroom,
      pruneSupersededPending,
      updateSegments,
    ],
  );
  const hasCurrentClassroom = Boolean(current);
  const currentSpeakerLabels = current?.speaker_labels;
  const speakerLabels: SpeakerLabels = useMemo(
    () =>
      demo && !hasCurrentClassroom
        ? demoSpeakerLabels
        : (currentSpeakerLabels ?? EMPTY_SPEAKER_LABELS),
    [demo, hasCurrentClassroom, demoSpeakerLabels, currentSpeakerLabels],
  );

  const availableSpeakersKey = useMemo(
    () => serializeAvailableSpeakers(segments, speakerLabels),
    [segments, speakerLabels],
  );
  const availableSpeakers = useMemo(
    () => deserializeAvailableSpeakers(availableSpeakersKey),
    [availableSpeakersKey],
  );

  const hasPendingSpeakerForSeg = useCallback(
    (classroomId: string, segId: string) => {
      for (const entry of pendingSpeakerAssignmentsRef.current.values()) {
        if (entry.classroomId === classroomId && entry.targetIds.includes(segId)) {
          return true;
        }
      }
      return false;
    },
    [],
  );

  const applySpeakerPatch = useCallback(
    async (params: {
      classroomId: string;
      anchorId: string;
      targetIds: string[];
      speaker: string | null;
      token: number;
      retryOnConflict?: boolean;
    }): Promise<boolean> => {
      const {
        classroomId,
        anchorId,
        targetIds,
        speaker,
        token,
        retryOnConflict = false,
      } = params;
      const pendingKey = journalKey(classroomId, anchorId);
      const targetIdSet = new Set(targetIds);
      const isRowCurrent = (rowId: string) =>
        speakerAssignTokenBySegRef.current.get(`${classroomId}:${rowId}`) ===
        token;
      const patchRowSpeaker = (
        row: Segment,
        nextSpeaker: string | null | undefined,
      ): Segment => {
        const cleaned = nextSpeaker?.trim() || null;
        if (cleaned) {
          return row.speaker === cleaned ? row : { ...row, speaker: cleaned };
        }
        if (row.speaker === undefined) return row;
        const rest = { ...row };
        delete rest.speaker;
        return rest;
      };
      const clearPendingIfMatchingToken = async () => {
        const queued = pendingSpeakerAssignmentsRef.current.get(pendingKey);
        if (queued && queued.token === token) {
          pendingSpeakerAssignmentsRef.current.delete(pendingKey);
        }
        await getJournal()
          .ackPendingSpeaker(classroomId, anchorId, token)
          .catch(() => undefined);
      };
      const sendRequest = (expectedRev: number | undefined) =>
        api<SegmentEditPatchResult>(
          `/api/classrooms/${encodeURIComponent(classroomId)}/segments/${encodeURIComponent(anchorId)}`,
          {
            method: "PATCH",
            body: JSON.stringify({
              speaker,
              ...(expectedRev !== undefined
                ? { expected_segments_revision: expectedRev }
                : {}),
            }),
          },
        );
      try {
        const expectedRev =
          currentRef.current?.id === classroomId
            ? getExpectedSegmentsRevisionForEdit()
            : undefined;
        let res: SegmentEditPatchResult;
        try {
          res = await sendRequest(expectedRev);
        } catch (firstErr) {
          const firstStatus = (
            firstErr as { status?: number } | null | undefined
          )?.status;
          if (
            retryOnConflict &&
            firstStatus === 409 &&
            expectedRev !== undefined &&
            targetIds.some((id) => isRowCurrent(id))
          ) {
            res = await sendRequest(undefined);
          } else {
            throw firstErr;
          }
        }
        if (typeof res.segments_revision === "number") {
          advanceLocalSegmentsRevision(classroomId, res.segments_revision);
        }
        const savedSpeaker = res.segment.speaker?.trim() || null;
        for (const id of targetIds) {
          confirmedSpeakerBySegRef.current.set(`${classroomId}:${id}`, savedSpeaker);
        }
        await clearPendingIfMatchingToken();
        if (currentRef.current?.id !== classroomId) return true;
        updateSegments((rows) => {
          let changed = false;
          const next = rows.map((row) => {
            if (!targetIdSet.has(row.id) || !isRowCurrent(row.id)) return row;
            const updated = patchRowSpeaker(row, savedSpeaker);
            if (updated !== row) changed = true;
            return updated;
          });
          return changed ? next : rows;
        });
        return true;
      } catch (e) {
        const status = (e as { status?: unknown } | null | undefined)?.status;
        const isTransient =
          typeof status !== "number" || status === 0 || status >= 500;
        if (isTransient) {
          report(e);
          return false;
        }
        await clearPendingIfMatchingToken();
        if (currentRef.current?.id === classroomId) {
          updateSegments((rows) => {
            let changed = false;
            const next = rows.map((row) => {
              const segKey = `${classroomId}:${row.id}`;
              if (
                !targetIdSet.has(row.id) ||
                !isRowCurrent(row.id) ||
                !confirmedSpeakerBySegRef.current.has(segKey)
              ) {
                return row;
              }
              const reverted = patchRowSpeaker(
                row,
                confirmedSpeakerBySegRef.current.get(segKey),
              );
              if (reverted !== row) changed = true;
              return reverted;
            });
            return changed ? next : rows;
          });
        }
        if (status === 409) {
          void refreshSegmentsForConflict(anchorId).catch(() => {});
        }
        report(e);
        throw e;
      }
    },
    [
      advanceLocalSegmentsRevision,
      getExpectedSegmentsRevisionForEdit,
      getJournal,
      refreshSegmentsForConflict,
      report,
      updateSegments,
    ],
  );

  const launchSpeakerPatch = useCallback(
    (params: {
      classroomId: string;
      anchorId: string;
      targetIds: string[];
      speaker: string | null;
      token: number;
      retryOnConflict?: boolean;
    }) => {
      const pendingKey = journalKey(params.classroomId, params.anchorId);
      for (const id of params.targetIds) {
        inFlightSpeakerTargetsRef.current.add(`${params.classroomId}:${id}`);
      }
      let succeeded = false;
      const task = (async () => {
        try {
          succeeded = await applySpeakerPatch(params);
          return succeeded;
        } finally {
          for (const id of params.targetIds) {
            inFlightSpeakerTargetsRef.current.delete(`${params.classroomId}:${id}`);
          }
          for (const id of params.targetIds) {
            const segKey = `${params.classroomId}:${id}`;
            if (
              !inFlightSpeakerTargetsRef.current.has(segKey) &&
              !hasPendingSpeakerForSeg(params.classroomId, id)
            ) {
              confirmedSpeakerBySegRef.current.delete(segKey);
            }
          }
          const hasOtherRunnable = [
            ...pendingSpeakerAssignmentsRef.current.entries(),
          ].some(
            ([key, entry]) =>
              entry.classroomId === params.classroomId &&
              (succeeded || key !== pendingKey || entry.token !== params.token),
          );
          if (hasOtherRunnable) {
            void flushPendingSpeakerAssignmentsRef.current(params.classroomId);
          }
        }
      })().finally(() => {
        speakerPatchInFlightRef.current.delete(task);
      });
      speakerPatchInFlightRef.current.add(task);
      return task;
    },
    [applySpeakerPatch, hasPendingSpeakerForSeg],
  );

  const flushPendingSpeakerAssignments = useCallback(
    async (classroomId?: string): Promise<boolean> => {
      const attemptedTokens = new Map<string, number>();
      let allSucceeded = true;
      while (true) {
        const launched: Promise<boolean>[] = [];
        for (const [key, entry] of [...pendingSpeakerAssignmentsRef.current]) {
          if (classroomId && entry.classroomId !== classroomId) continue;
          if (speakerJournalWriteKeysRef.current.has(key)) continue;
          if (attemptedTokens.get(key) === entry.token) continue;
          const stillUnpersisted = entry.targetIds.some(
            (id) =>
              queue.current.get(id)?.classroomId === entry.classroomId ||
              quarantinedRef.current.some(
                (q) => q.classroomId === entry.classroomId && q.segment.id === id,
              ),
          );
          if (stillUnpersisted) continue;
          const hasInFlightTarget = entry.targetIds.some((id) =>
            inFlightSpeakerTargetsRef.current.has(`${entry.classroomId}:${id}`),
          );
          if (hasInFlightTarget) continue;
          const stillCurrent = entry.targetIds.some(
            (id) =>
              speakerAssignTokenBySegRef.current.get(
                `${entry.classroomId}:${id}`,
              ) === entry.token,
          );
          if (!stillCurrent) {
            pendingSpeakerAssignmentsRef.current.delete(key);
            void getJournal()
              .ackPendingSpeaker(entry.classroomId, entry.anchorId, entry.token)
              .catch(() => undefined);
            for (const id of entry.targetIds) {
              const segKey = `${entry.classroomId}:${id}`;
              if (
                !inFlightSpeakerTargetsRef.current.has(segKey) &&
                !hasPendingSpeakerForSeg(entry.classroomId, id)
              ) {
                confirmedSpeakerBySegRef.current.delete(segKey);
              }
            }
            continue;
          }
          attemptedTokens.set(key, entry.token);
          launched.push(
            launchSpeakerPatch({
              ...entry,
              retryOnConflict: true,
            }),
          );
        }
        const inFlight = [...speakerPatchInFlightRef.current];
        if (!launched.length && !inFlight.length) break;
        const settled = await Promise.allSettled([
          ...new Set([...launched, ...inFlight]),
        ]);
        for (const outcome of settled) {
          if (outcome.status === "rejected" || outcome.value === false) {
            allSucceeded = false;
          }
        }
        const hasRunnablePending = [
          ...pendingSpeakerAssignmentsRef.current.entries(),
        ].some(
          ([key, entry]) =>
            (!classroomId || entry.classroomId === classroomId) &&
            !speakerJournalWriteKeysRef.current.has(key) &&
            attemptedTokens.get(key) !== entry.token &&
            !entry.targetIds.some(
              (id) =>
                queue.current.get(id)?.classroomId === entry.classroomId ||
                quarantinedRef.current.some(
                  (q) =>
                    q.classroomId === entry.classroomId && q.segment.id === id,
                ) ||
                inFlightSpeakerTargetsRef.current.has(
                  `${entry.classroomId}:${id}`,
                ),
            ),
        );
        if (!hasRunnablePending && speakerPatchInFlightRef.current.size === 0) {
          break;
        }
      }
      const hasRemainingPending = [
        ...pendingSpeakerAssignmentsRef.current.values(),
      ].some((entry) => !classroomId || entry.classroomId === classroomId);
      return allSucceeded && !hasRemainingPending;
    },
    [getJournal, hasPendingSpeakerForSeg, launchSpeakerPatch],
  );
  useEffect(() => {
    flushPendingSpeakerAssignmentsRef.current = flushPendingSpeakerAssignments;
  }, [flushPendingSpeakerAssignments]);

  const assignSegmentSpeaker = useCallback(
    async (segment: Segment, speaker: string | null) => {
      const normalized = speaker?.trim() || null;
      const currentAnchor = segmentsRef.current.find(
        (row) => row.id === segment.id,
      );
      const targetIds = [
        ...new Set<string>([
          segment.id,
          ...(segment.translation_group ?? []),
          ...(currentAnchor?.translation_group ?? []),
        ]),
      ];
      const targetIdSet = new Set(targetIds);
      const active = currentRef.current;
      const scopeKey = active?.id ?? "__demo__";
      const token = ++speakerAssignSeqRef.current;
      for (const id of targetIds) {
        speakerAssignTokenBySegRef.current.set(`${scopeKey}:${id}`, token);
      }
      if (active && !demo) {
        for (const row of segmentsRef.current) {
          if (!targetIdSet.has(row.id)) continue;
          const segKey = `${active.id}:${row.id}`;
          if (!confirmedSpeakerBySegRef.current.has(segKey)) {
            confirmedSpeakerBySegRef.current.set(
              segKey,
              row.speaker?.trim() || null,
            );
          }
        }
      }
      updateSegments((rows) =>
        rows.map((row) => {
          if (!targetIdSet.has(row.id)) return row;
          if (normalized) {
            return row.speaker === normalized
              ? row
              : { ...row, speaker: normalized };
          }
          if (row.speaker === undefined) return row;
          const rest = { ...row };
          delete rest.speaker;
          return rest;
        }),
      );
      if (active && semantic.current && semanticId.current === active.id) {
        semantic.current.invalidateSpeakers?.(targetIds);
      }

      if (!active || demo) return;

      for (const [key, existing] of [...pendingSpeakerAssignmentsRef.current]) {
        if (existing.classroomId !== active.id) continue;
        if (
          existing.targetIds.some((id) => targetIdSet.has(id)) &&
          !existing.targetIds.some(
            (id) =>
              speakerAssignTokenBySegRef.current.get(`${active.id}:${id}`) ===
              existing.token,
          )
        ) {
          pendingSpeakerAssignmentsRef.current.delete(key);
          void getJournal()
            .ackPendingSpeaker(
              existing.classroomId,
              existing.anchorId,
              existing.token,
            )
            .catch(() => undefined);
        }
      }

      const pendingKey = journalKey(active.id, segment.id);
      const pendingEntry: PendingSpeakerEntry = {
        key: pendingKey,
        classroomId: active.id,
        anchorId: segment.id,
        targetIds,
        speaker: normalized,
        token,
        updatedAt: Date.now(),
      };
      pendingSpeakerAssignmentsRef.current.set(pendingKey, pendingEntry);
      speakerJournalWriteKeysRef.current.set(pendingKey, token);
      try {
        await getJournal()
          .putPendingSpeaker(pendingEntry)
          .catch(() => undefined);
      } finally {
        if (speakerJournalWriteKeysRef.current.get(pendingKey) === token) {
          speakerJournalWriteKeysRef.current.delete(pendingKey);
        }
      }

      const stillCurrent = targetIds.some(
        (id) =>
          speakerAssignTokenBySegRef.current.get(`${active.id}:${id}`) === token,
      );
      if (!stillCurrent) return;

      const hasUnpersisted = targetIds.some(
        (id) =>
          queue.current.get(id)?.classroomId === active.id ||
          quarantinedRef.current.some(
            (q) => q.classroomId === active.id && q.segment.id === id,
          ),
      );
      const hasInFlightTarget = targetIds.some((id) =>
        inFlightSpeakerTargetsRef.current.has(`${active.id}:${id}`),
      );
      if (hasUnpersisted || hasInFlightTarget) {
        if (hasUnpersisted) {
          void flush();
        }
        return;
      }

      const task = launchSpeakerPatch({
        classroomId: active.id,
        anchorId: segment.id,
        targetIds,
        speaker: normalized,
        token,
        retryOnConflict: true,
      });
      await task;
    },
    [demo, flush, getJournal, launchSpeakerPatch, updateSegments],
  );

  const hasPendingBookmarkForSeg = useCallback(
    (classroomId: string, segId: string) => {
      for (const entry of pendingBookmarkTogglesRef.current.values()) {
        if (
          entry.classroomId === classroomId &&
          entry.targetIds.includes(segId)
        ) {
          return true;
        }
      }
      return false;
    },
    [],
  );

  const applyBookmarkPatch = useCallback(
    async ({
      classroomId,
      anchorId,
      targetIds,
      bookmarked,
      token,
      retryOnConflict = false,
    }: {
      classroomId: string;
      anchorId: string;
      targetIds: string[];
      bookmarked: boolean;
      token: number;
      retryOnConflict?: boolean;
    }): Promise<boolean> => {
      const targetIdSet = new Set(targetIds);
      const pendingKey = journalKey(classroomId, anchorId);
      const isRowCurrent = (rowId: string) =>
        bookmarkToggleTokenBySegRef.current.get(`${classroomId}:${rowId}`) ===
        token;
      const patchRowBookmark = (row: Segment, nextFlag: boolean): Segment => {
        if (nextFlag) {
          return row.bookmarked ? row : { ...row, bookmarked: true };
        }
        if (!row.bookmarked) return row;
        const rest = { ...row };
        delete rest.bookmarked;
        return rest;
      };
      const clearPendingIfMatchingToken = async () => {
        const queued = pendingBookmarkTogglesRef.current.get(pendingKey);
        if (queued && queued.token === token) {
          pendingBookmarkTogglesRef.current.delete(pendingKey);
        }
        await getJournal()
          .ackPendingBookmark(classroomId, anchorId, token)
          .catch(() => undefined);
      };
      const sendRequest = (expectedRev: number | undefined) =>
        api<SegmentEditPatchResult>(
          `/api/classrooms/${encodeURIComponent(classroomId)}/segments/${encodeURIComponent(anchorId)}`,
          {
            method: "PATCH",
            body: JSON.stringify({
              bookmarked,
              ...(expectedRev !== undefined
                ? { expected_segments_revision: expectedRev }
                : {}),
            }),
          },
        );

      try {
        const expectedRev =
          currentRef.current?.id === classroomId
            ? getExpectedSegmentsRevisionForEdit()
            : undefined;
        let res: SegmentEditPatchResult;
        try {
          res = await sendRequest(expectedRev);
        } catch (firstErr) {
          const firstStatus = (
            firstErr as { status?: number } | null | undefined
          )?.status;
          if (
            retryOnConflict &&
            firstStatus === 409 &&
            expectedRev !== undefined &&
            targetIds.some((id) => isRowCurrent(id))
          ) {
            const refreshed = await refreshSegmentsForConflict(anchorId).catch(
              () => null,
            );
            try {
              res = await sendRequest(refreshed?.segmentsRevision);
            } catch (secondErr) {
              const secondStatus = (
                secondErr as { status?: number } | null | undefined
              )?.status;
              if (
                secondStatus === 409 &&
                refreshed?.segmentsRevision !== undefined &&
                targetIds.some((id) => isRowCurrent(id))
              ) {
                res = await sendRequest(undefined);
              } else {
                throw secondErr;
              }
            }
          } else {
            throw firstErr;
          }
        }
        if (typeof res.segments_revision === "number") {
          advanceLocalSegmentsRevision(classroomId, res.segments_revision);
        }
        const savedBookmarked = Boolean(res.segment.bookmarked);
        for (const id of targetIds) {
          confirmedBookmarkBySegRef.current.set(
            `${classroomId}:${id}`,
            savedBookmarked,
          );
        }
        await clearPendingIfMatchingToken();
        if (currentRef.current?.id !== classroomId) return true;
        updateSegments((rows) => {
          let changed = false;
          const next = rows.map((row) => {
            if (!targetIdSet.has(row.id) || !isRowCurrent(row.id)) return row;
            const updated = patchRowBookmark(row, savedBookmarked);
            if (updated !== row) changed = true;
            return updated;
          });
          return changed ? next : rows;
        });
        return true;
      } catch (e) {
        const status = (e as { status?: unknown } | null | undefined)?.status;
        const isTransient =
          typeof status !== "number" ||
          status === 0 ||
          status === 401 ||
          status === 408 ||
          status === 429 ||
          status >= 500;
        if (isTransient) {
          report(e);
          return false;
        }
        await clearPendingIfMatchingToken();
        if (currentRef.current?.id === classroomId) {
          updateSegments((rows) => {
            let changed = false;
            const next = rows.map((row) => {
              const segKey = `${classroomId}:${row.id}`;
              if (
                !targetIdSet.has(row.id) ||
                !isRowCurrent(row.id) ||
                !confirmedBookmarkBySegRef.current.has(segKey)
              ) {
                return row;
              }
              const reverted = patchRowBookmark(
                row,
                Boolean(confirmedBookmarkBySegRef.current.get(segKey)),
              );
              if (reverted !== row) changed = true;
              return reverted;
            });
            return changed ? next : rows;
          });
        }
        if (status === 409) {
          void refreshSegmentsForConflict(anchorId).catch(() => {});
        }
        report(e);
        return false;
      }
    },
    [
      advanceLocalSegmentsRevision,
      getExpectedSegmentsRevisionForEdit,
      getJournal,
      refreshSegmentsForConflict,
      report,
      updateSegments,
    ],
  );

  const launchBookmarkPatch = useCallback(
    (params: {
      classroomId: string;
      anchorId: string;
      targetIds: string[];
      bookmarked: boolean;
      token: number;
      retryOnConflict?: boolean;
    }) => {
      const pendingKey = journalKey(params.classroomId, params.anchorId);
      for (const id of params.targetIds) {
        inFlightBookmarkTargetsRef.current.add(`${params.classroomId}:${id}`);
      }
      let succeeded = false;
      const task = (async () => {
        try {
          succeeded = await applyBookmarkPatch(params);
          return succeeded;
        } finally {
          for (const id of params.targetIds) {
            inFlightBookmarkTargetsRef.current.delete(
              `${params.classroomId}:${id}`,
            );
          }
          for (const id of params.targetIds) {
            const segKey = `${params.classroomId}:${id}`;
            if (
              !inFlightBookmarkTargetsRef.current.has(segKey) &&
              !hasPendingBookmarkForSeg(params.classroomId, id)
            ) {
              confirmedBookmarkBySegRef.current.delete(segKey);
            }
          }
          const hasOtherRunnable = [
            ...pendingBookmarkTogglesRef.current.entries(),
          ].some(
            ([key, entry]) =>
              entry.classroomId === params.classroomId &&
              (succeeded || key !== pendingKey || entry.token !== params.token),
          );
          if (hasOtherRunnable) {
            void flushPendingBookmarkTogglesRef.current(params.classroomId);
          }
        }
      })().finally(() => {
        bookmarkPatchInFlightRef.current.delete(task);
      });
      bookmarkPatchInFlightRef.current.add(task);
      return task;
    },
    [applyBookmarkPatch, hasPendingBookmarkForSeg],
  );

  const flushPendingBookmarkToggles = useCallback(
    async (classroomId?: string): Promise<boolean> => {
      const attemptedTokens = new Map<string, number>();
      let allSucceeded = true;
      while (true) {
        const launched: Promise<boolean>[] = [];
        for (const [key, entry] of [...pendingBookmarkTogglesRef.current]) {
          if (classroomId && entry.classroomId !== classroomId) continue;
          if (bookmarkJournalWriteKeysRef.current.has(key)) continue;
          if (attemptedTokens.get(key) === entry.token) continue;
          const stillUnpersisted = entry.targetIds.some(
            (id) =>
              queue.current.get(id)?.classroomId === entry.classroomId ||
              quarantinedRef.current.some(
                (q) => q.classroomId === entry.classroomId && q.segment.id === id,
              ),
          );
          if (stillUnpersisted) continue;
          const hasInFlightTarget = entry.targetIds.some((id) =>
            inFlightBookmarkTargetsRef.current.has(`${entry.classroomId}:${id}`),
          );
          if (hasInFlightTarget) continue;
          const stillCurrent = entry.targetIds.some(
            (id) =>
              bookmarkToggleTokenBySegRef.current.get(
                `${entry.classroomId}:${id}`,
              ) === entry.token,
          );
          if (!stillCurrent) {
            pendingBookmarkTogglesRef.current.delete(key);
            void getJournal()
              .ackPendingBookmark(entry.classroomId, entry.anchorId, entry.token)
              .catch(() => undefined);
            for (const id of entry.targetIds) {
              const segKey = `${entry.classroomId}:${id}`;
              if (
                !inFlightBookmarkTargetsRef.current.has(segKey) &&
                !hasPendingBookmarkForSeg(entry.classroomId, id)
              ) {
                confirmedBookmarkBySegRef.current.delete(segKey);
              }
            }
            continue;
          }
          attemptedTokens.set(key, entry.token);
          launched.push(
            launchBookmarkPatch({
              ...entry,
              retryOnConflict: true,
            }),
          );
        }
        const inFlight = [...bookmarkPatchInFlightRef.current];
        if (!launched.length && !inFlight.length) break;
        const settled = await Promise.allSettled([
          ...new Set([...launched, ...inFlight]),
        ]);
        for (const outcome of settled) {
          if (outcome.status === "rejected" || outcome.value === false) {
            allSucceeded = false;
          }
        }
        const hasRunnablePending = [
          ...pendingBookmarkTogglesRef.current.entries(),
        ].some(
          ([key, entry]) =>
            (!classroomId || entry.classroomId === classroomId) &&
            !bookmarkJournalWriteKeysRef.current.has(key) &&
            attemptedTokens.get(key) !== entry.token &&
            !entry.targetIds.some(
              (id) =>
                queue.current.get(id)?.classroomId === entry.classroomId ||
                quarantinedRef.current.some(
                  (q) =>
                    q.classroomId === entry.classroomId && q.segment.id === id,
                ) ||
                inFlightBookmarkTargetsRef.current.has(
                  `${entry.classroomId}:${id}`,
                ),
            ),
        );
        if (!hasRunnablePending && bookmarkPatchInFlightRef.current.size === 0) {
          break;
        }
      }
      const hasRemainingPending = [
        ...pendingBookmarkTogglesRef.current.values(),
      ].some((entry) => !classroomId || entry.classroomId === classroomId);
      return allSucceeded && !hasRemainingPending;
    },
    [getJournal, hasPendingBookmarkForSeg, launchBookmarkPatch],
  );
  useEffect(() => {
    flushPendingBookmarkTogglesRef.current = flushPendingBookmarkToggles;
  }, [flushPendingBookmarkToggles]);

  const toggleSegmentBookmark = useCallback(
    async (segment: Segment, nextBookmarked: boolean) => {
      const currentAnchor = segmentsRef.current.find(
        (row) => row.id === segment.id,
      );
      const targetIds = [
        ...new Set<string>([
          segment.id,
          ...(segment.translation_group ?? []),
          ...(currentAnchor?.translation_group ?? []),
        ]),
      ];
      const targetIdSet = new Set(targetIds);
      const active = currentRef.current;
      const scopeKey = active?.id ?? "__demo__";
      const token = ++bookmarkToggleSeqRef.current;
      for (const id of targetIds) {
        bookmarkToggleTokenBySegRef.current.set(`${scopeKey}:${id}`, token);
      }
      if (active && !demo) {
        for (const row of segmentsRef.current) {
          if (!targetIdSet.has(row.id)) continue;
          const segKey = `${active.id}:${row.id}`;
          if (!confirmedBookmarkBySegRef.current.has(segKey)) {
            confirmedBookmarkBySegRef.current.set(
              segKey,
              Boolean(row.bookmarked),
            );
          }
        }
      }
      updateSegments((rows) =>
        rows.map((row) => {
          if (!targetIdSet.has(row.id)) return row;
          if (nextBookmarked) {
            return row.bookmarked ? row : { ...row, bookmarked: true };
          }
          if (!row.bookmarked) return row;
          const rest = { ...row };
          delete rest.bookmarked;
          return rest;
        }),
      );

      if (!active || demo) return;

      for (const [key, existing] of [...pendingBookmarkTogglesRef.current]) {
        if (existing.classroomId !== active.id) continue;
        if (
          existing.targetIds.some((id) => targetIdSet.has(id)) &&
          !existing.targetIds.some(
            (id) =>
              bookmarkToggleTokenBySegRef.current.get(`${active.id}:${id}`) ===
              existing.token,
          )
        ) {
          pendingBookmarkTogglesRef.current.delete(key);
          void getJournal()
            .ackPendingBookmark(
              existing.classroomId,
              existing.anchorId,
              existing.token,
            )
            .catch(() => undefined);
        }
      }

      const pendingKey = journalKey(active.id, segment.id);
      const pendingEntry: PendingBookmarkEntry = {
        key: pendingKey,
        classroomId: active.id,
        anchorId: segment.id,
        targetIds,
        bookmarked: nextBookmarked,
        token,
        updatedAt: Date.now(),
      };
      pendingBookmarkTogglesRef.current.set(pendingKey, pendingEntry);
      bookmarkJournalWriteKeysRef.current.set(pendingKey, token);
      try {
        await getJournal()
          .putPendingBookmark(pendingEntry)
          .catch(() => undefined);
      } finally {
        if (bookmarkJournalWriteKeysRef.current.get(pendingKey) === token) {
          bookmarkJournalWriteKeysRef.current.delete(pendingKey);
        }
      }

      const stillCurrent = targetIds.some(
        (id) =>
          bookmarkToggleTokenBySegRef.current.get(`${active.id}:${id}`) ===
          token,
      );
      if (!stillCurrent) return;

      const hasUnpersisted = targetIds.some(
        (id) =>
          queue.current.get(id)?.classroomId === active.id ||
          quarantinedRef.current.some(
            (q) => q.classroomId === active.id && q.segment.id === id,
          ),
      );
      const hasInFlightTarget = targetIds.some((id) =>
        inFlightBookmarkTargetsRef.current.has(`${active.id}:${id}`),
      );
      if (hasUnpersisted || hasInFlightTarget) {
        if (hasUnpersisted) {
          void flush();
        }
        return;
      }

      const task = launchBookmarkPatch({
        classroomId: active.id,
        anchorId: segment.id,
        targetIds,
        bookmarked: nextBookmarked,
        token,
        retryOnConflict: true,
      });
      await task;
    },
    [demo, flush, getJournal, launchBookmarkPatch, updateSegments],
  );

  const renameSpeakerLabel = useCallback(
    async (speakerId: string, displayName: string) => {
      const active = currentRef.current;
      const cleaned = displayName.trim();
      if (!active && demo) {
        setDemoSpeakerLabels((prev) => {
          const next = { ...prev };
          if (cleaned) {
            next[speakerId] = cleaned;
          } else {
            delete next[speakerId];
          }
          return next;
        });
        return;
      }
      if (!active) return;

      if (demo) {
        const nextLabels: SpeakerLabels = {
          ...(active.speaker_labels ?? {}),
        };
        if (cleaned) {
          nextLabels[speakerId] = cleaned;
        } else {
          delete nextLabels[speakerId];
        }
        const optimistic: Classroom = {
          ...active,
          speaker_labels: nextLabels,
        };
        currentRef.current = optimistic;
        setCurrent(optimistic);
        setClassrooms((rows) =>
          rows.map((row) => (row.id === active.id ? optimistic : row)),
        );
        return;
      }

      const classroomId = active.id;
      const queue =
        speakerLabelQueueRef.current ??
        (speakerLabelQueueRef.current = new SpeakerLabelRenameQueue());
      await queue.enqueue({
        classroomId,
        speakerId,
        displayName,
        getClassroom: () =>
          currentRef.current?.id === classroomId ? currentRef.current : null,
        sendPatch: (id, speakerLabelsPayload, speakerLabelsRevision) =>
          api<Classroom>(
            `/api/classrooms/${encodeURIComponent(id)}/speakers`,
            {
              method: "PATCH",
              body: JSON.stringify({
                speaker_labels: speakerLabelsPayload,
                speaker_labels_revision: speakerLabelsRevision,
              }),
            },
          ),
        refreshLatest: async (id) => {
          const fresh = await api<ClassroomData>(
            `/api/classrooms/${encodeURIComponent(id)}?segments=0`,
          );
          return fresh.classroom;
        },
        applyUpdate: (id, update) => {
          if (currentRef.current?.id === id) {
            const latest = currentRef.current;
            const nextClassroom: Classroom = {
              ...latest,
              speaker_labels: update.speaker_labels,
              ...(update.speaker_labels_revision !== undefined
                ? { speaker_labels_revision: update.speaker_labels_revision }
                : {}),
            };
            currentRef.current = nextClassroom;
            setCurrent(nextClassroom);
          }
          setClassrooms((rows) =>
            rows.map((row) =>
              row.id === id
                ? {
                    ...row,
                    speaker_labels: update.speaker_labels,
                    ...(update.speaker_labels_revision !== undefined
                      ? {
                          speaker_labels_revision:
                            update.speaker_labels_revision,
                        }
                      : {}),
                  }
                : row,
            ),
          );
        },
        onError: (e) => {
          report(e);
        },
        rejectOnError: true,
      });
    },
    [demo, report],
  );
  return {
    settings,
    setSettings,
    persistSettings,
    clearSettings,
    classrooms,
    current,
    speakerLabels,
    availableSpeakers,
    assignSegmentSpeaker,
    toggleSegmentBookmark,
    renameSpeakerLabel,
    segments: visibleSegments,
    rawSegments: segments,
    analyses,
    prependAnalysis,
    notes,
    setNotes,
    dirty,
    notesSaveState,
    notesLocalDraftState,
    notesError,
    notesErrorInfo,
    notesConflict,
    journalStorageState,
    retryQuarantinedSegment,
    dismissQuarantinedSegment,
    reauthenticate,
    reauthenticating,
    error,
    errorInfo,
    setError,
    setErrorInfo,
    busy,
    importing,
    status,
    activeMode: status === "idle" ? settings.mode : activeMode,
    fallbackActive,
    failoverProbeState,
    interim,
    subscribeLevel,
    getLevel,
    elapsedBase,
    recordingStartedAt,
    getCurrentElapsedMs,
    demo,
    unsaved,
    activeUnsaved: syncScope.activeUnsaved,
    backgroundUnsaved: syncScope.backgroundUnsaved,
    blockingUnsaved: syncScope.blockingUnsaved,
    quarantined,
    activeRetryableQuarantined: syncScope.activeRetryableQuarantined,
    backgroundRetryableQuarantined: syncScope.backgroundRetryableQuarantined,
    orphaned404Quarantined: syncScope.orphaned404Quarantined,
    retryableQuarantinedCount: syncScope.retryableQuarantinedCount,
    orphaned404Count: syncScope.orphaned404Count,
    syncScope,
    hasTranslationErrors,
    syncPaused,
    activeSyncPaused: syncScope.activeSyncPaused,
    pausedClassroomCount: syncScope.pausedClassroomCount,
    backgroundPausedCount: syncScope.backgroundPausedCount,
    translationPending,
    draftPending,
    refining,
    refiningSegmentIds,
    unpersistedSegmentIds,
    getExpectedSegmentsRevisionForEdit,
    markSegmentEdited,
    cancelSegmentEdit,
    applySegmentEditOptimistic,
    commitSegmentEditResult,
    refreshSegmentsForConflict,
    streamCharacters,
    thinkingActive,
    devices,
    capturePaused,
    captureAlert,
    audioStorageWarning,
    dismissAudioStorageWarning,
    loadClassroom,
    newClassroom,
    prepareRename,
    applyRenamedClassroom,
    start,
    importMedia,
    cancelImport,
    cancelConnect,
    stop,
    resumeCapture,
    retryLiveNow,
    dismissCaptureAlert,
    saveNotes,
    flushNotes,
    discardNotes,
    hasPendingNotes,
    showDemo,
    exporting,
    exportError,
    clearExportError,
    retryExport,
    exportClassroom,
    exportLocalSnapshot,
    exportOrphanedQuarantined,
    exportBackgroundRetryableQuarantined,
    retryQuarantinedGroup,
    dismissOrphanedQuarantined,
    retryTranslation,
    refreshDevices,
    drainPendingSaves: drainAllSaves,
    flush: retrySync,
    retryQuarantined: retrySync,
  };
}
