import { api, toRecoveryError, type RecoveryError } from "./classroom-client";
import type { Segment } from "./classroom-types";
import {
  flushSegmentBatch,
  normalizeSegmentForSave,
  quarantineQueuedSegment,
  type QueuedSegmentItem,
} from "./save-queue";
import {
  applyPendingSpeakerEdits,
  findSupersededPendingEntries,
  journalKey,
  mergePendingSegments,
  type PendingJournalEntry,
  type PendingSpeakerEntry,
  type PersistedSegment,
  type QuarantinedSegment,
  type SegmentJournal,
} from "./segment-journal";

export type ArchiveJournalCounts = {
  pending: number;
  quarantined: number;
};

export type ArchiveJournalSnapshot = {
  classroomId: string;
  hydrated: boolean;
  replaying: boolean;
  replayError: RecoveryError | null;
  pendingEntries: PendingJournalEntry[];
  quarantinedEntries: QuarantinedSegment[];
  pendingSpeakers: PendingSpeakerEntry[];
};

type SegmentWriteResponse = {
  saved?: number;
  segments_revision?: number;
};

function toQuarantinedPendingEntries(
  quarantinedEntries: readonly QuarantinedSegment[],
  pendingEntries: readonly PendingJournalEntry[],
): PendingJournalEntry[] {
  if (!quarantinedEntries.length) return [];
  const pendingIds = new Set(pendingEntries.map((item) => item.segment.id));
  return quarantinedEntries
    .filter((item) => !pendingIds.has(item.segment.id))
    .map((item, idx) => ({
      key: item.key,
      classroomId: item.classroomId,
      segment: item.segment,
      version: 0,
      seq: -1_000_000 + idx,
      updatedAt: item.quarantinedAt,
    }));
}

/**
 * Merges server segments with classroom-scoped pending, quarantined, and
 * pending speaker journal entries, matching live workspace export/display semantics.
 */
export function mergeArchiveSegments(
  serverSegments: Segment[],
  pendingEntries: readonly PendingJournalEntry[],
  quarantinedEntries: readonly QuarantinedSegment[],
  pendingSpeakers: readonly PendingSpeakerEntry[] = [],
  retiredSegmentIds?: Iterable<string>,
): Segment[] {
  const quarantinedAsPending = toQuarantinedPendingEntries(
    quarantinedEntries,
    pendingEntries,
  );
  const merged =
    quarantinedAsPending.length || pendingEntries.length
      ? mergePendingSegments(
          serverSegments,
          [...quarantinedAsPending, ...pendingEntries],
          retiredSegmentIds,
        )
      : serverSegments;
  return pendingSpeakers.length
    ? applyPendingSpeakerEdits(merged, pendingSpeakers)
    : merged;
}

/**
 * Merges newly acknowledged segments back into the server segment list while
 * preserving chronological order and newer manual edits.
 */
export function mergeSyncedSegmentsIntoServer(
  serverSegments: Segment[],
  syncedSegments: readonly PersistedSegment[],
): Segment[] {
  if (!syncedSegments.length) return serverSegments;
  const byId = new Map<string, PersistedSegment>();
  for (const seg of syncedSegments) {
    byId.set(seg.id, seg);
  }
  const seen = new Set<string>();
  const updated = serverSegments.map((row) => {
    const synced = byId.get(row.id);
    if (!synced) return row;
    seen.add(row.id);
    if (row.manually_edited) {
      return row;
    }
    const chinese =
      !synced.translation_group?.length &&
      !synced.chinese.trim() &&
      row.chinese.trim()
        ? row.chinese
        : synced.chinese;
    return {
      ...row,
      english: synced.english,
      chinese,
      offset_ms: synced.offset_ms,
      translation_group: synced.translation_group,
      ...(synced.speaker ? { speaker: synced.speaker } : {}),
    };
  });
  const additions: Segment[] = [];
  for (const seg of syncedSegments) {
    if (seen.has(seg.id)) continue;
    seen.add(seg.id);
    additions.push({ ...seg });
  }
  if (!additions.length) return updated;
  additions.sort((a, b) => a.offset_ms - b.offset_ms);
  const combined: Segment[] = [];
  let uIdx = 0;
  let aIdx = 0;
  while (uIdx < updated.length && aIdx < additions.length) {
    if (updated[uIdx].offset_ms <= additions[aIdx].offset_ms) {
      combined.push(updated[uIdx++]);
    } else {
      combined.push(additions[aIdx++]);
    }
  }
  while (uIdx < updated.length) combined.push(updated[uIdx++]);
  while (aIdx < additions.length) combined.push(additions[aIdx++]);
  return combined;
}

