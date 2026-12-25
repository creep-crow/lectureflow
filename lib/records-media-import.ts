import type { Settings } from "@/hooks/use-classroom";
import { api } from "@/lib/classroom-client";
import type { Classroom, Segment } from "@/lib/classroom-types";
import { translationKeys } from "@/lib/connection-preferences";
import {
  FastTranslator,
  applyRefinement,
  snapshotMatches,
} from "@/lib/fast-translation";
import {
  decodeAndResampleMedia,
  isAbortError,
  slicePcmIntoChunks,
  transcribeMediaChunks,
  type ImportPreview,
  type ImportProgressEvent,
  type ImportRunResult,
} from "@/lib/media-import";
import { computeBackoffDelay } from "@/lib/mic-capture";
import {
  clampSegmentOffset,
  drainSaves,
  flushSegmentBatch,
  normalizeSegmentForSave,
  type QueuedSegmentItem,
} from "@/lib/save-queue";
import {
  createSegmentJournal,
  journalKey,
  type SegmentJournal,
} from "@/lib/segment-journal";
import { splitFinalizedUtterance } from "@/lib/segment-sync";
import type { TranslationGroup } from "@/lib/semantic-translation";
import { translationApi } from "@/lib/translation-client";
import {
  translationStageOptions,
  type TranslationStage,
} from "@/lib/translation-config";
import { TranslationKeyPool } from "@/lib/translation-key-pool";

const DEFAULT_SAVE_MAX_ATTEMPTS = 4;
const DEFAULT_SAVE_BASE_DELAY_MS = 500;
const DEFAULT_SAVE_MAX_DELAY_MS = 4000;
const DEFAULT_SAVE_FLUSH_INTERVAL_MS = 4000;

export type RecordsImportSaveRetryOptions = {
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  flushIntervalMs?: number;
};

export type RecordsImportParams = {
  file: File;
  title: string;
  settings: Settings;
  signal: AbortSignal;
  onProgress: (event: ImportProgressEvent) => void;
  journal?: SegmentJournal;
  saveRetry?: RecordsImportSaveRetryOptions;
};

type QueuedRecordsSegment = QueuedSegmentItem & {
  persistedPromise: Promise<boolean>;
  persisted?: boolean;
  attempts: number;
};

type FlushOnceResult = {
  ok: boolean;
  progressed: boolean;
  error?: unknown;
};

function isRetryableSaveError(error: unknown): boolean {
  if (isAbortError(error)) return false;
  if (
    error &&
    typeof error === "object" &&
    "status" in error &&
    typeof (error as { status?: unknown }).status === "number"
  ) {
    const status = (error as { status: number }).status;
    return status === 0 || status === 408 || status === 429 || status >= 500;
  }
  return true;
}

function sleepWithAbort(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(!signal.aborted);
    }, Math.max(0, ms));
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function waitWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal,
): Promise<{ aborted: true } | { aborted: false; value: T }> {
  if (signal.aborted) {
    void promise.catch(() => {});
    return { aborted: true };
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      void promise.catch(() => {});
      resolve({ aborted: true });
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        if (signal.aborted) {
          resolve({ aborted: true });
        } else {
          resolve({ aborted: false, value });
        }
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        if (signal.aborted) {
          resolve({ aborted: true });
        } else {
          reject(err);
        }
      },
    );
  });
}

