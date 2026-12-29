import type {
  PersistedSegment,
  QuarantinedSegment,
  SegmentJournal,
} from "./segment-journal";

export const MAX_SEGMENT_OFFSET_MS = 86_400_000;
export const MAX_SAVE_BATCH_SIZE = 50;
// Keep serialized UTF-8 payload strictly below the 1,000,000-byte server cap.
export const MAX_SAVE_BATCH_BYTES = 950_000;
export const MAX_SINGLE_PROBES_PER_FLUSH = 8;

const utf8Encoder = new TextEncoder();
const BATCH_ENVELOPE_BYTES = utf8Encoder.encode('{"segments":[]}').length;

function utf8ByteLength(text: string): number {
  return utf8Encoder.encode(text).length;
}

const SPLITTABLE_STATUSES = new Set([400, 409, 413, 422]);
const QUARANTINE_STATUSES = new Set([400, 413, 422]);

export type QueuedSegmentItem = {
  classroomId: string;
  segment: PersistedSegment;
  version: number;
  seq: number;
};

export function clampSegmentOffset(offsetMs: number): number {
  if (!Number.isFinite(offsetMs) || offsetMs <= 0) return 0;
  return Math.min(MAX_SEGMENT_OFFSET_MS, Math.round(offsetMs));
}

export function normalizeSegmentForSave(
  segment: PersistedSegment,
): PersistedSegment {
  return {
    id: segment.id,
    english: segment.english,
    chinese: segment.chinese,
    offset_ms: clampSegmentOffset(segment.offset_ms),
    translation_group: segment.translation_group,
    ...(segment.speaker ? { speaker: segment.speaker } : {}),
    ...(segment.explicit_retry ? { explicit_retry: true } : {}),
  };
}

function errorStatus(error: unknown): number | undefined {
  if (
    error &&
    typeof error === "object" &&
    "status" in error &&
    typeof (error as { status: unknown }).status === "number"
  ) {
    return (error as { status: number }).status;
  }
  return undefined;
}

export function isSplittableSaveError(error: unknown): boolean {
  const status = errorStatus(error);
  return status !== undefined && SPLITTABLE_STATUSES.has(status);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "保存片段失败。";
}

export type QuarantineOutcome = boolean | "superseded" | void;

export type FlushBatchResult = {
  ok: boolean;
  progressed: boolean;
  quarantinedCount: number;
  quarantined404Count?: number;
  classroomId?: string;
  deferredClassrooms?: string[];
  pauseSync: boolean;
  error?: unknown;
};