/**
 * Aggregates per-classroom pending and quarantined counts for `/records` cards.
 */
export function summarizeArchiveJournalCounts(
  pendingEntries: readonly PendingJournalEntry[],
  quarantinedEntries: readonly QuarantinedSegment[],
): Record<string, ArchiveJournalCounts> {
  const counts: Record<string, ArchiveJournalCounts> = {};
  for (const entry of pendingEntries) {
    const current = counts[entry.classroomId];
    if (current) {
      current.pending += 1;
    } else {
      counts[entry.classroomId] = { pending: 1, quarantined: 0 };
    }
  }
  for (const entry of quarantinedEntries) {
    const current = counts[entry.classroomId];
    if (current) {
      current.quarantined += 1;
    } else {
      counts[entry.classroomId] = { pending: 0, quarantined: 1 };
    }
  }
  return counts;
}

/**
 * Reads classroom-scoped journal entries for export and merges them with server
 * segments. Falls back cleanly to `serverSegments` if IndexedDB is degraded.
 */
export async function hydrateClassroomJournalForExport(
  journal: SegmentJournal,
  classroomId: string,
  serverSegments: Segment[],
  retiredSegmentIds?: Iterable<string>,
): Promise<Segment[]> {
  try {
    const [pending, quarantined, pendingSpeakers] = await Promise.all([
      journal.listPendingForClassroom(classroomId),
      journal.listQuarantinedForClassroom(classroomId),
      journal.listPendingSpeakersForClassroom(classroomId),
    ]);
    return mergeArchiveSegments(
      serverSegments,
      pending,
      quarantined,
      pendingSpeakers,
      retiredSegmentIds,
    );
  } catch {
    return serverSegments;
  }
}

export type ArchiveJournalControllerOptions = {
  classroomId: string;
  journal: SegmentJournal;
  postBatch?: (
    classroomId: string,
    segments: PersistedSegment[],
  ) => Promise<SegmentWriteResponse | void>;
  hasActiveEdit?: () => boolean;
  getActiveEditSegmentIds?: () => ReadonlySet<string> | null;
  onSegmentsSynced?: (
    segments: readonly PersistedSegment[],
    segmentsRevision?: number,
  ) => void;
  onChange?: (snapshot: ArchiveJournalSnapshot) => void;
  now?: () => number;
};

export interface ArchiveJournalController {
  getSnapshot(): ArchiveJournalSnapshot;
  hydrate(): Promise<ArchiveJournalSnapshot>;
  pruneSuperseded(
    serverSegments: Segment[],
    retiredSegmentIds?: readonly string[],
  ): Promise<number>;
  replayPending(options?: { manual?: boolean }): Promise<boolean>;
  retryQuarantinedItem(segmentId: string): Promise<boolean>;
  retryAllRetryableQuarantined(): Promise<boolean>;
  dismissQuarantinedItem(segmentId: string): Promise<void>;
  dismissOrphaned404(): Promise<void>;
  clearReplayError(): void;
  close(): void;
}

function defaultPostBatch(
  classroomId: string,
  segments: PersistedSegment[],
): Promise<SegmentWriteResponse> {
  return api<SegmentWriteResponse>(
    `/api/classrooms/${encodeURIComponent(classroomId)}/segments`,
    {
      method: "POST",
      body: JSON.stringify({ segments }),
    },
  );
}

