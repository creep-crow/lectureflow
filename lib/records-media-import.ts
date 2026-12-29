import type { Settings } from "@/hooks/use-classroom";
import { sleepWithAbort } from "@/lib/abortable-sleep";
import {
  getClassroomAudioStore,
  type ClassroomAudioStore,
} from "@/lib/audio-store";
import { api } from "@/lib/classroom-client";
import type {
  Classroom,
  Segment,
  SegmentWriteResponse,
} from "@/lib/classroom-types";
import { translationKeys } from "@/lib/connection-preferences";
import {
  FastTranslator,
  applyRefinement,
  snapshotMatches,
} from "@/lib/fast-translation";
import {
  isAbortError,
  runChunkedMediaImport,
  type ImportPreview,
  type ImportProgressEvent,
  type ImportRunResult,
} from "@/lib/media-import";
import { computeBackoffDelay } from "@/lib/mic-capture";
import { parseRetryAfterMs } from "@/lib/retry-after";
import {
  clampSegmentOffset,
  drainSaves,
  flushSegmentBatch,
  isSplittableSaveError,
  normalizeSegmentForSave,
  type QueuedSegmentItem,
} from "@/lib/save-queue";
import {
  createSegmentJournal,
  journalKey,
  type SegmentJournal,
} from "@/lib/segment-journal";
import { splitFinalizedUtterance } from "@/lib/segment-sync";
import { applyReloadTranslationErrors } from "@/lib/semantic-translation";
import { TranslationKeyPool } from "@/lib/translation-key-pool";
import { createTranslationCallbacks } from "@/lib/translation-request";

const DEFAULT_SAVE_MAX_ATTEMPTS = 4;
const DEFAULT_SAVE_MAX_RECOVERY_RESETS = 2;
const DEFAULT_SAVE_BASE_DELAY_MS = 500;
const DEFAULT_SAVE_MAX_DELAY_MS = 4000;
const DEFAULT_SAVE_FLUSH_INTERVAL_MS = 4000;
const MAX_SAVE_RETRY_AFTER_MS = 60_000;
const AUDIO_SAVE_FAILURE_FALLBACK_MESSAGE =
  "本地音频保存失败，转写与笔记不受影响。";

function formatAudioRetentionFailure(error: unknown): string {
  if (error instanceof Error && error.message.trim()) {
    return error.message.trim();
  }
  return AUDIO_SAVE_FAILURE_FALLBACK_MESSAGE;
}

export type RecordsImportSaveRetryOptions = {
  maxAttempts?: number;
  maxRecoveryResets?: number;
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
  audioStore?: ClassroomAudioStore;
  retainLocalAudio?: boolean;
  onAudioWarning?: (message: string) => void;
};

type QueuedRecordsSegment = QueuedSegmentItem & {
  persistedPromise: Promise<boolean>;
  persisted?: boolean;
  attempts: number;
  recoveryResets: number;
  hasNonRetryableFailure?: boolean;
};