export async function runRecordsMediaImport(
  params: RecordsImportParams,
): Promise<ImportRunResult> {
  const { file, title, settings, signal, onProgress } = params;
  const trimmedTitle = title.trim() || "导入的英语课堂";

  onProgress({
    phase: "decoding",
    completedChunks: 0,
    currentChunk: 0,
    totalChunks: 0,
    savedSegments: 0,
    queuedSegments: 0,
    failedTranslations: 0,
    transcribedSegments: 0,
  });

  const decoded = await decodeAndResampleMedia(file, { signal });
  const chunks = slicePcmIntoChunks(decoded.pcm, {
    sampleRate: decoded.sampleRate,
  });

  if (signal.aborted) {
    return {
      classroomId: null,
      phase: "cancelled",
      savedSegments: 0,
      queuedSegments: 0,
      failedTranslations: 0,
      transcribedSegments: 0,
      cancelled: true,
    };
  }

  const classroom = await api<Classroom>("/api/classrooms", {
    method: "POST",
    signal,
    body: JSON.stringify({ title: trimmedTitle }),
  });

  const classroomId = classroom.id;
  const activeJournal = params.journal ?? createSegmentJournal();
  const ownsJournal = !params.journal;
  const journalOps = new Set<Promise<unknown>>();
  const trackJournalOp = <T,>(op: Promise<T>): Promise<T> => {
    journalOps.add(op);
    void op.finally(() => {
      journalOps.delete(op);
    });
    return op;
  };
  let nextVersion = 0;
  let nextSeq = 0;
  const seqById = new Map<string, number>();
  const latestVersionById = new Map<string, number>();
  let segments: Segment[] = [];
  let lastOffset = 0;
  const acknowledgedIds = new Set<string>();
  const recoverablePendingIds = new Set<string>();
  const inFlightSaveIds = new Set<string>();
  const failedTranslationIds = new Set<string>();
  const unpersistedTranslationIds = new Set<string>();
  const unpersistedSegmentIds = new Set<string>();
  let latestPreview: ImportPreview | undefined;
  let currentChunk = 0;
  let completedChunks = 0;

  const canPersistToReloadableJournal = async (): Promise<boolean> => {
    if (!ownsJournal) return true;
    if (typeof activeJournal.isDurable !== "function") return false;
    try {
      return await activeJournal.isDurable();
    } catch {
      return false;
    }
  };

  const saveMaxAttempts = Math.max(
    1,
    params.saveRetry?.maxAttempts ?? DEFAULT_SAVE_MAX_ATTEMPTS,
  );
  const saveBaseDelayMs = Math.max(
    1,
    params.saveRetry?.baseDelayMs ?? DEFAULT_SAVE_BASE_DELAY_MS,
  );
  const saveMaxDelayMs = Math.max(
    saveBaseDelayMs,
    params.saveRetry?.maxDelayMs ?? DEFAULT_SAVE_MAX_DELAY_MS,
  );
  const saveFlushIntervalMs = Math.max(
    10,
    params.saveRetry?.flushIntervalMs ?? DEFAULT_SAVE_FLUSH_INTERVAL_MS,
  );
  let finished = false;
  const saveQueue = new Map<string, QueuedRecordsSegment>();
  let activeFlush: Promise<FlushOnceResult> | null = null;
  let lastSaveError: unknown;

  const hasRetryableItems = (targets?: ReadonlySet<string>): boolean =>
    [...saveQueue.values()].some(
      (item) =>
        (!targets || targets.has(item.segment.id)) &&
        item.attempts < saveMaxAttempts,
    );

  const hasUnacknowledgedSave = (id: string): boolean =>
    saveQueue.has(id) ||
    recoverablePendingIds.has(id) ||
    inFlightSaveIds.has(id) ||
    unpersistedTranslationIds.has(id) ||
    unpersistedSegmentIds.has(id);

  const getCounts = (options?: { includeInFlight?: boolean }) => {
    const includeInFlight = options?.includeInFlight ?? true;
    const queued = new Set<string>(recoverablePendingIds);
    if (includeInFlight) {
      for (const id of inFlightSaveIds) {
        queued.add(id);
      }
    }
    const failed = new Set<string>(failedTranslationIds);
    for (const id of unpersistedTranslationIds) {
      failed.add(id);
    }
    return {
      savedSegments: acknowledgedIds.size,
      queuedSegments: queued.size,
      failedTranslations: failed.size,
      unpersistedTranslations: unpersistedTranslationIds.size,
      unpersistedSegments: unpersistedSegmentIds.size,
      transcribedSegments: segments.length,
    };
  };

  const keys = translationKeys(settings);
  const pool = new TranslationKeyPool(
    keys,
    settings.translationConcurrency,
  );

  const emitActiveProgress = () => {
    if (finished || signal.aborted) return;
    onProgress({
      phase: completedChunks >= chunks.length ? "translating" : "transcribing",
      durationSeconds: decoded.durationSeconds,
      completedChunks,
      currentChunk,
      totalChunks: chunks.length,
      classroomId,
      ...getCounts(),
      preview: latestPreview,
    });
  };

  const enqueue = (toSave: Segment[]) => {
    for (const seg of toSave) {
      const normalized = normalizeSegmentForSave(seg);
      const version = ++nextVersion;
      let seq = seqById.get(normalized.id);
      if (seq === undefined) {
        seq = ++nextSeq;
        seqById.set(normalized.id, seq);
      }
      latestVersionById.set(normalized.id, version);
      inFlightSaveIds.add(normalized.id);
      unpersistedTranslationIds.delete(normalized.id);
      unpersistedSegmentIds.delete(normalized.id);
      const entry = {
        key: journalKey(classroomId, normalized.id),
        classroomId,
        segment: normalized,
        version,
        seq,
        updatedAt: Date.now(),
      };
      const item: QueuedRecordsSegment = {
        classroomId,
        segment: normalized,
        version,
        seq,
        persistedPromise: Promise.resolve(false),
        attempts: 0,
      };
      item.persistedPromise = trackJournalOp(
        (async () => {
          const reloadable = await canPersistToReloadableJournal();
          if (!reloadable) {
            item.persisted = false;
            if (latestVersionById.get(normalized.id) === version) {
              recoverablePendingIds.delete(normalized.id);
            }
            return false;
          }
          try {
            await activeJournal.putPending(entry);
            item.persisted = true;
            if (
              latestVersionById.get(normalized.id) === version &&
              saveQueue.get(normalized.id)?.version === version
            ) {
              recoverablePendingIds.add(normalized.id);
            }
            return true;
          } catch {
            item.persisted = false;
            if (latestVersionById.get(normalized.id) === version) {
              recoverablePendingIds.delete(normalized.id);
            }
            return false;
          }
        })(),
      );
      saveQueue.set(normalized.id, item);
    }
  };

  const flushOnce = async (): Promise<FlushOnceResult> => {
    if (activeFlush) return activeFlush;
    if (!saveQueue.size || signal.aborted) {
      return { ok: true, progressed: false };
    }
    if (!hasRetryableItems()) {
      return { ok: false, progressed: false, error: lastSaveError };
    }
    const task = (async (): Promise<FlushOnceResult> => {
      try {
        await Promise.all(
          [...saveQueue.values()].map((item) => item.persistedPromise),
        );
        if (signal.aborted || !saveQueue.size) {
          return { ok: !signal.aborted, progressed: false };
        }
        const result = await flushSegmentBatch({
          queue: saveQueue,
          postBatch: async (targetClassroomId, batchSegments) => {
            if (signal.aborted) {
              throw new DOMException("The operation was aborted.", "AbortError");
            }
            const attemptedItems = batchSegments
              .map((seg) => saveQueue.get(seg.id))
              .filter((item): item is QueuedRecordsSegment => Boolean(item));
            try {
              await api(
                `/api/classrooms/${encodeURIComponent(targetClassroomId)}/segments`,
                {
                  method: "POST",
                  signal,
                  body: JSON.stringify({ segments: batchSegments }),
                },
              );
            } catch (err) {
              for (const item of attemptedItems) {
                item.attempts += 1;
              }
              throw err;
            }
          },
          onAck: async (item) => {
            const queued = item as QueuedRecordsSegment;
            if (queued.persisted !== false && !(ownsJournal && finished)) {
              await trackJournalOp(
                activeJournal
                  .ackPending(item.classroomId, item.segment.id, item.version)
                  .catch(() => undefined),
              );
            }
            if (saveQueue.get(item.segment.id)?.version === item.version) {
              saveQueue.delete(item.segment.id);
            }
            if (latestVersionById.get(item.segment.id) === item.version) {
              recoverablePendingIds.delete(item.segment.id);
              inFlightSaveIds.delete(item.segment.id);
              unpersistedTranslationIds.delete(item.segment.id);
              unpersistedSegmentIds.delete(item.segment.id);
            }
            acknowledgedIds.add(item.segment.id);
          },
          onQuarantine: async (item, statusCode, reason) => {
            const current = saveQueue.get(item.segment.id);
            if (current?.version !== item.version) {
              return false;
            }
            if (current.persisted && !(ownsJournal && finished)) {
              await trackJournalOp(
                activeJournal
                  .quarantinePending(
                    {
                      key: journalKey(item.classroomId, item.segment.id),
                      classroomId: item.classroomId,
                      segment: item.segment,
                      status: statusCode,
                      reason,
                      quarantinedAt: Date.now(),
                    },
                    item.version,
                  )
                  .catch(() => false),
              );
            }
            if (saveQueue.get(item.segment.id)?.version === item.version) {
              saveQueue.delete(item.segment.id);
            }
            if (latestVersionById.get(item.segment.id) === item.version) {
              recoverablePendingIds.delete(item.segment.id);
              inFlightSaveIds.delete(item.segment.id);
              if (
                acknowledgedIds.has(item.segment.id) &&
                Boolean(item.segment.chinese)
              ) {
                unpersistedTranslationIds.add(item.segment.id);
              } else if (!acknowledgedIds.has(item.segment.id)) {
                unpersistedSegmentIds.add(item.segment.id);
              }
            }
            return true;
          },
        });
        if (!result.ok && result.error !== undefined) {
          lastSaveError = result.error;
        }
        if (result.progressed) {
          emitActiveProgress();
        }
        return {
          ok: result.ok,
          progressed: result.progressed,
          error: result.error,
        };
      } catch (err) {
        lastSaveError = err;
        return { ok: false, progressed: false, error: err };
      } finally {
        activeFlush = null;
      }
    })();
    activeFlush = task;
    return task;
  };

  const drainWithRetry = async (
    targets?: ReadonlySet<string>,
  ): Promise<boolean> => {
    const hasPendingTargets = () =>
      [...saveQueue.keys()].some((id) => !targets || targets.has(id));

    let backoffAttempt = 0;
    while (!signal.aborted && hasPendingTargets()) {
      if (activeFlush) {
        await activeFlush;
        if (signal.aborted) return false;
        if (!hasPendingTargets()) return true;
      }
      if (!hasRetryableItems(targets)) return false;

      let attemptError: unknown;
      let sawFlushFailure = false;
      const drained = await drainSaves(
        () => saveQueue,
        async () => {
          const outcome = await flushOnce();
          if (!outcome.ok) {
            sawFlushFailure = true;
            attemptError = outcome.error;
            return false;
          }
          return true;
        },
        () => activeFlush !== null,
        targets,
      );

      if (drained || !hasPendingTargets()) return true;
      if (signal.aborted) return false;
      if (!sawFlushFailure) return false;
      if (!hasRetryableItems(targets)) return false;
      if (attemptError !== undefined && !isRetryableSaveError(attemptError)) {
        return false;
      }

      const delay = computeBackoffDelay(backoffAttempt++, {
        baseDelayMs: saveBaseDelayMs,
        maxDelayMs: saveMaxDelayMs,
      });
      const slept = await sleepWithAbort(delay, signal);
      if (!slept) return false;
    }

    return !hasPendingTargets();
  };

  const finalizePendingSaves = async () => {
    const remaining = [...saveQueue.values()];
    if (remaining.length > 0) {
      await Promise.allSettled(remaining.map((item) => item.persistedPromise));
    }
    inFlightSaveIds.clear();
    for (const item of saveQueue.values()) {
      if (latestVersionById.get(item.segment.id) !== item.version) continue;
      if (!item.persisted) {
        recoverablePendingIds.delete(item.segment.id);
        if (
          acknowledgedIds.has(item.segment.id) &&
          Boolean(item.segment.chinese)
        ) {
          unpersistedTranslationIds.add(item.segment.id);
        } else if (!acknowledgedIds.has(item.segment.id)) {
          unpersistedSegmentIds.add(item.segment.id);
        }
      }
    }
  };

  function requestTranslation<T>(
    path: string,
    payload: Record<string, unknown>,
    stage: TranslationStage,
  ) {
    const { thinking, thinkingControl } = translationStageOptions(
      stage,
      settings.translationThinking,
      settings.translationThinkingControl,
    );
    return pool.run((key) =>
      translationApi<T>(
        path,
        {
          method: "POST",
          signal,
          timeoutMs: settings.translationStream || thinking ? 180000 : 55000,
          headers: key ? { "x-translation-key": key } : {},
          body: JSON.stringify({
            ...payload,
            classroomId,
            model: settings.translationModel,
            baseUrl: settings.translationUrl,
            protocol: settings.translationProtocol,
            stream: settings.translationStream,
            thinking,
            thinkingControl,
          }),
        },
        settings.translationStream,
        () => {},
      ),
    );
  }

  const translator = new FastTranslator({
    concurrency: () => pool.concurrency,
    snapshot: () => segments,
    translate: async (fragment, context, lookback) => {
      const result = await requestTranslation<{
        translation: string;
        fidelityPassed?: boolean;
      }>(
        "/api/translate",
        {
          text: fragment.text,
          context,
          ...(lookback.length ? { lookback } : {}),
        },
        "draft",
      );
      return result.fidelityPassed === false
        ? { translation: result.translation, fidelityPassed: false }
        : result.translation;
    },
    refine: async (window) => {
      const result = await requestTranslation<{
        groups: TranslationGroup[];
      }>(
        "/api/translate/segments",
        {
          fragments: window.fragments,
          drafts: window.drafts,
          context: window.context,
          force: true,
        },
        "refine",
      );
      return result.groups;
    },
    onDraft: (fragment, translation) => {
      if (signal.aborted) return;
      failedTranslationIds.delete(fragment.id);
      let updated: Segment | undefined;
      segments = segments.map((s) => {
        if (s.id === fragment.id) {
          updated = {
            ...s,
            chinese: translation,
            translation_group: [],
            translationError: false,
            refinementError: false,
          };
          return updated;
        }
        return s;
      });
      if (updated) {
        enqueue([updated]);
        void flushOnce();
        if (latestPreview && latestPreview.segmentId === updated.id) {
          latestPreview = {
            ...latestPreview,
            chinese: translation,
          };
          emitActiveProgress();
        }
      }
    },
    onRefined: async (window, groups) => {
      if (signal.aborted) return false;
      if (!snapshotMatches(segments, window.expected)) return false;
      const included = new Set(window.expected.map((row) => row.id));
      const drained = await drainWithRetry(included);
      if (signal.aborted) return false;
      if (
        !drained ||
        window.expected.some((row) => hasUnacknowledgedSave(row.id))
      ) {
        throw new Error("初译尚未保存，保留现有译文，请先重试同步。");
      }
      if (!snapshotMatches(segments, window.expected)) return false;
      await api(`/api/classrooms/${encodeURIComponent(classroomId)}/refine`, {
        method: "POST",
        signal,
        body: JSON.stringify({ expected: window.expected, groups }),
      });
      if (signal.aborted || !snapshotMatches(segments, window.expected)) {
        return false;
      }
      segments = applyRefinement(segments, window.expected, groups);
      for (const row of window.expected) {
        failedTranslationIds.delete(row.id);
      }
      return true;
    },
    onPending: () => {},
    onError: (_message, ids) => {
      if (signal.aborted) return;
      for (const id of ids) {
        failedTranslationIds.add(id);
      }
    },
  });

  const flushTimer = setInterval(() => {
    if (!signal.aborted && hasRetryableItems()) {
      void flushOnce();
    }
  }, saveFlushIntervalMs);

  const onAbort = () => {
    clearInterval(flushTimer);
    translator.dispose();
  };
  signal.addEventListener("abort", onAbort, { once: true });

  let saveExhaustedError: unknown = null;
  let completedResult: ImportRunResult | null = null;

  try {
    const summary = await transcribeMediaChunks({
      chunks,
      sampleRate: decoded.sampleRate,
      signal,
      transcribe: async (audio, previousTranscript, reqSignal) => {
        const result = await api<{ text: string }>("/api/gemini/transcribe", {
          method: "POST",
          signal: reqSignal,
          headers: settings.geminiKey
            ? { "x-gemini-key": settings.geminiKey }
            : {},
          body: JSON.stringify({
            audio,
            model: settings.chunkModel,
            classroomId,
            ...(previousTranscript ? { previousTranscript } : {}),
          }),
        });
        return result.text;
      },
      onProgress: (info) => {
        completedChunks = info.completedChunks;
        currentChunk = info.currentChunk;
        onProgress({
          phase: "transcribing",
          durationSeconds: decoded.durationSeconds,
          completedChunks: info.completedChunks,
          currentChunk: info.currentChunk,
          totalChunks: info.totalChunks,
          retrying: info.retrying,
          classroomId,
          ...getCounts(),
          preview: latestPreview,
        });
      },
      onChunkTranscript: ({ text, offsetMs, chunkIndex, totalChunks }) => {
        const nextOffset = clampSegmentOffset(Math.max(lastOffset, offsetMs));
        const parts = splitFinalizedUtterance(text, nextOffset);
        if (!parts.length) return;
        lastOffset = parts[parts.length - 1].offset_ms;
        segments = [...segments, ...parts];
        const lastPart = parts[parts.length - 1];
        latestPreview = {
          segmentId: lastPart.id,
          offsetMs: lastPart.offset_ms,
          english: lastPart.english,
          chinese: "",
        };
        enqueue(parts);
        for (const seg of parts) {
          translator.append({ id: seg.id, text: seg.english });
        }
        void flushOnce();
        onProgress({
          phase: "transcribing",
          durationSeconds: decoded.durationSeconds,
          completedChunks: chunkIndex,
          currentChunk: chunkIndex,
          totalChunks,
          classroomId,
          ...getCounts(),
          preview: latestPreview,
        });
      },
    });

    if (!summary.cancelled && !signal.aborted && segments.length > 0) {
      onProgress({
        phase: "translating",
        durationSeconds: decoded.durationSeconds,
        completedChunks: summary.completedChunks,
        currentChunk: summary.completedChunks,
        totalChunks: summary.totalChunks,
        classroomId,
        ...getCounts(),
        preview: latestPreview,
      });
      const finishOutcome = await waitWithAbort(translator.finish(), signal);
      if (finishOutcome.aborted || signal.aborted) {
        translator.dispose();
      } else {
        await waitWithAbort(drainWithRetry(), signal);
      }
    }

    const cancelled = summary.cancelled || signal.aborted;
    if (cancelled) {
      translator.dispose();
    }
    await finalizePendingSaves();
    const finalCounts = getCounts({ includeInFlight: false });
    if (
      !cancelled &&
      finalCounts.savedSegments === 0 &&
      finalCounts.queuedSegments === 0 &&
      finalCounts.unpersistedSegments > 0
    ) {
      saveExhaustedError = lastSaveError ?? new Error("保存片段失败。");
      finished = true;
      onProgress({
        phase: "error",
        durationSeconds: decoded.durationSeconds,
        completedChunks: summary.completedChunks,
        currentChunk: summary.completedChunks,
        totalChunks: summary.totalChunks,
        classroomId,
        ...finalCounts,
        preview: latestPreview,
      });
    } else {
      const finalPhase: "completed" | "partial" | "cancelled" = cancelled
        ? "cancelled"
        : finalCounts.queuedSegments > 0 ||
            finalCounts.failedTranslations > 0 ||
            finalCounts.unpersistedSegments > 0
          ? "partial"
          : "completed";

      finished = true;
      onProgress({
        phase: finalPhase,
        durationSeconds: decoded.durationSeconds,
        completedChunks: summary.completedChunks,
        currentChunk: summary.completedChunks,
        totalChunks: summary.totalChunks,
        classroomId,
        ...finalCounts,
        preview: latestPreview,
      });

      completedResult = {
        classroomId,
        phase: finalPhase,
        ...finalCounts,
        cancelled,
      };
    }
  } catch (err) {
    if (isAbortError(err) || signal.aborted) {
      translator.dispose();
      await finalizePendingSaves();
      const cancelCounts = getCounts({ includeInFlight: false });
      finished = true;
      onProgress({
        phase: "cancelled",
        durationSeconds: decoded.durationSeconds,
        completedChunks,
        currentChunk,
        totalChunks: chunks.length,
        classroomId,
        ...cancelCounts,
        preview: latestPreview,
      });
      return {
        classroomId,
        phase: "cancelled",
        ...cancelCounts,
        cancelled: true,
      };
    }
    if (segments.length > 0 && saveQueue.size > 0) {
      await waitWithAbort(drainWithRetry(), signal).catch(() => {});
    }
    await finalizePendingSaves();
    const errorCounts = getCounts({ includeInFlight: false });
    finished = true;
    onProgress({
      phase: "error",
      durationSeconds: decoded.durationSeconds,
      completedChunks,
      currentChunk,
      totalChunks: chunks.length,
      classroomId,
      ...errorCounts,
      preview: latestPreview,
    });
    throw err;
  } finally {
    finished = true;
    clearInterval(flushTimer);
    signal.removeEventListener("abort", onAbort);
    translator.dispose();
    pool.dispose?.();
    if (journalOps.size > 0) {
      await Promise.allSettled([...journalOps]);
    }
    if (ownsJournal) {
      activeJournal.close();
    }
  }

  if (saveExhaustedError !== null) {
    throw saveExhaustedError;
  }
  return completedResult!;
}