export function createArchiveJournalController(
  options: ArchiveJournalControllerOptions,
): ArchiveJournalController {
  const {
    classroomId,
    journal,
    postBatch = defaultPostBatch,
    hasActiveEdit,
    getActiveEditSegmentIds,
    onSegmentsSynced,
    onChange,
    now = Date.now,
  } = options;

  const queue = new Map<string, QueuedSegmentItem>();
  let quarantined: QuarantinedSegment[] = [];
  let pendingSpeakers: PendingSpeakerEntry[] = [];
  let hydrated = false;
  let replaying = false;
  let replayError: RecoveryError | null = null;
  let replayPaused = false;
  let closed = false;
  let nextVersion = 0;
  let nextSeq = 0;
  let inFlightReplay: Promise<boolean> | null = null;
  let latestServerSnapshot: {
    segments: Segment[];
    retiredSegmentIds?: readonly string[];
  } | null = null;

  const buildPendingEntries = (): PendingJournalEntry[] =>
    [...queue.values()]
      .sort((a, b) => a.seq - b.seq)
      .map((item) => ({
        key: journalKey(item.classroomId, item.segment.id),
        classroomId: item.classroomId,
        segment: item.segment,
        version: item.version,
        seq: item.seq,
        updatedAt: 0,
      }));

  let snapshot: ArchiveJournalSnapshot = {
    classroomId,
    hydrated: false,
    replaying: false,
    replayError: null,
    pendingEntries: [],
    quarantinedEntries: [],
    pendingSpeakers: [],
  };

  const emit = () => {
    snapshot = {
      classroomId,
      hydrated,
      replaying,
      replayError,
      pendingEntries: buildPendingEntries(),
      quarantinedEntries: [...quarantined],
      pendingSpeakers: [...pendingSpeakers],
    };
    if (!closed) {
      onChange?.(snapshot);
    }
  };

  const pruneSupersededInternal = async (
    serverSegments: Segment[],
    retiredSegmentIds?: readonly string[],
  ): Promise<number> => {
    latestServerSnapshot = {
      segments: serverSegments,
      retiredSegmentIds,
    };
    const pending = buildPendingEntries();
    if (!pending.length) return 0;
    const superseded = findSupersededPendingEntries(
      serverSegments,
      pending,
      retiredSegmentIds,
    );
    if (!superseded.length) return 0;
    let removedCount = 0;
    for (const entry of superseded) {
      const queued = queue.get(entry.segment.id);
      if (
        queued &&
        queued.classroomId === classroomId &&
        queued.version === entry.version
      ) {
        queue.delete(entry.segment.id);
        removedCount += 1;
      }
      await journal
        .ackPending(classroomId, entry.segment.id, entry.version)
        .catch(() => undefined);
    }
    if (removedCount > 0) {
      emit();
    }
    return removedCount;
  };

  const hydrate = async (): Promise<ArchiveJournalSnapshot> => {
    if (closed) return snapshot;
    try {
      const [pendingRows, quarantinedRows, speakerRows] = await Promise.all([
        journal.listPendingForClassroom(classroomId),
        journal.listQuarantinedForClassroom(classroomId),
        journal.listPendingSpeakersForClassroom(classroomId),
      ]);
      if (closed) return snapshot;
      queue.clear();
      for (const entry of pendingRows) {
        if (entry.version > nextVersion) nextVersion = entry.version;
        if (entry.seq > nextSeq) nextSeq = entry.seq;
        const existing = queue.get(entry.segment.id);
        if (!existing || existing.version < entry.version) {
          queue.set(entry.segment.id, {
            classroomId: entry.classroomId,
            segment: normalizeSegmentForSave(entry.segment),
            version: entry.version,
            seq: entry.seq,
          });
        }
      }
      quarantined = [...quarantinedRows].sort(
        (a, b) =>
          a.segment.offset_ms - b.segment.offset_ms ||
          a.quarantinedAt - b.quarantinedAt,
      );
      pendingSpeakers = [...speakerRows];
      hydrated = true;
      emit();
      if (latestServerSnapshot) {
        await pruneSupersededInternal(
          latestServerSnapshot.segments,
          latestServerSnapshot.retiredSegmentIds,
        );
      }
    } catch {
      if (!closed) {
        hydrated = true;
        emit();
      }
    }
    return snapshot;
  };

  const isItemEligible = (item: QueuedSegmentItem): boolean => {
    if (hasActiveEdit?.()) return false;
    const activeIds = getActiveEditSegmentIds?.();
    if (!activeIds || activeIds.size === 0) return true;
    if (activeIds.has(item.segment.id)) return false;
    const group = item.segment.translation_group;
    if (group?.some((memberId) => activeIds.has(memberId))) return false;
    return true;
  };

  const replayPending = async (replayOptions?: {
    manual?: boolean;
  }): Promise<boolean> => {
    const manual = Boolean(replayOptions?.manual);
    if (closed) return false;
    if (manual) {
      replayPaused = false;
      if (replayError) {
        replayError = null;
        emit();
      }
    } else if (replayPaused) {
      return false;
    }
    if (inFlightReplay) return inFlightReplay;
    if (!queue.size) return true;
    if (hasActiveEdit?.()) return false;

    const task = (async () => {
      replaying = true;
      emit();
      let allSaved = true;
      try {
        while (!closed && queue.size > 0) {
          if (hasActiveEdit?.()) {
            allSaved = false;
            break;
          }
          let latestRevision: number | undefined;
          const result = await flushSegmentBatch({
            queue,
            isEligible: isItemEligible,
            postBatch: async (cid, batchSegments) => {
              const res = await postBatch(cid, batchSegments);
              if (res && typeof res.segments_revision === "number") {
                latestRevision = res.segments_revision;
              }
            },
            onAck: async (item) => {
              await journal
                .ackPending(item.classroomId, item.segment.id, item.version)
                .catch(() => undefined);
              if (queue.get(item.segment.id)?.version === item.version) {
                queue.delete(item.segment.id);
              }
              if (!closed) {
                onSegmentsSynced?.([item.segment], latestRevision);
                emit();
              }
            },
            onAckBatch: async (items) => {
              if (!items.length) return;
              if (typeof journal.ackPendingBatch === "function") {
                await journal
                  .ackPendingBatch(
                    items[0].classroomId,
                    items.map((item) => ({
                      segmentId: item.segment.id,
                      version: item.version,
                    })),
                  )
                  .catch(() => undefined);
              } else {
                for (const item of items) {
                  await journal
                    .ackPending(item.classroomId, item.segment.id, item.version)
                    .catch(() => undefined);
                }
              }
              for (const item of items) {
                if (queue.get(item.segment.id)?.version === item.version) {
                  queue.delete(item.segment.id);
                }
              }
              if (!closed) {
                onSegmentsSynced?.(
                  items.map((item) => item.segment),
                  latestRevision,
                );
                emit();
              }
            },
            onQuarantine: (item, statusCode, reason) =>
              quarantineQueuedSegment({
                queue,
                item,
                statusCode,
                reason,
                key: journalKey(item.classroomId, item.segment.id),
                quarantinePending: (entry, expectedVersion) =>
                  journal.quarantinePending(entry, expectedVersion),
                deleteQuarantined: (cid, segId, expectedVersion) =>
                  journal.deleteQuarantined(cid, segId, expectedVersion),
                onCommitted: (entry) => {
                  quarantined = [
                    ...quarantined.filter((q) => q.key !== entry.key),
                    entry,
                  ].sort(
                    (a, b) =>
                      a.segment.offset_ms - b.segment.offset_ms ||
                      a.quarantinedAt - b.quarantinedAt,
                  );
                },
                onSyncQueue: () => {
                  if (!closed) emit();
                },
                now,
              }),
          });

          if (!result.ok) {
            allSaved = false;
            if (result.error !== undefined) {
              const recoveryErr = toRecoveryError(result.error);
              replayError = recoveryErr;
              if (recoveryErr.status === 401 || recoveryErr.status === 403) {
                replayPaused = true;
              }
            }
            break;
          }
          if (result.ok && result.progressed) {
            replayError = null;
          }
          if (!result.progressed) {
            if (queue.size > 0) {
              allSaved = false;
            }
            break;
          }
        }
      } catch (err) {
        allSaved = false;
        replayError = toRecoveryError(err);
      } finally {
        replaying = false;
        inFlightReplay = null;
        if (!closed) {
          emit();
        }
      }
      return allSaved && queue.size === 0;
    })();

    inFlightReplay = task;
    return task;
  };

  const requeueTargets = async (
    targets: readonly QuarantinedSegment[],
  ): Promise<boolean> => {
    if (!targets.length || closed) return true;
    let allRestored = true;
    for (const item of targets) {
      const normalized = normalizeSegmentForSave(item.segment);
      const version = ++nextVersion;
      const seq = ++nextSeq;
      const pendingEntry: PendingJournalEntry = {
        key: journalKey(item.classroomId, normalized.id),
        classroomId: item.classroomId,
        segment: normalized,
        version,
        seq,
        updatedAt: now(),
      };
      try {
        const result = await journal.restoreQuarantined(pendingEntry);
        if (closed) return false;
        if (result.restored) {
          if (!queue.has(normalized.id)) {
            queue.set(normalized.id, {
              classroomId: pendingEntry.classroomId,
              segment: pendingEntry.segment,
              version: pendingEntry.version,
              seq: pendingEntry.seq,
            });
          }
        } else if (result.pending && !queue.has(result.pending.segment.id)) {
          if (result.pending.version > nextVersion) {
            nextVersion = result.pending.version;
          }
          if (result.pending.seq > nextSeq) {
            nextSeq = result.pending.seq;
          }
          queue.set(result.pending.segment.id, {
            classroomId: result.pending.classroomId,
            segment: normalizeSegmentForSave(result.pending.segment),
            version: result.pending.version,
            seq: result.pending.seq,
          });
        }
        quarantined = quarantined.filter((q) => q.key !== item.key);
        emit();
      } catch (err) {
        allRestored = false;
        replayError = toRecoveryError(err);
        emit();
      }
    }
    return allRestored;
  };

  const retryQuarantinedItem = async (segmentId: string): Promise<boolean> => {
    const targets = quarantined.filter((q) => q.segment.id === segmentId);
    if (!targets.length) return true;
    const restored = await requeueTargets(targets);
    const saved = await replayPending({ manual: true });
    return restored && saved;
  };

  const retryAllRetryableQuarantined = async (): Promise<boolean> => {
    const targets = quarantined.filter((q) => q.status !== 404);
    if (!targets.length) return true;
    const restored = await requeueTargets(targets);
    const saved = await replayPending({ manual: true });
    return restored && saved;
  };

  const dismissQuarantinedItem = async (segmentId: string): Promise<void> => {
    const targets = quarantined.filter((q) => q.segment.id === segmentId);
    if (!targets.length || closed) return;
    for (const target of targets) {
      await journal.deleteQuarantined(target.classroomId, target.segment.id);
    }
    const targetKeys = new Set(targets.map((item) => item.key));
    quarantined = quarantined.filter((item) => !targetKeys.has(item.key));
    emit();
  };

  const dismissOrphaned404 = async (): Promise<void> => {
    const targets = quarantined.filter((q) => q.status === 404);
    if (!targets.length || closed) return;
    for (const target of targets) {
      await journal.deleteQuarantined(target.classroomId, target.segment.id);
    }
    const targetKeys = new Set(targets.map((item) => item.key));
    quarantined = quarantined.filter((item) => !targetKeys.has(item.key));
    emit();
  };

  const clearReplayError = () => {
    if (!replayError) return;
    replayError = null;
    emit();
  };

  const close = () => {
    if (closed) return;
    closed = true;
    journal.close();
  };

  return {
    getSnapshot: () => snapshot,
    hydrate,
    pruneSuperseded: pruneSupersededInternal,
    replayPending,
    retryQuarantinedItem,
    retryAllRetryableQuarantined,
    dismissQuarantinedItem,
    dismissOrphaned404,
    clearReplayError,
    close,
  };
}