export async function flushSegmentBatch(options: {
  queue: ReadonlyMap<string, QueuedSegmentItem>;
  postBatch: (
    classroomId: string,
    segments: PersistedSegment[],
    items: readonly QueuedSegmentItem[],
  ) => Promise<void>;
  onAck: (item: QueuedSegmentItem) => Promise<void> | void;
  onAckBatch?: (items: readonly QueuedSegmentItem[]) => Promise<void> | void;
  onAckPhase?: (ackPromise: Promise<void>) => void;
  onQuarantine: (
    item: QueuedSegmentItem,
    status: number,
    reason: string,
  ) => Promise<QuarantineOutcome> | QuarantineOutcome;
  isEligible?: (item: QueuedSegmentItem) => boolean;
  pausedClassrooms?: ReadonlySet<string>;
  maxBatchSize?: number;
  maxBatchBytes?: number;
  maxSingleProbes?: number;
}): Promise<FlushBatchResult> {
  const {
    queue,
    postBatch,
    onAck,
    onAckBatch,
    onAckPhase,
    onQuarantine,
    isEligible = () => true,
    pausedClassrooms,
    maxBatchSize = MAX_SAVE_BATCH_SIZE,
    maxBatchBytes = MAX_SAVE_BATCH_BYTES,
    maxSingleProbes = MAX_SINGLE_PROBES_PER_FLUSH,
  } = options;
  if (!queue.size) {
    return { ok: true, progressed: false, quarantinedCount: 0, pauseSync: false };
  }

  const skippedClassrooms = new Set<string>(pausedClassrooms);
  const deferredClassrooms: string[] = [];
  let quarantinedCount = 0;
  let quarantined404Count = 0;
  let lastClassroomId: string | undefined;

  while (true) {
    const first = [...queue.values()].find(
      (item) => !skippedClassrooms.has(item.classroomId) && isEligible(item),
    );
    if (!first) {
      return {
        ok: true,
        progressed: false,
        quarantinedCount,
        ...(quarantined404Count > 0 ? { quarantined404Count } : {}),
        ...(deferredClassrooms.length > 0 ? { deferredClassrooms } : {}),
        ...(lastClassroomId ? { classroomId: lastClassroomId } : {}),
        pauseSync: false,
      };
    }
    const classroomId = first.classroomId;
    lastClassroomId = classroomId;
    const candidates = [...queue.values()].filter(
      (item) => item.classroomId === classroomId && isEligible(item),
    );
    const batch: QueuedSegmentItem[] = [];
    let runningBytes = BATCH_ENVELOPE_BYTES;
    for (const item of candidates) {
      if (batch.length >= maxBatchSize) break;
      const itemBytes =
        utf8ByteLength(JSON.stringify(normalizeSegmentForSave(item.segment))) +
        (batch.length > 0 ? 1 : 0);
      if (batch.length > 0 && runningBytes + itemBytes > maxBatchBytes) {
        break;
      }
      batch.push(item);
      runningBytes += itemBytes;
    }

    let singleProbes = 0;
    let classroomQuarantined = false;

    type SliceOutcome = {
      ok: boolean;
      progressed: boolean;
      pauseSync: boolean;
      deferred?: boolean;
      error?: unknown;
    };

    const isSuperseded = (target: QueuedSegmentItem): boolean => {
      const current = queue.get(target.segment.id);
      return (
        !current ||
        current.classroomId !== target.classroomId ||
        current.version !== target.version
      );
    };

    const quarantineClassroom = async (err: unknown): Promise<SliceOutcome> => {
      classroomQuarantined = true;
      const reason = errorMessage(err);
      const remaining = [...queue.values()].filter(
        (item) => item.classroomId === classroomId,
      );
      let movedAny = false;
      let deferredAny = false;
      for (const item of remaining) {
        const quarantined = await onQuarantine(item, 404, reason);
        if (quarantined === "superseded") {
          continue;
        }
        if (quarantined !== false) {
          quarantinedCount++;
          quarantined404Count++;
          movedAny = true;
        } else if (!isSuperseded(item)) {
          deferredAny = true;
        }
      }
      return {
        ok: true,
        progressed: movedAny,
        pauseSync: false,
        deferred: deferredAny,
      };
    };

    const buildPayload = (slice: QueuedSegmentItem[]) => {
      const included = new Set(slice.map((item) => item.segment.id));
      const deferred = new Set(
        slice
          .filter((item) =>
            item.segment.translation_group?.some(
              (source) => queue.has(source) && !included.has(source),
            ),
          )
          .map((item) => item.segment.id),
      );
      const payload = slice.map((item) => {
        const normalized = normalizeSegmentForSave(item.segment);
        return deferred.has(item.segment.id)
          ? { ...normalized, chinese: "", translation_group: undefined }
          : normalized;
      });
      return { deferred, payload };
    };

    const sendSlice = async (
      slice: QueuedSegmentItem[],
    ): Promise<SliceOutcome> => {
      const { deferred, payload } = buildPayload(slice);
      try {
        await postBatch(classroomId, payload, slice);
        const ackable = slice.filter((item) => !deferred.has(item.segment.id));
        let progressed = false;
        const ackTask = (async () => {
          if (ackable.length === 0) return;
          if (onAckBatch) {
            await onAckBatch(ackable);
            progressed = true;
          } else {
            for (const item of ackable) {
              await onAck(item);
              progressed = true;
            }
          }
        })();
        onAckPhase?.(ackTask);
        await ackTask;
        return { ok: true, progressed, pauseSync: false };
      } catch (error) {
        const status = errorStatus(error);
        if (status === 404) {
          return quarantineClassroom(error);
        }
        if (status === undefined || !isSplittableSaveError(error)) {
          return { ok: false, progressed: false, pauseSync: false, error };
        }

        if (slice.length > 1) {
          const mid = Math.floor(slice.length / 2);
          const left = await sendSlice(slice.slice(0, mid));
          if (!left.ok || classroomQuarantined) {
            return left;
          }
          const right = await sendSlice(slice.slice(mid));
          return {
            ok: right.ok,
            progressed: left.progressed || right.progressed,
            pauseSync: right.pauseSync,
            deferred: left.deferred || right.deferred,
            error: right.error,
          };
        }

        // Single-segment isolation
        if (singleProbes >= maxSingleProbes) {
          return { ok: false, progressed: false, pauseSync: false, error };
        }
        singleProbes++;
        const item = slice[0];

        const quarantineSingle = async (
          target: QueuedSegmentItem,
          quarantineStatus: number,
          err: unknown,
        ): Promise<SliceOutcome> => {
          const quarantined = await onQuarantine(
            target,
            quarantineStatus,
            errorMessage(err),
          );
          if (quarantined === "superseded") {
            return {
              ok: true,
              progressed: false,
              pauseSync: false,
              deferred: false,
            };
          }
          const moved = quarantined !== false;
          if (moved) {
            quarantinedCount++;
            return {
              ok: true,
              progressed: true,
              pauseSync: false,
              deferred: false,
            };
          }
          return {
            ok: true,
            progressed: false,
            pauseSync: false,
            deferred: !isSuperseded(target),
          };
        };

        if (status === 409) {
          if (item.segment.translation_group?.length) {
            const stripped: PersistedSegment = {
              ...normalizeSegmentForSave(item.segment),
              translation_group: undefined,
            };
            try {
              await postBatch(classroomId, [stripped], [item]);
              const ackTask = (async () => {
                if (onAckBatch) {
                  await onAckBatch([item]);
                } else {
                  await onAck(item);
                }
              })();
              onAckPhase?.(ackTask);
              await ackTask;
              return { ok: true, progressed: true, pauseSync: false };
            } catch (retryError) {
              const retryStatus = errorStatus(retryError);
              if (retryStatus === 404) {
                return quarantineClassroom(retryError);
              }
              if (
                retryStatus !== undefined &&
                isSplittableSaveError(retryError)
              ) {
                return quarantineSingle(item, retryStatus, retryError);
              }
              return {
                ok: false,
                progressed: false,
                pauseSync: false,
                error: retryError,
              };
            }
          }
          return quarantineSingle(item, status, error);
        }

        if (QUARANTINE_STATUSES.has(status)) {
          return quarantineSingle(item, status, error);
        }

        return { ok: false, progressed: false, pauseSync: false, error };
      }
    };

    const outcome = await sendSlice(batch);
    if (outcome.deferred) {
      deferredClassrooms.push(classroomId);
      skippedClassrooms.add(classroomId);
      if (!outcome.progressed) {
        continue;
      }
    }
    return {
      ok: outcome.ok,
      progressed: outcome.progressed,
      quarantinedCount,
      ...(quarantined404Count > 0 ? { quarantined404Count } : {}),
      ...(deferredClassrooms.length > 0 ? { deferredClassrooms } : {}),
      classroomId,
      pauseSync: outcome.pauseSync,
      error: outcome.error,
    };
  }
}