type FlushOnceResult = {
  ok: boolean;
  progressed: boolean;
  recovered?: boolean;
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

export async function runRecordsMediaImport(
  params: RecordsImportParams,
): Promise<ImportRunResult> {
  const { file, title, settings, signal, onProgress } = params;
  const trimmedTitle = title.trim() || "导入的英语课堂";

  return runChunkedMediaImport({
    file,
    signal,
    onProgress,
    setup: async ({ getDurationSeconds, getProgressState, emitChunkProgress }) => {
      const classroom = await api<Classroom>("/api/classrooms", {
        method: "POST",
        signal,
        body: JSON.stringify({ title: trimmedTitle }),
      });

      const classroomId = classroom.id;
      const shouldRetainAudio =
        params.retainLocalAudio ?? Boolean(settings.retainLocalAudio);
      const audioStore = shouldRetainAudio
        ? (params.audioStore ?? getClassroomAudioStore())
        : null;
      let savedAudioDurationMs = 0;
      let retainedSessionIndex: number | null = null;
      let audioRetentionOp: Promise<void> | null = null;
      let audioWarningEmitted = false;
      const emitAudioWarning = (message: string) => {
        if (audioWarningEmitted) return;
        audioWarningEmitted = true;
        params.onAudioWarning?.(
          message.trim() || AUDIO_SAVE_FAILURE_FALLBACK_MESSAGE,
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
              blob: file,
              source: "import",
              fileName: file.name,
              mimeType: file.type,
              durationMs: savedAudioDurationMs,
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
            emitAudioWarning(formatAudioRetentionFailure(err));
          });
      };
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
      const pendingAckPhases = new Set<Promise<unknown>>();
      const trackAckPhase = (op: Promise<unknown>) => {
        pendingAckPhases.add(op);
        void op.finally(() => {
          pendingAckPhases.delete(op);
        });
      };
      let ackPhaseHandoff: Promise<void> | null = null;
      let resolveAckPhaseHandoff: (() => void) | null = null;
      const clearAckPhaseHandoff = () => {
        resolveAckPhaseHandoff?.();
        ackPhaseHandoff = null;
        resolveAckPhaseHandoff = null;
      };
      const waitForLocalAcks = async () => {
        while (
          ackPhaseHandoff ||
          pendingAckPhases.size > 0 ||
          journalOps.size > 0
        ) {
          if (ackPhaseHandoff) {
            await ackPhaseHandoff;
          }
          if (pendingAckPhases.size > 0) {
            await Promise.allSettled([...pendingAckPhases]);
          }
          if (journalOps.size > 0) {
            await Promise.allSettled([...journalOps]);
          }
        }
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

      const reloadableJournal = !ownsJournal
        ? true
        : typeof activeJournal.isDurable === "function"
          ? await activeJournal.isDurable().catch(() => false)
          : false;

      const saveMaxAttempts = Math.max(
        1,
        params.saveRetry?.maxAttempts ?? DEFAULT_SAVE_MAX_ATTEMPTS,
      );
      const saveMaxRecoveryResets = Math.max(
        0,
        params.saveRetry?.maxRecoveryResets ?? DEFAULT_SAVE_MAX_RECOVERY_RESETS,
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
      let journalClosed = false;
      const saveQueue = new Map<string, QueuedRecordsSegment>();
      let activeFlush: Promise<FlushOnceResult> | null = null;
      let lastSaveError: unknown;
      let saveCooldownUntil = 0;
      let consecutiveTransientFailures = 0;
      let cooldownWakeTimer: ReturnType<typeof setTimeout> | null = null;

      const hasRetryableItems = (targets?: ReadonlySet<string>): boolean =>
        [...saveQueue.values()].some(
          (item) =>
            (!targets || targets.has(item.segment.id)) &&
            item.attempts < saveMaxAttempts,
        );

      const clearCooldownWakeTimer = () => {
        if (cooldownWakeTimer !== null) {
          clearTimeout(cooldownWakeTimer);
          cooldownWakeTimer = null;
        }
      };

      const clearSaveCooldown = () => {
        saveCooldownUntil = 0;
        consecutiveTransientFailures = 0;
        clearCooldownWakeTimer();
      };

      const isCooldownActive = (): boolean => saveCooldownUntil > Date.now();

      const scheduleCooldownWakeup = (overrideDelayMs?: number) => {
        if (finished || signal.aborted) {
          clearCooldownWakeTimer();
          return;
        }
        if (cooldownWakeTimer !== null) return;
        const delayMs =
          overrideDelayMs !== undefined
            ? Math.max(0, overrideDelayMs)
            : Math.max(0, saveCooldownUntil - Date.now());
        cooldownWakeTimer = setTimeout(() => {
          cooldownWakeTimer = null;
          if (finished || signal.aborted) return;
          if (!saveQueue.size || !hasRetryableItems()) return;
          if (isCooldownActive()) {
            scheduleCooldownWakeup();
            return;
          }
          void flushOnce();
        }, delayMs);
      };

      const recordTransientSaveFailure = (error: unknown) => {
        const now = Date.now();
        const backoffMs = computeBackoffDelay(
          Math.min(consecutiveTransientFailures, 30),
          {
            baseDelayMs: saveBaseDelayMs,
            maxDelayMs: saveMaxDelayMs,
          },
        );
        const retryAfterMs = parseRetryAfterMs(error, now);
        const delayMs =
          retryAfterMs !== undefined
            ? Math.max(
                backoffMs,
                Math.min(MAX_SAVE_RETRY_AFTER_MS, retryAfterMs),
              )
            : backoffMs;
        consecutiveTransientFailures += 1;
        saveCooldownUntil = Math.max(saveCooldownUntil, now + delayMs);
        if (hasRetryableItems()) {
          scheduleCooldownWakeup();
        }
      };

      const recordHealthySaveSuccess = (
        attemptedItems?: readonly QueuedRecordsSegment[],
      ): boolean => {
        clearSaveCooldown();
        const attemptedSet = attemptedItems ? new Set(attemptedItems) : null;
        let recoveredAny = false;
        for (const item of saveQueue.values()) {
          if (item.hasNonRetryableFailure || item.attempts === 0) continue;
          if (attemptedSet?.has(item)) {
            item.attempts = 0;
            continue;
          }
          if (item.recoveryResets < saveMaxRecoveryResets) {
            item.attempts = 0;
            item.recoveryResets += 1;
            recoveredAny = true;
          }
        }
        return recoveredAny;
      };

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
        for (const id of unpersistedSegmentIds) {
          failed.delete(id);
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
        const progressState = getProgressState();
        onProgress({
          phase: progressState.transcribingDone
            ? "translating"
            : "transcribing",
          durationSeconds: getDurationSeconds(),
          completedChunks: progressState.completedChunks,
          currentChunk: progressState.currentChunk,
          totalChunks: progressState.totalChunks,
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
            recoveryResets: 0,
          };
          if (!reloadableJournal) {
            item.persisted = false;
            if (latestVersionById.get(normalized.id) === version) {
              recoverablePendingIds.delete(normalized.id);
            }
          } else {
            let putOp: Promise<void>;
            try {
              putOp = activeJournal.putPending(entry);
            } catch (err) {
              putOp = Promise.reject(err);
            }
            item.persistedPromise = trackJournalOp(
              putOp.then(
                () => {
                  item.persisted = true;
                  if (
                    latestVersionById.get(normalized.id) === version &&
                    saveQueue.get(normalized.id)?.version === version
                  ) {
                    recoverablePendingIds.add(normalized.id);
                  }
                  return true;
                },
                () => {
                  item.persisted = false;
                  if (latestVersionById.get(normalized.id) === version) {
                    recoverablePendingIds.delete(normalized.id);
                  }
                  return false;
                },
              ),
            );
          }
          saveQueue.set(normalized.id, item);
        }
      };

      let flushRequestedDuringActive = false;
      const flushOnce = async (options?: {
        bypassCooldown?: boolean;
      }): Promise<FlushOnceResult> => {
        if (activeFlush) {
          flushRequestedDuringActive = true;
          return activeFlush;
        }
        flushRequestedDuringActive = false;
        if (!saveQueue.size || signal.aborted) {
          return { ok: true, progressed: false };
        }
        if (!hasRetryableItems()) {
          return { ok: false, progressed: false, error: lastSaveError };
        }
        if (!options?.bypassCooldown && isCooldownActive()) {
          scheduleCooldownWakeup();
          return { ok: true, progressed: false };
        }
        clearCooldownWakeTimer();
        let recoveredAny = false;
        let shouldScheduleRecoveryFlush = false;
        const task = (async (): Promise<FlushOnceResult> => {
          try {
            await Promise.all(
              [...saveQueue.values()].map((item) => item.persistedPromise),
            );
            if (signal.aborted || !saveQueue.size) {
              return { ok: !signal.aborted, progressed: false };
            }
            if (!hasRetryableItems()) {
              return { ok: false, progressed: false, error: lastSaveError };
            }
            if (!options?.bypassCooldown && isCooldownActive()) {
              scheduleCooldownWakeup();
              return { ok: true, progressed: false };
            }
            const result = await flushSegmentBatch({
              queue: saveQueue,
              isEligible: (item) =>
                (item as QueuedRecordsSegment).attempts < saveMaxAttempts,
              postBatch: async (targetClassroomId, batchSegments, batchItems) => {
                if (signal.aborted) {
                  throw new DOMException(
                    "The operation was aborted.",
                    "AbortError",
                  );
                }
                const attemptedItems =
                  batchItems as readonly QueuedRecordsSegment[];
                try {
                  await api<SegmentWriteResponse>(
                    `/api/classrooms/${encodeURIComponent(targetClassroomId)}/segments`,
                    {
                      method: "POST",
                      signal,
                      body: JSON.stringify({ segments: batchSegments }),
                    },
                  );
                  if (recordHealthySaveSuccess(attemptedItems)) {
                    recoveredAny = true;
                  }
                  clearAckPhaseHandoff();
                  ackPhaseHandoff = new Promise<void>((resolve) => {
                    resolveAckPhaseHandoff = resolve;
                  });
                } catch (err) {
                  const isMultiSegmentSplitError =
                    attemptedItems.length > 1 && isSplittableSaveError(err);
                  if (
                    !isAbortError(err) &&
                    !signal.aborted &&
                    !isMultiSegmentSplitError
                  ) {
                    const retryable = isRetryableSaveError(err);
                    for (const item of attemptedItems) {
                      item.attempts += 1;
                      if (!retryable) {
                        item.hasNonRetryableFailure = true;
                      }
                    }
                    if (retryable) {
                      recordTransientSaveFailure(err);
                    }
                  }
                  throw err;
                }
              },
              onAckPhase: (ackPromise) => {
                trackAckPhase(ackPromise);
                clearAckPhaseHandoff();
              },
              onAck: async (item) => {
                const queued = item as QueuedRecordsSegment;
                if (queued.persisted !== false && !(ownsJournal && journalClosed)) {
                  await trackJournalOp(
                    activeJournal
                      .ackPending(
                        item.classroomId,
                        item.segment.id,
                        item.version,
                      )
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
              onAckBatch: async (items) => {
                if (!items.length) return;
                const persistedItems = (
                  items as readonly QueuedRecordsSegment[]
                ).filter((queued) => queued.persisted !== false);
                if (
                  persistedItems.length > 0 &&
                  !(ownsJournal && journalClosed)
                ) {
                  if (typeof activeJournal.ackPendingBatch === "function") {
                    await trackJournalOp(
                      activeJournal
                        .ackPendingBatch(
                          persistedItems[0].classroomId,
                          persistedItems.map((item) => ({
                            segmentId: item.segment.id,
                            version: item.version,
                          })),
                        )
                        .catch(() => undefined),
                    );
                  } else {
                    for (const item of persistedItems) {
                      if (ownsJournal && journalClosed) break;
                      await trackJournalOp(
                        activeJournal
                          .ackPending(
                            item.classroomId,
                            item.segment.id,
                            item.version,
                          )
                          .catch(() => undefined),
                      );
                    }
                  }
                }
                for (const item of items) {
                  if (
                    saveQueue.get(item.segment.id)?.version === item.version
                  ) {
                    saveQueue.delete(item.segment.id);
                  }
                  if (
                    latestVersionById.get(item.segment.id) === item.version
                  ) {
                    recoverablePendingIds.delete(item.segment.id);
                    inFlightSaveIds.delete(item.segment.id);
                    unpersistedTranslationIds.delete(item.segment.id);
                    unpersistedSegmentIds.delete(item.segment.id);
                  }
                  acknowledgedIds.add(item.segment.id);
                }
              },
              onQuarantine: async (item, statusCode, reason) => {
                const current = saveQueue.get(item.segment.id);
                if (current?.version !== item.version) {
                  return "superseded";
                }
                if (
                  current.persisted !== false &&
                  !(ownsJournal && journalClosed)
                ) {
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
            if (
              (result.progressed || recoveredAny) &&
              result.ok &&
              saveQueue.size > 0 &&
              hasRetryableItems() &&
              !finished &&
              !signal.aborted
            ) {
              shouldScheduleRecoveryFlush = true;
            }
            return {
              ok: result.ok,
              progressed: result.progressed,
              ...(recoveredAny ? { recovered: true } : {}),
              error: result.error,
            };
          } catch (err) {
            lastSaveError = err;
            return { ok: false, progressed: false, error: err };
          } finally {
            clearAckPhaseHandoff();
            activeFlush = null;
            const shouldScheduleFollowUp =
              shouldScheduleRecoveryFlush || flushRequestedDuringActive;
            flushRequestedDuringActive = false;
            if (
              shouldScheduleFollowUp &&
              !finished &&
              !signal.aborted &&
              saveQueue.size > 0 &&
              hasRetryableItems()
            ) {
              if (isCooldownActive()) {
                scheduleCooldownWakeup();
              } else {
                scheduleCooldownWakeup(0);
              }
            }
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

        let fallbackBackoffAttempt = 0;
        while (!signal.aborted && hasPendingTargets()) {
          if (activeFlush) {
            await activeFlush;
            if (signal.aborted) return false;
            if (!hasPendingTargets()) return true;
          }
          if (!hasRetryableItems(targets)) return false;

          const remainingCooldownMs = saveCooldownUntil - Date.now();
          if (remainingCooldownMs > 0) {
            const slept = await sleepWithAbort(remainingCooldownMs, signal);
            if (!slept) return false;
            if (!hasPendingTargets()) return true;
            if (activeFlush) {
              await activeFlush;
              if (signal.aborted) return false;
              if (!hasPendingTargets()) return true;
            }
            if (!hasRetryableItems(targets)) return false;
          }

          let attemptError: unknown;
          let sawFlushFailure = false;
          let sawRecovery = false;
          const drained = await drainSaves(
            () => saveQueue,
            async () => {
              const outcome = await flushOnce({ bypassCooldown: true });
              if (outcome.recovered) {
                sawRecovery = true;
              }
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
          if (sawRecovery && !sawFlushFailure) {
            if (!hasRetryableItems(targets)) return false;
            continue;
          }
          if (!sawFlushFailure) return false;
          if (!hasRetryableItems(targets)) return false;
          if (attemptError !== undefined && !isRetryableSaveError(attemptError)) {
            return false;
          }

          const cooldownDelayMs = saveCooldownUntil - Date.now();
          const delay =
            cooldownDelayMs > 0
              ? cooldownDelayMs
              : computeBackoffDelay(fallbackBackoffAttempt++, {
                  baseDelayMs: saveBaseDelayMs,
                  maxDelayMs: saveMaxDelayMs,
                });
          const slept = await sleepWithAbort(delay, signal);
          if (!slept) return false;
        }

        return !hasPendingTargets();
      };

      const finalizePendingSaves = async () => {
        finished = true;
        clearCooldownWakeTimer();
        const remaining = [...saveQueue.values()];
        if (remaining.length > 0) {
          await Promise.allSettled(
            remaining.map((item) => item.persistedPromise),
          );
        }
        await waitForLocalAcks();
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

      const { translate, refine } = createTranslationCallbacks({
        classroomId,
        getConfig: () => settings,
        getPool: () => pool,
        getSignal: () => signal,
      });

      const translator = new FastTranslator({
        concurrency: () => pool.concurrency,
        snapshot: () => segments,
        translate,
        refine,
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
          await api<SegmentWriteResponse>(
            `/api/classrooms/${encodeURIComponent(classroomId)}/refine`,
            {
              method: "POST",
              signal,
              body: JSON.stringify({ expected: window.expected, groups }),
            },
          );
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
        if (!signal.aborted && !finished && hasRetryableItems()) {
          void flushOnce();
        }
      }, saveFlushIntervalMs);

      const onAbort = () => {
        clearInterval(flushTimer);
        clearCooldownWakeTimer();
        translator.dispose();
      };
      signal.addEventListener("abort", onAbort, { once: true });

      return {
        classroomId,
        transcribeConfig: {
          geminiKey: settings.geminiKey,
          chunkModel: settings.chunkModel,
          diarize: true,
          customVocabulary: settings.customVocabulary,
        },
        onChunkTranscript: ({
          text,
          turns,
          offsetMs,
          chunkIndex,
          totalChunks,
        }) => {
          let nextOffset = clampSegmentOffset(Math.max(lastOffset, offsetMs));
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
            translator.append({
              id: seg.id,
              text: seg.english,
              ...(seg.speaker ? { speaker: seg.speaker } : {}),
            });
          }
          void flushOnce();
          emitChunkProgress(chunkIndex, totalChunks);
        },
        hasImportedSegments: () => segments.length > 0,
        getCounts,
        isPartial: (counts) =>
          counts.queuedSegments > 0 ||
          counts.failedTranslations > 0 ||
          (counts.unpersistedSegments ?? 0) > 0,
        getTerminalError: (counts) =>
          counts.savedSegments === 0 &&
          counts.queuedSegments === 0 &&
          (counts.unpersistedSegments ?? 0) > 0
            ? (lastSaveError ?? new Error("保存片段失败。"))
            : null,
        finishTranslation: () => translator.finish(),
        drainSaves: () =>
          saveQueue.size > 0 ? drainWithRetry() : Promise.resolve(true),
        finalizePendingSaves,
        disposeTranslator: () => {
          translator.dispose();
          for (const row of applyReloadTranslationErrors(segments)) {
            if (row.translationError) {
              failedTranslationIds.add(row.id);
            }
          }
        },
        getPreview: () => latestPreview,
        onError: ({ completedChunks, currentChunk, counts, preview }) => {
          finished = true;
          clearCooldownWakeTimer();
          onProgress({
            phase: "error",
            durationSeconds: getDurationSeconds(),
            completedChunks,
            currentChunk,
            totalChunks: getProgressState().totalChunks,
            classroomId,
            ...counts,
            preview,
          });
        },
        cleanup: async () => {
          finished = true;
          clearInterval(flushTimer);
          clearCooldownWakeTimer();
          signal.removeEventListener("abort", onAbort);
          translator.dispose();
          pool.dispose?.();
          await Promise.allSettled(
            audioRetentionOp
              ? [waitForLocalAcks(), audioRetentionOp]
              : [waitForLocalAcks()],
          );
          if (audioRetentionOp && audioStore) {
            const finalCounts = getCounts({ includeInFlight: false });
            if (
              finalCounts.savedSegments === 0 &&
              finalCounts.queuedSegments === 0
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
          }
          if (ownsJournal) {
            journalClosed = true;
            activeJournal.close();
          }
        },
      };
    },
  });
}