/** A shared save may contain an older draft. Drain again before committing post-edits. */
export async function drainSaves<T>(
  snapshot: () => ReadonlyMap<string, T>,
  flush: () => Promise<boolean>,
  isFlushing: () => boolean,
  targets?: ReadonlySet<string>,
) {
  const pending = () =>
    [...snapshot().keys()].some((id) => !targets || targets.has(id));
  while (pending()) {
    const before = new Map(snapshot());
    const joined = isFlushing();
    if (!(await flush())) return false;
    const after = snapshot();
    // Joining an older request need not remove the newly queued version.
    // A fresh successful request making no progress must not spin forever.
    if (
      !joined &&
      pending() &&
      before.size === after.size &&
      [...before].every(([id, value]) => after.get(id) === value)
    )
      return false;
  }
  return true;
}

export async function quarantineQueuedSegment(options: {
  queue: Map<string, QueuedSegmentItem>;
  item: QueuedSegmentItem;
  statusCode: number;
  reason: string;
  key: string;
  quarantinePending: SegmentJournal["quarantinePending"];
  deleteQuarantined: SegmentJournal["deleteQuarantined"];
  onCommitted: (entry: QuarantinedSegment) => void;
  onSyncQueue: () => void;
  onCleanupError?: (error: unknown) => void;
  now?: () => number;
}): Promise<boolean | "superseded"> {
  const {
    queue,
    item,
    statusCode,
    reason,
    key,
    quarantinePending,
    deleteQuarantined,
    onCommitted,
    onSyncQueue,
    onCleanupError,
    now = Date.now,
  } = options;
  const isCurrentQueuedItem = () => {
    const current = queue.get(item.segment.id);
    return (
      current?.classroomId === item.classroomId &&
      current.version === item.version
    );
  };
  if (!isCurrentQueuedItem()) {
    return "superseded";
  }
  const entry: QuarantinedSegment = {
    key,
    classroomId: item.classroomId,
    segment: item.segment,
    status: statusCode,
    reason,
    quarantinedAt: now(),
  };
  const moved = await quarantinePending(entry, item.version);
  if (!moved) {
    if (!isCurrentQueuedItem()) {
      return "superseded";
    }
    return false;
  }
  if (!isCurrentQueuedItem()) {
    try {
      await deleteQuarantined(item.classroomId, item.segment.id, item.version);
    } catch (error) {
      onCleanupError?.(error);
    }
    onSyncQueue();
    return "superseded";
  }
  queue.delete(item.segment.id);
  onCommitted(entry);
  onSyncQueue();
  return true;
}
