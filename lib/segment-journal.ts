import type { Segment } from "./classroom-types";
import {
  isClosedConnectionError,
  isPermanentStorageError,
  isQuotaExceededError,
  requestToPromise,
  transactionDone,
} from "./idb-helpers";
import { applyReloadTranslationErrors } from "./semantic-translation";

export type PersistedSegment = Pick<
  Segment,
  | "id"
  | "english"
  | "chinese"
  | "offset_ms"
  | "translation_group"
  | "speaker"
  | "explicit_retry"
>;

export type PendingJournalEntry = {
  key: string;
  classroomId: string;
  segment: PersistedSegment;
  version: number;
  seq: number;
  updatedAt: number;
};

export type PendingSpeakerEntry = {
  key: string;
  classroomId: string;
  anchorId: string;
  targetIds: string[];
  speaker: string | null;
  token: number;
  updatedAt: number;
};

export type PendingBookmarkEntry = {
  key: string;
  classroomId: string;
  anchorId: string;
  targetIds: string[];
  bookmarked: boolean;
  token: number;
  updatedAt: number;
};

export type QuarantinedSegment = {
  key: string;
  classroomId: string;
  segment: PersistedSegment;
  status: number;
  reason: string;
  quarantinedAt: number;
  sourceVersion?: number;
};

export type OrphanedQuarantineGroup = {
  classroomId: string;
  items: QuarantinedSegment[];
};

function segmentsEqual(a: PersistedSegment, b: PersistedSegment): boolean {
  if (
    a.id !== b.id ||
    a.english !== b.english ||
    a.chinese !== b.chinese ||
    a.offset_ms !== b.offset_ms ||
    (a.speaker ?? null) !== (b.speaker ?? null) ||
    Boolean(a.explicit_retry) !== Boolean(b.explicit_retry)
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

function isExactQuarantinedMatch(
  existing: QuarantinedSegment,
  incoming: QuarantinedSegment,
  expectedVersion: number,
): boolean {
  return (
    existing.classroomId === incoming.classroomId &&
    segmentsEqual(existing.segment, incoming.segment) &&
    (existing.sourceVersion === undefined ||
      existing.sourceVersion === expectedVersion)
  );
}

export function filterQuarantinedForClassroom(
  quarantined: readonly QuarantinedSegment[],
  classroomId: string,
): QuarantinedSegment[] {
  return quarantined.filter((item) => item.classroomId === classroomId);
}

export function groupOrphanedQuarantined(
  quarantined: readonly QuarantinedSegment[],
  activeClassroomId?: string | null,
  targetClassroomId?: string,
): OrphanedQuarantineGroup[] {
  const filtered = targetClassroomId
    ? quarantined.filter((item) => item.classroomId === targetClassroomId)
    : activeClassroomId
      ? quarantined.filter(
          (item) =>
            item.classroomId !== activeClassroomId && item.status === 404,
        )
      : [...quarantined];
  const byClassroom = new Map<string, QuarantinedSegment[]>();
  for (const item of filtered) {
    const list = byClassroom.get(item.classroomId);
    if (list) {
      list.push(item);
    } else {
      byClassroom.set(item.classroomId, [item]);
    }
  }
  return [...byClassroom.entries()].map(([classroomId, items]) => ({
    classroomId,
    items: [...items].sort(
      (a, b) =>
        a.segment.offset_ms - b.segment.offset_ms ||
        a.quarantinedAt - b.quarantinedAt,
    ),
  }));
}

const DB_NAME = "lectureflow-segment-journal";
const DB_VERSION = 3;
const PENDING_STORE = "pending";
const PENDING_SPEAKER_STORE = "pending_speaker";
const PENDING_BOOKMARK_STORE = "pending_bookmark";
const QUARANTINE_STORE = "quarantine";
const CLASSROOM_INDEX = "by_classroom";
const INITIAL_REOPEN_COOLDOWN_MS = 1_000;
const MAX_REOPEN_COOLDOWN_MS = 10_000;

export type SegmentJournalOptions = {
  now?: () => number;
  initialCooldownMs?: number;
  maxCooldownMs?: number;
};

export function journalKey(classroomId: string, segmentId: string): string {
  return `${classroomId}:${segmentId}`;
}

export function collectRefinedSegmentIds(
  segments: Pick<Segment, "id" | "chinese" | "translation_group">[],
): Set<string> {
  const refined = new Set<string>();
  for (const row of segments) {
    const ids = row.translation_group;
    if (ids?.length && row.chinese.trim()) {
      refined.add(row.id);
      if (ids[0] === row.id) {
        for (const id of ids) refined.add(id);
      }
    }
  }
  return refined;
}

function referencesRetiredSegment(
  segment: Pick<PersistedSegment, "id" | "translation_group">,
  retiredIds: ReadonlySet<string> | null,
): boolean {
  if (!retiredIds || retiredIds.size === 0) return false;
  if (retiredIds.has(segment.id)) return true;
  const group = segment.translation_group;
  return Boolean(group?.some((memberId) => retiredIds.has(memberId)));
}

function isAllowedExplicitRetryForManualRow(
  serverRow: Segment,
  pending: PersistedSegment,
): boolean {
  return (
    Boolean(pending.explicit_retry) &&
    !pending.translation_group?.length &&
    Boolean(pending.chinese.trim()) &&
    !serverRow.chinese.trim() &&
    serverRow.english === pending.english
  );
}

function referencesManuallyEditedGroupMember(
  segment: Pick<PersistedSegment, "id" | "translation_group">,
  serverById: ReadonlyMap<string, Segment>,
): boolean {
  const group = segment.translation_group;
  if (!group?.length) return false;
  if (serverById.get(segment.id)?.manually_edited) return true;
  return group.some((memberId) =>
    Boolean(serverById.get(memberId)?.manually_edited),
  );
}

function isSupersededPendingEntry(
  serverRow: Segment | undefined,
  pending: PersistedSegment,
  serverById: ReadonlyMap<string, Segment>,
  refinedServerIds: ReadonlySet<string>,
  retiredIds: ReadonlySet<string> | null,
): boolean {
  if (referencesRetiredSegment(pending, retiredIds)) return true;
  if (referencesManuallyEditedGroupMember(pending, serverById)) return true;
  if (!serverRow) return false;
  if (serverRow.english !== pending.english) return true;
  if (!pending.translation_group?.length) {
    if (refinedServerIds.has(serverRow.id)) return true;
    if (
      serverRow.manually_edited &&
      !isAllowedExplicitRetryForManualRow(serverRow, pending)
    ) {
      return true;
    }
  }
  return false;
}

export function findSupersededPendingEntries(
  serverSegments: Segment[],
  pendingEntries: PendingJournalEntry[],
  retiredSegmentIds?: Iterable<string>,
): PendingJournalEntry[] {
  if (!pendingEntries.length) return [];
  const serverById = new Map<string, Segment>();
  for (const row of serverSegments) {
    serverById.set(row.id, row);
  }
  const refinedServerIds = serverSegments.length
    ? collectRefinedSegmentIds(serverSegments)
    : new Set<string>();
  const retiredIds = retiredSegmentIds ? new Set(retiredSegmentIds) : null;
  if (!serverById.size && (!retiredIds || !retiredIds.size)) return [];
  return pendingEntries.filter((entry) =>
    isSupersededPendingEntry(
      serverById.get(entry.segment.id),
      entry.segment,
      serverById,
      refinedServerIds,
      retiredIds,
    ),
  );
}

export function mergePendingSegments(
  serverSegments: Segment[],
  pendingEntries: PendingJournalEntry[],
  retiredSegmentIds?: Iterable<string>,
): Segment[] {
  if (!pendingEntries.length) {
    return applyReloadTranslationErrors(serverSegments);
  }
  const orderedPending = [...pendingEntries].sort((a, b) => a.seq - b.seq);
  const retiredIds = retiredSegmentIds ? new Set(retiredSegmentIds) : null;
  const serverById = new Map<string, Segment>();
  for (const row of serverSegments) {
    serverById.set(row.id, row);
  }
  const byId = new Map<string, PendingJournalEntry>();
  for (const entry of orderedPending) {
    byId.set(entry.segment.id, entry);
  }
  const refinedServerIds = collectRefinedSegmentIds(serverSegments);
  const seen = new Set<string>();
  const merged = serverSegments.map((row) => {
    const pending = byId.get(row.id);
    if (!pending) return row;
    seen.add(row.id);
    if (
      isSupersededPendingEntry(
        row,
        pending.segment,
        serverById,
        refinedServerIds,
        retiredIds,
      )
    ) {
      return row;
    }
    const chinese =
      !pending.segment.translation_group?.length &&
      !pending.segment.chinese.trim() &&
      row.chinese.trim()
        ? row.chinese
        : pending.segment.chinese;
    return {
      ...row,
      english: pending.segment.english,
      chinese,
      offset_ms: pending.segment.offset_ms,
      translation_group: pending.segment.translation_group,
      ...(pending.segment.speaker ? { speaker: pending.segment.speaker } : {}),
    };
  });
  const unmatched: PendingJournalEntry[] = [];
  for (const entry of orderedPending) {
    if (seen.has(entry.segment.id)) continue;
    seen.add(entry.segment.id);
    if (
      isSupersededPendingEntry(
        undefined,
        entry.segment,
        serverById,
        refinedServerIds,
        retiredIds,
      )
    ) {
      continue;
    }
    unmatched.push(entry);
  }
  if (!unmatched.length) {
    return applyReloadTranslationErrors(merged);
  }
  unmatched.sort(
    (a, b) => a.segment.offset_ms - b.segment.offset_ms || a.seq - b.seq,
  );
  const combined: Segment[] = [];
  let mIdx = 0;
  let uIdx = 0;
  while (mIdx < merged.length && uIdx < unmatched.length) {
    if (merged[mIdx].offset_ms <= unmatched[uIdx].segment.offset_ms) {
      combined.push(merged[mIdx++]);
    } else {
      combined.push({ ...unmatched[uIdx++].segment });
    }
  }
  while (mIdx < merged.length) {
    combined.push(merged[mIdx++]);
  }
  while (uIdx < unmatched.length) {
    combined.push({ ...unmatched[uIdx++].segment });
  }
  return applyReloadTranslationErrors(combined);
}

export function applyPendingSpeakerEdits(
  segments: Segment[],
  pendingSpeakers: readonly PendingSpeakerEntry[],
): Segment[] {
  if (!segments.length || !pendingSpeakers.length) return segments;
  const ordered = [...pendingSpeakers].sort(
    (a, b) => a.token - b.token || a.updatedAt - b.updatedAt,
  );
  const speakerById = new Map<string, string | null>();
  for (const entry of ordered) {
    const cleaned = entry.speaker?.trim() || null;
    speakerById.set(entry.anchorId, cleaned);
    for (const targetId of entry.targetIds) {
      speakerById.set(targetId, cleaned);
    }
  }
  let changed = false;
  const next = segments.map((row) => {
    if (!speakerById.has(row.id)) return row;
    const nextSpeaker = speakerById.get(row.id);
    if (nextSpeaker) {
      if (row.speaker === nextSpeaker) return row;
      changed = true;
      return { ...row, speaker: nextSpeaker };
    }
    if (row.speaker === undefined) return row;
    changed = true;
    const rest = { ...row };
    delete rest.speaker;
    return rest;
  });
  return changed ? next : segments;
}

export function applyPendingBookmarkEdits(
  segments: Segment[],
  pendingBookmarks: readonly PendingBookmarkEntry[],
): Segment[] {
  if (!segments.length || !pendingBookmarks.length) return segments;
  const ordered = [...pendingBookmarks].sort(
    (a, b) => a.token - b.token || a.updatedAt - b.updatedAt,
  );
  const bookmarkById = new Map<string, boolean>();
  for (const entry of ordered) {
    const nextFlag = Boolean(entry.bookmarked);
    bookmarkById.set(entry.anchorId, nextFlag);
    for (const targetId of entry.targetIds) {
      bookmarkById.set(targetId, nextFlag);
    }
  }
  let changed = false;
  const next = segments.map((row) => {
    if (!bookmarkById.has(row.id)) return row;
    const nextBookmarked = bookmarkById.get(row.id);
    if (nextBookmarked) {
      if (row.bookmarked) return row;
      changed = true;
      return { ...row, bookmarked: true };
    }
    if (!row.bookmarked) return row;
    changed = true;
    const rest = { ...row };
    delete rest.bookmarked;
    return rest;
  });
  return changed ? next : segments;
}

type TransactionGuard = (fn: () => void) => () => void;

async function runReadWriteTransaction(
  db: IDBDatabase,
  stores: string | string[],
  run: (tx: IDBTransaction, guard: TransactionGuard) => void,
): Promise<void> {
  const tx = db.transaction(stores, "readwrite");
  const done = transactionDone(tx);
  let txError: unknown = null;
  let hasTxError = false;

  const fail = (err: unknown) => {
    if (!hasTxError) {
      hasTxError = true;
      txError = err;
    }
    try {
      tx.abort();
    } catch {
      // ignore if already aborting
    }
  };

  const guard: TransactionGuard = (fn) => () => {
    try {
      fn();
    } catch (err) {
      fail(err);
    }
  };

  try {
    run(tx, guard);
  } catch (err) {
    fail(err);
  }

  try {
    await done;
  } catch (err) {
    throw hasTxError ? txError : err;
  }
  if (hasTxError) throw txError;
}

export type RestoreQuarantinedResult = {
  restored: boolean;
  pending?: PendingJournalEntry;
};

export interface SegmentJournal {
  putPending(entry: PendingJournalEntry): Promise<void>;
  ackPending(
    classroomId: string,
    segmentId: string,
    version: number,
  ): Promise<void>;
  ackPendingBatch?(
    classroomId: string,
    items: readonly { segmentId: string; version: number }[],
  ): Promise<void>;
  quarantinePending(
    entry: QuarantinedSegment,
    expectedVersion: number,
  ): Promise<boolean>;
  quarantinePendingForClassroom(
    classroomId: string,
    status: number,
    reason: string,
  ): Promise<QuarantinedSegment[]>;
  restoreQuarantined(
    entry: PendingJournalEntry,
  ): Promise<RestoreQuarantinedResult>;
  listAllPending(): Promise<PendingJournalEntry[]>;
  listPendingForClassroom(classroomId: string): Promise<PendingJournalEntry[]>;
  putPendingSpeaker(entry: PendingSpeakerEntry): Promise<void>;
  ackPendingSpeaker(
    classroomId: string,
    anchorId: string,
    token?: number,
  ): Promise<void>;
  listAllPendingSpeakers(): Promise<PendingSpeakerEntry[]>;
  listPendingSpeakersForClassroom(
    classroomId: string,
  ): Promise<PendingSpeakerEntry[]>;
  putPendingBookmark(entry: PendingBookmarkEntry): Promise<void>;
  ackPendingBookmark(
    classroomId: string,
    anchorId: string,
    token?: number,
  ): Promise<void>;
  clearPendingBookmarksForClassroom(classroomId: string): Promise<void>;
  listAllPendingBookmarks(): Promise<PendingBookmarkEntry[]>;
  listPendingBookmarksForClassroom(
    classroomId: string,
  ): Promise<PendingBookmarkEntry[]>;
  putQuarantined(entry: QuarantinedSegment): Promise<void>;
  /**
   * Removes a quarantined segment record.
   * When `expectedSourceVersion` is provided, deletion only proceeds if the stored
   * record has `sourceVersion === expectedSourceVersion` (preserving newer versions
   * as well as legacy entries with `sourceVersion === undefined`). Omit
   * `expectedSourceVersion` to delete unconditionally.
   */
  deleteQuarantined(
    classroomId: string,
    segmentId: string,
    expectedSourceVersion?: number,
  ): Promise<void>;
  listAllQuarantined(): Promise<QuarantinedSegment[]>;
  listQuarantinedForClassroom(
    classroomId: string,
  ): Promise<QuarantinedSegment[]>;
  /** Returns true when backed by durable IndexedDB storage rather than an ephemeral in-memory fallback. */
  isDurable?(): Promise<boolean>;
  close(): void;
}

type DirtyPendingOp =
  | { kind: "put"; classroomId: string }
  | { kind: "delete"; classroomId: string; version: number };

type DirtyPendingSpeakerOp =
  | { kind: "put"; classroomId: string }
  | { kind: "delete"; classroomId: string; token?: number };

type DirtyPendingBookmarkOp =
  | { kind: "put"; classroomId: string }
  | { kind: "delete"; classroomId: string; token?: number };

type DirtyQuarantineOp =
  | { kind: "put"; classroomId: string }
  | { kind: "delete"; classroomId: string; expectedSourceVersion?: number };

type DirtyClassroomQuarantine = {
  status: number;
  reason: string;
  quarantinedAt: number;
};

export function createSegmentJournal(
  idbFactory?: IDBFactory | null,
  options?: SegmentJournalOptions,
): SegmentJournal {
  const memoryPending = new Map<string, PendingJournalEntry>();
  const memoryPendingSpeaker = new Map<string, PendingSpeakerEntry>();
  const memoryPendingBookmark = new Map<string, PendingBookmarkEntry>();
  const memoryQuarantine = new Map<string, QuarantinedSegment>();
  const dirtyPending = new Map<string, DirtyPendingOp>();
  const dirtyPendingSpeaker = new Map<string, DirtyPendingSpeakerOp>();
  const dirtyPendingBookmark = new Map<string, DirtyPendingBookmarkOp>();
  const dirtyQuarantine = new Map<string, DirtyQuarantineOp>();
  const dirtyClassroomQuarantines = new Map<string, DirtyClassroomQuarantine>();
  const dirtyClassroomBookmarkClears = new Map<string, number>();
  const keyChains = new Map<
    string,
    { classroomId: string; tail: Promise<void> }
  >();
  const classroomBarriers = new Map<string, Promise<void>>();
  const backfillInFlight = new Map<string, Promise<void>>();
  const getNow = options?.now ?? (() => Date.now());
  const initialCooldownMs = Math.max(
    0,
    options?.initialCooldownMs ?? INITIAL_REOPEN_COOLDOWN_MS,
  );
  const maxCooldownMs = Math.max(
    initialCooldownMs,
    options?.maxCooldownMs ?? MAX_REOPEN_COOLDOWN_MS,
  );
  let dbPromise: Promise<IDBDatabase | null> | null = null;
  let permanentlyDisabled = false;
  let closed = false;
  let consecutiveTransientFailures = 0;
  let reopenNotBefore = 0;

  const isInCooldown = (): boolean =>
    reopenNotBefore > 0 && getNow() < reopenNotBefore;

  const enterDegradedCooldown = () => {
    if (permanentlyDisabled || closed) return;
    const delayMs = Math.min(
      maxCooldownMs,
      initialCooldownMs * 2 ** consecutiveTransientFailures,
    );
    consecutiveTransientFailures = Math.min(
      consecutiveTransientFailures + 1,
      10,
    );
    reopenNotBefore = getNow() + delayMs;
  };

  const resetDegradedCooldown = () => {
    consecutiveTransientFailures = 0;
    reopenNotBefore = 0;
  };

  const canTrackDirty = (): boolean => !permanentlyDisabled && !closed;

  const markDirtyPendingPut = (key: string, classroomId: string) => {
    if (!canTrackDirty()) return;
    dirtyPending.set(key, { kind: "put", classroomId });
  };

  const markDirtyPendingDelete = (
    key: string,
    classroomId: string,
    version: number,
  ) => {
    if (!canTrackDirty()) return;
    const existing = dirtyPending.get(key);
    if (existing?.kind === "delete" && existing.version > version) {
      return;
    }
    dirtyPending.set(key, { kind: "delete", classroomId, version });
  };

  const markDirtyPendingSpeakerPut = (key: string, classroomId: string) => {
    if (!canTrackDirty()) return;
    dirtyPendingSpeaker.set(key, { kind: "put", classroomId });
  };

  const markDirtyPendingSpeakerDelete = (
    key: string,
    classroomId: string,
    token?: number,
  ) => {
    if (!canTrackDirty()) return;
    const existing = dirtyPendingSpeaker.get(key);
    if (
      existing?.kind === "delete" &&
      token !== undefined &&
      (existing.token === undefined || existing.token > token)
    ) {
      return;
    }
    dirtyPendingSpeaker.set(key, { kind: "delete", classroomId, token });
  };

  const markDirtyPendingBookmarkPut = (key: string, classroomId: string) => {
    if (!canTrackDirty()) return;
    dirtyPendingBookmark.set(key, { kind: "put", classroomId });
  };

  const markDirtyPendingBookmarkDelete = (
    key: string,
    classroomId: string,
    token?: number,
  ) => {
    if (!canTrackDirty()) return;
    const existing = dirtyPendingBookmark.get(key);
    if (
      existing?.kind === "delete" &&
      token !== undefined &&
      (existing.token === undefined || existing.token > token)
    ) {
      return;
    }
    dirtyPendingBookmark.set(key, { kind: "delete", classroomId, token });
  };

  const markDirtyQuarantinePut = (key: string, classroomId: string) => {
    if (!canTrackDirty()) return;
    dirtyQuarantine.set(key, { kind: "put", classroomId });
  };

  const markDirtyQuarantineDelete = (
    key: string,
    classroomId: string,
    expectedSourceVersion?: number,
  ) => {
    if (!canTrackDirty()) return;
    const existing = dirtyQuarantine.get(key);
    if (
      existing?.kind === "delete" &&
      expectedSourceVersion !== undefined &&
      (existing.expectedSourceVersion === undefined ||
        existing.expectedSourceVersion > expectedSourceVersion)
    ) {
      return;
    }
    dirtyQuarantine.set(key, {
      kind: "delete",
      classroomId,
      expectedSourceVersion,
    });
  };

  const hasDirtyEntries = (classroomId?: string): boolean => {
    if (classroomId === undefined) {
      return (
        dirtyPending.size > 0 ||
        dirtyPendingSpeaker.size > 0 ||
        dirtyPendingBookmark.size > 0 ||
        dirtyQuarantine.size > 0 ||
        dirtyClassroomQuarantines.size > 0 ||
        dirtyClassroomBookmarkClears.size > 0
      );
    }
    if (
      dirtyClassroomQuarantines.has(classroomId) ||
      dirtyClassroomBookmarkClears.has(classroomId)
    ) {
      return true;
    }
    for (const op of dirtyPending.values()) {
      if (op.classroomId === classroomId) return true;
    }
    for (const op of dirtyPendingSpeaker.values()) {
      if (op.classroomId === classroomId) return true;
    }
    for (const op of dirtyPendingBookmark.values()) {
      if (op.classroomId === classroomId) return true;
    }
    for (const op of dirtyQuarantine.values()) {
      if (op.classroomId === classroomId) return true;
    }
    return false;
  };

  const clearDirtyTracking = () => {
    dirtyPending.clear();
    dirtyPendingSpeaker.clear();
    dirtyPendingBookmark.clear();
    dirtyQuarantine.clear();
    dirtyClassroomQuarantines.clear();
    dirtyClassroomBookmarkClears.clear();
  };

  const disablePermanently = (
    target?: Promise<IDBDatabase | null> | null,
  ) => {
    permanentlyDisabled = true;
    clearDirtyTracking();
    if (target) {
      invalidateDbPromise(target);
    }
  };

  const collectDirtyClassroomIds = (): Set<string> => {
    const classroomIds = new Set<string>();
    for (const op of dirtyPending.values()) classroomIds.add(op.classroomId);
    for (const op of dirtyPendingSpeaker.values()) {
      classroomIds.add(op.classroomId);
    }
    for (const op of dirtyPendingBookmark.values()) {
      classroomIds.add(op.classroomId);
    }
    for (const op of dirtyQuarantine.values()) classroomIds.add(op.classroomId);
    for (const cid of dirtyClassroomQuarantines.keys()) classroomIds.add(cid);
    for (const cid of dirtyClassroomBookmarkClears.keys()) {
      classroomIds.add(cid);
    }
    return classroomIds;
  };

  const invalidateDbPromise = (
    target: Promise<IDBDatabase | null> | null,
  ) => {
    if (target && dbPromise === target) {
      dbPromise = null;
    }
  };

  const runSerializedForKey = <T>(
    key: string,
    classroomId: string,
    fn: () => Promise<T>,
  ): Promise<T> => {
    const prevKey = keyChains.get(key)?.tail;
    const prevBarrier = classroomBarriers.get(classroomId);
    const waitPrev =
      prevKey && prevBarrier
        ? Promise.all([prevKey, prevBarrier]).then(() => undefined)
        : (prevKey ?? prevBarrier ?? Promise.resolve());
    const result = waitPrev.then(fn);
    const tail: Promise<void> = result.then(
      () => undefined,
      () => undefined,
    );
    keyChains.set(key, { classroomId, tail });
    void tail.finally(() => {
      if (keyChains.get(key)?.tail === tail) {
        keyChains.delete(key);
      }
    });
    return result;
  };

  const runSerializedForClassroom = <T>(
    classroomId: string,
    fn: () => Promise<T>,
  ): Promise<T> => {
    const prevBarrier = classroomBarriers.get(classroomId);
    const inFlight: Promise<void>[] = [];
    if (prevBarrier) {
      inFlight.push(prevBarrier);
    }
    for (const entry of keyChains.values()) {
      if (entry.classroomId === classroomId) {
        inFlight.push(entry.tail);
      }
    }
    const waitPrev =
      inFlight.length > 0
        ? Promise.all(inFlight).then(() => undefined)
        : Promise.resolve();
    const result = waitPrev.then(fn);
    const tail: Promise<void> = result.then(
      () => undefined,
      () => undefined,
    );
    classroomBarriers.set(classroomId, tail);
    void tail.finally(() => {
      if (classroomBarriers.get(classroomId) === tail) {
        classroomBarriers.delete(classroomId);
      }
    });
    return result;
  };

  const waitForInFlight = async (classroomId?: string): Promise<void> => {
    const pending: Promise<void>[] = [];
    if (classroomId === undefined) {
      for (const barrier of classroomBarriers.values()) {
        pending.push(barrier);
      }
      for (const entry of keyChains.values()) {
        pending.push(entry.tail);
      }
    } else {
      const barrier = classroomBarriers.get(classroomId);
      if (barrier) {
        pending.push(barrier);
      }
      for (const entry of keyChains.values()) {
        if (entry.classroomId === classroomId) {
          pending.push(entry.tail);
        }
      }
    }
    if (pending.length > 0) {
      await Promise.all(pending);
    }
  };

  const getFactory = (): IDBFactory | null => {
    if (idbFactory !== undefined) return idbFactory;
    try {
      return typeof indexedDB !== "undefined" ? indexedDB : null;
    } catch {
      return null;
    }
  };

  const openDb = (): Promise<IDBDatabase | null> => {
    if (permanentlyDisabled || closed || isInCooldown()) {
      return Promise.resolve(null);
    }
    if (dbPromise) return dbPromise;
    const factory = getFactory();
    if (!factory) {
      disablePermanently();
      return Promise.resolve(null);
    }
    let currentPromise: Promise<IDBDatabase | null> | null = null;
    let failedOrBlocked = false;
    currentPromise = new Promise<IDBDatabase | null>((resolve) => {
      let settled = false;
      try {
        const request = factory.open(DB_NAME, DB_VERSION);
        request.onupgradeneeded = () => {
          const db = request.result;
          if (!db.objectStoreNames.contains(PENDING_STORE)) {
            const store = db.createObjectStore(PENDING_STORE, {
              keyPath: "key",
            });
            store.createIndex(CLASSROOM_INDEX, "classroomId", {
              unique: false,
            });
          }
          if (!db.objectStoreNames.contains(QUARANTINE_STORE)) {
            const store = db.createObjectStore(QUARANTINE_STORE, {
              keyPath: "key",
            });
            store.createIndex(CLASSROOM_INDEX, "classroomId", {
              unique: false,
            });
          }
          if (!db.objectStoreNames.contains(PENDING_SPEAKER_STORE)) {
            const store = db.createObjectStore(PENDING_SPEAKER_STORE, {
              keyPath: "key",
            });
            store.createIndex(CLASSROOM_INDEX, "classroomId", {
              unique: false,
            });
          }
          if (!db.objectStoreNames.contains(PENDING_BOOKMARK_STORE)) {
            const store = db.createObjectStore(PENDING_BOOKMARK_STORE, {
              keyPath: "key",
            });
            store.createIndex(CLASSROOM_INDEX, "classroomId", {
              unique: false,
            });
          }
        };
        request.onsuccess = () => {
          const db = request.result;
          if (settled || closed) {
            try {
              db.close();
            } catch {
              // Ignore close failures on late success after onblocked/onerror/close.
            }
            if (!settled) {
              settled = true;
              failedOrBlocked = true;
              invalidateDbPromise(currentPromise);
              resolve(null);
            }
            return;
          }
          settled = true;
          resetDegradedCooldown();
          db.onclose = () => {
            invalidateDbPromise(currentPromise);
          };
          db.onversionchange = () => {
            invalidateDbPromise(currentPromise);
            try {
              db.close();
            } catch {
              // Ignore close failures during version change.
            }
          };
          resolve(db);
        };
        request.onerror = () => {
          if (settled) return;
          settled = true;
          failedOrBlocked = true;
          if (isPermanentStorageError(request.error)) {
            disablePermanently(currentPromise);
          } else {
            enterDegradedCooldown();
            invalidateDbPromise(currentPromise);
          }
          resolve(null);
        };
        request.onblocked = () => {
          if (settled) return;
          settled = true;
          failedOrBlocked = true;
          invalidateDbPromise(currentPromise);
          resolve(null);
        };
      } catch (err) {
        if (settled) return;
        settled = true;
        failedOrBlocked = true;
        if (isPermanentStorageError(err)) {
          disablePermanently(currentPromise);
        } else {
          enterDegradedCooldown();
          invalidateDbPromise(currentPromise);
        }
        resolve(null);
      }
    });
    if (!failedOrBlocked && !closed) {
      dbPromise = currentPromise;
    }
    return currentPromise;
  };

  const getDbEntry = async (): Promise<{
    db: IDBDatabase;
    promise: Promise<IDBDatabase | null>;
  } | null> => {
    if (permanentlyDisabled || closed || isInCooldown()) return null;
    const promise = openDb();
    const db = await promise;
    if (!db || closed) {
      if (db && closed) {
        try {
          db.close();
        } catch {
          // Ignore close failures when journal is already closed.
        }
      }
      return null;
    }
    return { db, promise };
  };

  const backfillClassroom = async (classroomId: string): Promise<void> => {
    if (permanentlyDisabled || closed || isInCooldown()) return;

    const pendingOps = new Map<string, DirtyPendingOp>();
    for (const [key, op] of dirtyPending.entries()) {
      if (op.classroomId === classroomId) {
        pendingOps.set(key, op);
      }
    }
    const speakerOps = new Map<string, DirtyPendingSpeakerOp>();
    for (const [key, op] of dirtyPendingSpeaker.entries()) {
      if (op.classroomId === classroomId) {
        speakerOps.set(key, op);
      }
    }
    const bookmarkOps = new Map<string, DirtyPendingBookmarkOp>();
    for (const [key, op] of dirtyPendingBookmark.entries()) {
      if (op.classroomId === classroomId) {
        bookmarkOps.set(key, op);
      }
    }
    const quarantineOps = new Map<string, DirtyQuarantineOp>();
    for (const [key, op] of dirtyQuarantine.entries()) {
      if (op.classroomId === classroomId) {
        quarantineOps.set(key, op);
      }
    }
    const classroomQuarantine = dirtyClassroomQuarantines.get(classroomId);
    const bookmarkClearAt = dirtyClassroomBookmarkClears.get(classroomId);

    if (
      pendingOps.size === 0 &&
      speakerOps.size === 0 &&
      bookmarkOps.size === 0 &&
      quarantineOps.size === 0 &&
      !classroomQuarantine &&
      bookmarkClearAt === undefined
    ) {
      return;
    }

    const bookmarkClearCutoff =
      classroomQuarantine && bookmarkClearAt !== undefined
        ? Math.max(classroomQuarantine.quarantinedAt, bookmarkClearAt)
        : (classroomQuarantine?.quarantinedAt ?? bookmarkClearAt);

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const entry = await getDbEntry();
      if (!entry) return;
      try {
        await runReadWriteTransaction(
          entry.db,
          [
            PENDING_STORE,
            PENDING_SPEAKER_STORE,
            PENDING_BOOKMARK_STORE,
            QUARANTINE_STORE,
          ],
          (tx, guard) => {
            const pendingStore = tx.objectStore(PENDING_STORE);
            const speakerStore = tx.objectStore(PENDING_SPEAKER_STORE);
            const bookmarkStore = tx.objectStore(PENDING_BOOKMARK_STORE);
            const quarantineStore = tx.objectStore(QUARANTINE_STORE);

            if (classroomQuarantine) {
              const getAllPendingReq = pendingStore
                .index(CLASSROOM_INDEX)
                .getAll(classroomId);
              getAllPendingReq.onsuccess = guard(() => {
                const rows =
                  (getAllPendingReq.result as
                    | PendingJournalEntry[]
                    | undefined) ?? [];
                for (const row of rows) {
                  if (
                    pendingOps.has(row.key) ||
                    row.updatedAt > classroomQuarantine.quarantinedAt
                  ) {
                    continue;
                  }
                  pendingStore.delete(row.key);
                  if (!quarantineOps.has(row.key)) {
                    quarantineStore.put({
                      key: row.key,
                      classroomId: row.classroomId,
                      segment: row.segment,
                      status: classroomQuarantine.status,
                      reason: classroomQuarantine.reason,
                      quarantinedAt: classroomQuarantine.quarantinedAt,
                      sourceVersion: row.version,
                    } satisfies QuarantinedSegment);
                  }
                }
              });

              const getAllSpeakersReq = speakerStore
                .index(CLASSROOM_INDEX)
                .getAll(classroomId);
              getAllSpeakersReq.onsuccess = guard(() => {
                const rows =
                  (getAllSpeakersReq.result as
                    | PendingSpeakerEntry[]
                    | undefined) ?? [];
                for (const row of rows) {
                  if (
                    speakerOps.has(row.key) ||
                    row.updatedAt > classroomQuarantine.quarantinedAt
                  ) {
                    continue;
                  }
                  speakerStore.delete(row.key);
                }
              });
            }

            if (bookmarkClearCutoff !== undefined) {
              const getAllBookmarksReq = bookmarkStore
                .index(CLASSROOM_INDEX)
                .getAll(classroomId);
              getAllBookmarksReq.onsuccess = guard(() => {
                const rows =
                  (getAllBookmarksReq.result as
                    | PendingBookmarkEntry[]
                    | undefined) ?? [];
                for (const row of rows) {
                  if (
                    bookmarkOps.has(row.key) ||
                    row.updatedAt > bookmarkClearCutoff
                  ) {
                    continue;
                  }
                  bookmarkStore.delete(row.key);
                }
              });
            }

            for (const [key, op] of pendingOps.entries()) {
              if (op.kind === "put") {
                const memEntry = memoryPending.get(key);
                if (!memEntry) continue;
                const getReq = pendingStore.get(key);
                getReq.onsuccess = guard(() => {
                  const existing = getReq.result as
                    | PendingJournalEntry
                    | undefined;
                  if (existing && memEntry.version < existing.version) {
                    return;
                  }
                  const nextEntry: PendingJournalEntry = existing
                    ? { ...memEntry, seq: existing.seq }
                    : memEntry;
                  pendingStore.put(nextEntry);
                });
              } else {
                const getReq = pendingStore.get(key);
                getReq.onsuccess = guard(() => {
                  const existing = getReq.result as
                    | PendingJournalEntry
                    | undefined;
                  if (existing && existing.version === op.version) {
                    pendingStore.delete(key);
                  }
                });
              }
            }

            for (const [key, op] of speakerOps.entries()) {
              if (op.kind === "put") {
                const memEntry = memoryPendingSpeaker.get(key);
                if (!memEntry) continue;
                const getReq = speakerStore.get(key);
                getReq.onsuccess = guard(() => {
                  const existing = getReq.result as
                    | PendingSpeakerEntry
                    | undefined;
                  if (existing && memEntry.token < existing.token) {
                    return;
                  }
                  speakerStore.put(memEntry);
                });
              } else {
                const getReq = speakerStore.get(key);
                getReq.onsuccess = guard(() => {
                  const existing = getReq.result as
                    | PendingSpeakerEntry
                    | undefined;
                  if (
                    existing &&
                    (op.token === undefined || existing.token === op.token)
                  ) {
                    speakerStore.delete(key);
                  }
                });
              }
            }

            for (const [key, op] of bookmarkOps.entries()) {
              if (op.kind === "put") {
                const memEntry = memoryPendingBookmark.get(key);
                if (!memEntry) continue;
                const getReq = bookmarkStore.get(key);
                getReq.onsuccess = guard(() => {
                  const existing = getReq.result as
                    | PendingBookmarkEntry
                    | undefined;
                  if (existing && memEntry.token < existing.token) {
                    return;
                  }
                  bookmarkStore.put(memEntry);
                });
              } else {
                const getReq = bookmarkStore.get(key);
                getReq.onsuccess = guard(() => {
                  const existing = getReq.result as
                    | PendingBookmarkEntry
                    | undefined;
                  if (
                    existing &&
                    (op.token === undefined || existing.token === op.token)
                  ) {
                    bookmarkStore.delete(key);
                  }
                });
              }
            }

            for (const [key, op] of quarantineOps.entries()) {
              if (op.kind === "put") {
                const memEntry = memoryQuarantine.get(key);
                if (!memEntry) continue;
                quarantineStore.put(memEntry);
              } else if (op.expectedSourceVersion === undefined) {
                quarantineStore.delete(key);
              } else {
                const getReq = quarantineStore.get(key);
                getReq.onsuccess = guard(() => {
                  const existing = getReq.result as
                    | QuarantinedSegment
                    | undefined;
                  if (
                    existing &&
                    existing.sourceVersion === op.expectedSourceVersion
                  ) {
                    quarantineStore.delete(key);
                  }
                });
              }
            }
          },
        );

        for (const [key, op] of pendingOps.entries()) {
          if (dirtyPending.get(key) === op) {
            dirtyPending.delete(key);
          }
        }
        for (const [key, op] of speakerOps.entries()) {
          if (dirtyPendingSpeaker.get(key) === op) {
            dirtyPendingSpeaker.delete(key);
          }
        }
        for (const [key, op] of bookmarkOps.entries()) {
          if (dirtyPendingBookmark.get(key) === op) {
            dirtyPendingBookmark.delete(key);
          }
        }
        for (const [key, op] of quarantineOps.entries()) {
          if (dirtyQuarantine.get(key) === op) {
            dirtyQuarantine.delete(key);
          }
        }
        if (
          classroomQuarantine &&
          dirtyClassroomQuarantines.get(classroomId) === classroomQuarantine
        ) {
          dirtyClassroomQuarantines.delete(classroomId);
        }
        if (
          bookmarkClearAt !== undefined &&
          dirtyClassroomBookmarkClears.get(classroomId) === bookmarkClearAt
        ) {
          dirtyClassroomBookmarkClears.delete(classroomId);
        }
        resetDegradedCooldown();
        return;
      } catch (err) {
        if (attempt === 0 && !closed && isClosedConnectionError(err)) {
          invalidateDbPromise(entry.promise);
          try {
            entry.db.close();
          } catch {
            // Ignore close failures on an already-closed handle.
          }
          continue;
        }
        if (isPermanentStorageError(err)) {
          disablePermanently(entry.promise);
        } else {
          if (!isQuotaExceededError(err)) {
            invalidateDbPromise(entry.promise);
            if (isClosedConnectionError(err)) {
              try {
                entry.db.close();
              } catch {
                // Ignore close failures on an already-closed handle.
              }
            }
          }
          enterDegradedCooldown();
        }
        return;
      }
    }
  };

  const scheduleDirtyBackfill = () => {
    if (
      permanentlyDisabled ||
      closed ||
      isInCooldown() ||
      !hasDirtyEntries()
    ) {
      return;
    }
    const classroomIds = collectDirtyClassroomIds();
    for (const cid of classroomIds) {
      if (backfillInFlight.has(cid)) continue;
      const task = runSerializedForClassroom(cid, () => backfillClassroom(cid));
      backfillInFlight.set(cid, task);
      void task.finally(() => {
        if (backfillInFlight.get(cid) === task) {
          backfillInFlight.delete(cid);
        }
      });
    }
  };

  const withDb = async <T>(
    run: (db: IDBDatabase) => Promise<T>,
    fallback: () => T,
    classroomId?: string,
  ): Promise<T> => {
    if (hasDirtyEntries(classroomId)) {
      return fallback();
    }
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const entry = await getDbEntry();
      if (!entry) return fallback();
      try {
        return await run(entry.db);
      } catch (err) {
        if (attempt === 0 && !closed && isClosedConnectionError(err)) {
          invalidateDbPromise(entry.promise);
          try {
            entry.db.close();
          } catch {
            // Ignore close failures on an already-closed handle.
          }
          continue;
        }
        if (isClosedConnectionError(err)) {
          try {
            entry.db.close();
          } catch {
            // Ignore close failures on an already-closed handle.
          }
        }
        if (isPermanentStorageError(err)) {
          disablePermanently(entry.promise);
        } else {
          invalidateDbPromise(entry.promise);
          if (!closed) {
            enterDegradedCooldown();
          }
        }
        return fallback();
      }
    }
    return fallback();
  };

  const withDbWrite = async <T>(
    run: (db: IDBDatabase) => Promise<T>,
    fallback: () => T,
  ): Promise<T> => {
    let lastClosedErr: unknown;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const entry = await getDbEntry();
      if (!entry) {
        if (attempt > 0 && !closed) {
          throw lastClosedErr;
        }
        return fallback();
      }
      try {
        return await run(entry.db);
      } catch (err) {
        if (isPermanentStorageError(err)) {
          disablePermanently(entry.promise);
          throw err;
        }
        if (isClosedConnectionError(err)) {
          invalidateDbPromise(entry.promise);
          try {
            entry.db.close();
          } catch {
            // Ignore close failures on an already-closed handle.
          }
          if (attempt === 0 && !closed) {
            lastClosedErr = err;
            continue;
          }
        }
        throw err;
      }
    }
    return fallback();
  };

  const ackPendingImpl = (
    classroomId: string,
    segmentId: string,
    version: number,
  ): Promise<void> => {
    const key = journalKey(classroomId, segmentId);
    scheduleDirtyBackfill();
    return runSerializedForKey(key, classroomId, async () => {
      await withDbWrite(
        async (db) => {
          await runReadWriteTransaction(db, PENDING_STORE, (tx, guard) => {
            const store = tx.objectStore(PENDING_STORE);
            const getReq = store.get(key);
            getReq.onsuccess = guard(() => {
              const stored = getReq.result as PendingJournalEntry | undefined;
              if (stored && stored.version === version) {
                store.delete(key);
              }
            });
          });
          const existingMem = memoryPending.get(key);
          if (existingMem && existingMem.version === version) {
            memoryPending.delete(key);
          }
          dirtyPending.delete(key);
        },
        () => {
          const existingMem = memoryPending.get(key);
          if (existingMem && existingMem.version > version) {
            return;
          }
          if (existingMem && existingMem.version === version) {
            memoryPending.delete(key);
          }
          markDirtyPendingDelete(key, classroomId, version);
        },
      );
    });
  };

  const journal: SegmentJournal = {
    putPending(entry) {
      scheduleDirtyBackfill();
      return runSerializedForKey(entry.key, entry.classroomId, async () => {
        await withDbWrite(
          async (db) => {
            let written: PendingJournalEntry | null = null;
            await runReadWriteTransaction(db, PENDING_STORE, (tx, guard) => {
              const store = tx.objectStore(PENDING_STORE);
              const getReq = store.get(entry.key);
              getReq.onsuccess = guard(() => {
                const existing = getReq.result as
                  | PendingJournalEntry
                  | undefined;
                if (existing && entry.version < existing.version) {
                  return;
                }
                const nextEntry: PendingJournalEntry = existing
                  ? { ...entry, seq: existing.seq }
                  : entry;
                store.put(nextEntry);
                written = nextEntry;
              });
            });
            if (written !== null) {
              const committed: PendingJournalEntry = written;
              const existingMem = memoryPending.get(entry.key);
              if (!existingMem || committed.version >= existingMem.version) {
                memoryPending.set(entry.key, committed);
              }
              dirtyPending.delete(entry.key);
            }
          },
          () => {
            const existingMem = memoryPending.get(entry.key);
            if (existingMem && entry.version < existingMem.version) {
              return;
            }
            const nextEntry: PendingJournalEntry = existingMem
              ? { ...entry, seq: existingMem.seq }
              : entry;
            memoryPending.set(entry.key, nextEntry);
            markDirtyPendingPut(entry.key, entry.classroomId);
          },
        );
      });
    },

    ackPending: ackPendingImpl,

    ackPendingBatch(this: SegmentJournal | undefined, classroomId, items) {
      if (!items.length) {
        return Promise.resolve();
      }
      const target = this ?? journal;
      if (target.ackPending !== ackPendingImpl) {
        return (async () => {
          for (const item of items) {
            await target.ackPending(classroomId, item.segmentId, item.version);
          }
        })();
      }
      scheduleDirtyBackfill();
      return runSerializedForClassroom(classroomId, async () => {
        await withDbWrite(
          async (db) => {
            await runReadWriteTransaction(db, PENDING_STORE, (tx, guard) => {
              const store = tx.objectStore(PENDING_STORE);
              for (const item of items) {
                const key = journalKey(classroomId, item.segmentId);
                const getReq = store.get(key);
                getReq.onsuccess = guard(() => {
                  const stored = getReq.result as
                    | PendingJournalEntry
                    | undefined;
                  if (stored && stored.version === item.version) {
                    store.delete(key);
                  }
                });
              }
            });
            for (const item of items) {
              const key = journalKey(classroomId, item.segmentId);
              const existingMem = memoryPending.get(key);
              if (existingMem && existingMem.version === item.version) {
                memoryPending.delete(key);
              }
              dirtyPending.delete(key);
            }
          },
          () => {
            for (const item of items) {
              const key = journalKey(classroomId, item.segmentId);
              const existingMem = memoryPending.get(key);
              if (existingMem && existingMem.version > item.version) {
                continue;
              }
              if (existingMem && existingMem.version === item.version) {
                memoryPending.delete(key);
              }
              markDirtyPendingDelete(key, classroomId, item.version);
            }
          },
        );
      });
    },

    quarantinePending(entry, expectedVersion) {
      scheduleDirtyBackfill();
      return runSerializedForKey(entry.key, entry.classroomId, async () => {
        const nextEntry: QuarantinedSegment = {
          ...entry,
          sourceVersion: expectedVersion,
        };
        return withDbWrite(
          async (db) => {
            let moved = false;
            let reconciledEntry: QuarantinedSegment | null = null;

            await runReadWriteTransaction(
              db,
              [PENDING_STORE, QUARANTINE_STORE],
              (tx, guard) => {
                const pendingStore = tx.objectStore(PENDING_STORE);
                const quarantineStore = tx.objectStore(QUARANTINE_STORE);
                const getReq = pendingStore.get(entry.key);
                getReq.onsuccess = guard(() => {
                  const stored = getReq.result as
                    | PendingJournalEntry
                    | undefined;
                  if (stored) {
                    if (stored.version !== expectedVersion) {
                      return;
                    }
                    pendingStore.delete(entry.key);
                    quarantineStore.put(nextEntry);
                    moved = true;
                    return;
                  }
                  const getQReq = quarantineStore.get(entry.key);
                  getQReq.onsuccess = guard(() => {
                    const existingQuarantine = getQReq.result as
                      | QuarantinedSegment
                      | undefined;
                    if (
                      existingQuarantine &&
                      isExactQuarantinedMatch(
                        existingQuarantine,
                        entry,
                        expectedVersion,
                      )
                    ) {
                      reconciledEntry = existingQuarantine;
                      moved = true;
                    }
                  });
                });
              },
            );

            if (moved) {
              const existingMem = memoryPending.get(entry.key);
              if (existingMem && existingMem.version === expectedVersion) {
                memoryPending.delete(entry.key);
              }
              memoryQuarantine.set(entry.key, reconciledEntry ?? nextEntry);
              dirtyPending.delete(entry.key);
              dirtyQuarantine.delete(entry.key);
            }
            return moved;
          },
          () => {
            const existing = memoryPending.get(entry.key);
            if (existing) {
              if (existing.version !== expectedVersion) {
                return false;
              }
              memoryPending.delete(entry.key);
              memoryQuarantine.set(entry.key, nextEntry);
              markDirtyPendingDelete(
                entry.key,
                entry.classroomId,
                expectedVersion,
              );
              markDirtyQuarantinePut(entry.key, entry.classroomId);
              return true;
            }
            const existingQuarantine = memoryQuarantine.get(entry.key);
            if (
              existingQuarantine &&
              isExactQuarantinedMatch(
                existingQuarantine,
                entry,
                expectedVersion,
              )
            ) {
              return true;
            }
            return false;
          },
        );
      });
    },

    quarantinePendingForClassroom(classroomId, status, reason) {
      scheduleDirtyBackfill();
      return runSerializedForClassroom(classroomId, async () => {
        const now = getNow();
        return withDbWrite(
          async (db) => {
            let moved: QuarantinedSegment[] = [];

            await runReadWriteTransaction(
              db,
              [
                PENDING_STORE,
                QUARANTINE_STORE,
                PENDING_SPEAKER_STORE,
                PENDING_BOOKMARK_STORE,
              ],
              (tx, guard) => {
                const pendingStore = tx.objectStore(PENDING_STORE);
                const quarantineStore = tx.objectStore(QUARANTINE_STORE);
                const speakerStore = tx.objectStore(PENDING_SPEAKER_STORE);
                const bookmarkStore = tx.objectStore(PENDING_BOOKMARK_STORE);
                const getAllReq = pendingStore
                  .index(CLASSROOM_INDEX)
                  .getAll(classroomId);
                getAllReq.onsuccess = guard(() => {
                  const rows = (
                    (getAllReq.result as PendingJournalEntry[] | undefined) ??
                    []
                  ).sort((a, b) => a.seq - b.seq);
                  const nextMoved: QuarantinedSegment[] = [];
                  for (const row of rows) {
                    const entry: QuarantinedSegment = {
                      key: row.key,
                      classroomId: row.classroomId,
                      segment: row.segment,
                      status,
                      reason,
                      quarantinedAt: now,
                      sourceVersion: row.version,
                    };
                    pendingStore.delete(row.key);
                    quarantineStore.put(entry);
                    nextMoved.push(entry);
                  }
                  moved = nextMoved;
                });
                const getSpeakersReq = speakerStore
                  .index(CLASSROOM_INDEX)
                  .getAll(classroomId);
                getSpeakersReq.onsuccess = guard(() => {
                  const speakerRows =
                    (getSpeakersReq.result as
                      | PendingSpeakerEntry[]
                      | undefined) ?? [];
                  for (const row of speakerRows) {
                    speakerStore.delete(row.key);
                  }
                });
                const getBookmarksReq = bookmarkStore
                  .index(CLASSROOM_INDEX)
                  .getAll(classroomId);
                getBookmarksReq.onsuccess = guard(() => {
                  const bookmarkRows =
                    (getBookmarksReq.result as
                      | PendingBookmarkEntry[]
                      | undefined) ?? [];
                  for (const row of bookmarkRows) {
                    bookmarkStore.delete(row.key);
                  }
                });
              },
            );

            for (const entry of moved) {
              memoryPending.delete(entry.key);
              memoryQuarantine.set(entry.key, entry);
              dirtyPending.delete(entry.key);
              dirtyQuarantine.delete(entry.key);
            }
            for (const [key, item] of memoryPendingSpeaker.entries()) {
              if (item.classroomId === classroomId) {
                memoryPendingSpeaker.delete(key);
                dirtyPendingSpeaker.delete(key);
              }
            }
            for (const [key, item] of memoryPendingBookmark.entries()) {
              if (item.classroomId === classroomId) {
                memoryPendingBookmark.delete(key);
                dirtyPendingBookmark.delete(key);
              }
            }
            dirtyClassroomQuarantines.delete(classroomId);
            dirtyClassroomBookmarkClears.delete(classroomId);
            return moved;
          },
          () => {
            const entries = [...memoryPending.values()]
              .filter((item) => item.classroomId === classroomId)
              .sort((a, b) => a.seq - b.seq);
            const moved: QuarantinedSegment[] = [];
            for (const item of entries) {
              const entry: QuarantinedSegment = {
                key: item.key,
                classroomId: item.classroomId,
                segment: item.segment,
                status,
                reason,
                quarantinedAt: now,
                sourceVersion: item.version,
              };
              memoryPending.delete(item.key);
              memoryQuarantine.set(item.key, entry);
              markDirtyPendingDelete(item.key, classroomId, item.version);
              markDirtyQuarantinePut(item.key, classroomId);
              moved.push(entry);
            }
            for (const [key, item] of memoryPendingSpeaker.entries()) {
              if (item.classroomId === classroomId) {
                memoryPendingSpeaker.delete(key);
                markDirtyPendingSpeakerDelete(key, classroomId, item.token);
              }
            }
            for (const [key, item] of memoryPendingBookmark.entries()) {
              if (item.classroomId === classroomId) {
                memoryPendingBookmark.delete(key);
                markDirtyPendingBookmarkDelete(key, classroomId, item.token);
              }
            }
            if (canTrackDirty()) {
              dirtyClassroomQuarantines.set(classroomId, {
                status,
                reason,
                quarantinedAt: now,
              });
            }
            return moved;
          },
        );
      });
    },

    restoreQuarantined(entry) {
      scheduleDirtyBackfill();
      return runSerializedForKey(entry.key, entry.classroomId, async () => {
        return withDbWrite(
          async (db) => {
            let quarantineExisted = false;
            let outcome: RestoreQuarantinedResult = { restored: false };

            await runReadWriteTransaction(
              db,
              [QUARANTINE_STORE, PENDING_STORE],
              (tx, guard) => {
                const quarantineStore = tx.objectStore(QUARANTINE_STORE);
                const pendingStore = tx.objectStore(PENDING_STORE);
                const getQReq = quarantineStore.get(entry.key);
                getQReq.onsuccess = guard(() => {
                  const existingQuarantine = getQReq.result as
                    | QuarantinedSegment
                    | undefined;
                  const getPReq = pendingStore.get(entry.key);
                  getPReq.onsuccess = guard(() => {
                    const existingPending = getPReq.result as
                      | PendingJournalEntry
                      | undefined;
                    if (!existingQuarantine) {
                      outcome = { restored: false, pending: existingPending };
                      return;
                    }
                    quarantineExisted = true;
                    if (existingPending) {
                      quarantineStore.delete(entry.key);
                      outcome = { restored: false, pending: existingPending };
                      return;
                    }
                    pendingStore.put(entry);
                    quarantineStore.delete(entry.key);
                    outcome = { restored: true, pending: entry };
                  });
                });
              },
            );

            if (quarantineExisted) {
              memoryQuarantine.delete(entry.key);
              dirtyQuarantine.delete(entry.key);
            }
            if (outcome.restored) {
              memoryPending.set(entry.key, entry);
              dirtyPending.delete(entry.key);
            }
            return outcome;
          },
          () => {
            const existingQuarantine = memoryQuarantine.get(entry.key);
            if (!existingQuarantine) {
              return { restored: false, pending: memoryPending.get(entry.key) };
            }
            const existingPending = memoryPending.get(entry.key);
            memoryQuarantine.delete(entry.key);
            markDirtyQuarantineDelete(entry.key, entry.classroomId);
            if (existingPending) {
              return { restored: false, pending: existingPending };
            }
            memoryPending.set(entry.key, entry);
            markDirtyPendingPut(entry.key, entry.classroomId);
            return { restored: true, pending: entry };
          },
        );
      });
    },

    async listAllPending() {
      scheduleDirtyBackfill();
      await waitForInFlight();
      return withDb(
        async (db) => {
          const tx = db.transaction(PENDING_STORE, "readonly");
          const rows = (await requestToPromise(
            tx.objectStore(PENDING_STORE).getAll(),
          )) as PendingJournalEntry[];
          await transactionDone(tx);
          return rows.sort((a, b) => a.seq - b.seq);
        },
        () => [...memoryPending.values()].sort((a, b) => a.seq - b.seq),
      );
    },

    async listPendingForClassroom(classroomId) {
      scheduleDirtyBackfill();
      await waitForInFlight(classroomId);
      return withDb(
        async (db) => {
          const tx = db.transaction(PENDING_STORE, "readonly");
          const rows = (await requestToPromise(
            tx.objectStore(PENDING_STORE).index(CLASSROOM_INDEX).getAll(classroomId),
          )) as PendingJournalEntry[];
          await transactionDone(tx);
          return rows.sort((a, b) => a.seq - b.seq);
        },
        () =>
          [...memoryPending.values()]
            .filter((item) => item.classroomId === classroomId)
            .sort((a, b) => a.seq - b.seq),
        classroomId,
      );
    },

    putPendingSpeaker(entry) {
      const chainKey = `speaker:${entry.key}`;
      scheduleDirtyBackfill();
      return runSerializedForKey(chainKey, entry.classroomId, async () => {
        await withDbWrite(
          async (db) => {
            let written = false;
            await runReadWriteTransaction(
              db,
              PENDING_SPEAKER_STORE,
              (tx, guard) => {
                const store = tx.objectStore(PENDING_SPEAKER_STORE);
                const getReq = store.get(entry.key);
                getReq.onsuccess = guard(() => {
                  const existing = getReq.result as
                    | PendingSpeakerEntry
                    | undefined;
                  if (existing && entry.token < existing.token) {
                    return;
                  }
                  store.put(entry);
                  written = true;
                });
              },
            );
            if (written) {
              const existingMem = memoryPendingSpeaker.get(entry.key);
              if (!existingMem || entry.token >= existingMem.token) {
                memoryPendingSpeaker.set(entry.key, entry);
              }
              dirtyPendingSpeaker.delete(entry.key);
            }
          },
          () => {
            const existingMem = memoryPendingSpeaker.get(entry.key);
            if (existingMem && entry.token < existingMem.token) {
              return;
            }
            memoryPendingSpeaker.set(entry.key, entry);
            markDirtyPendingSpeakerPut(entry.key, entry.classroomId);
          },
        );
      });
    },

    ackPendingSpeaker(classroomId, anchorId, token) {
      const key = journalKey(classroomId, anchorId);
      const chainKey = `speaker:${key}`;
      scheduleDirtyBackfill();
      return runSerializedForKey(chainKey, classroomId, async () => {
        await withDbWrite(
          async (db) => {
            await runReadWriteTransaction(
              db,
              PENDING_SPEAKER_STORE,
              (tx, guard) => {
                const store = tx.objectStore(PENDING_SPEAKER_STORE);
                const getReq = store.get(key);
                getReq.onsuccess = guard(() => {
                  const stored = getReq.result as
                    | PendingSpeakerEntry
                    | undefined;
                  if (
                    stored &&
                    (token === undefined || stored.token === token)
                  ) {
                    store.delete(key);
                  }
                });
              },
            );
            const existingMem = memoryPendingSpeaker.get(key);
            if (
              existingMem &&
              (token === undefined || existingMem.token === token)
            ) {
              memoryPendingSpeaker.delete(key);
            }
            dirtyPendingSpeaker.delete(key);
          },
          () => {
            const existingMem = memoryPendingSpeaker.get(key);
            if (
              existingMem &&
              token !== undefined &&
              existingMem.token > token
            ) {
              return;
            }
            if (
              existingMem &&
              (token === undefined || existingMem.token === token)
            ) {
              memoryPendingSpeaker.delete(key);
            }
            markDirtyPendingSpeakerDelete(key, classroomId, token);
          },
        );
      });
    },

    async listAllPendingSpeakers() {
      scheduleDirtyBackfill();
      await waitForInFlight();
      return withDb(
        async (db) => {
          const tx = db.transaction(PENDING_SPEAKER_STORE, "readonly");
          const rows = (await requestToPromise(
            tx.objectStore(PENDING_SPEAKER_STORE).getAll(),
          )) as PendingSpeakerEntry[];
          await transactionDone(tx);
          return rows.sort(
            (a, b) => a.token - b.token || a.updatedAt - b.updatedAt,
          );
        },
        () =>
          [...memoryPendingSpeaker.values()].sort(
            (a, b) => a.token - b.token || a.updatedAt - b.updatedAt,
          ),
      );
    },

    async listPendingSpeakersForClassroom(classroomId) {
      scheduleDirtyBackfill();
      await waitForInFlight(classroomId);
      return withDb(
        async (db) => {
          const tx = db.transaction(PENDING_SPEAKER_STORE, "readonly");
          const rows = (await requestToPromise(
            tx
              .objectStore(PENDING_SPEAKER_STORE)
              .index(CLASSROOM_INDEX)
              .getAll(classroomId),
          )) as PendingSpeakerEntry[];
          await transactionDone(tx);
          return rows.sort(
            (a, b) => a.token - b.token || a.updatedAt - b.updatedAt,
          );
        },
        () =>
          [...memoryPendingSpeaker.values()]
            .filter((item) => item.classroomId === classroomId)
            .sort((a, b) => a.token - b.token || a.updatedAt - b.updatedAt),
        classroomId,
      );
    },

    putPendingBookmark(entry) {
      const chainKey = `bookmark:${entry.key}`;
      scheduleDirtyBackfill();
      return runSerializedForKey(chainKey, entry.classroomId, async () => {
        await withDbWrite(
          async (db) => {
            let written = false;
            await runReadWriteTransaction(
              db,
              PENDING_BOOKMARK_STORE,
              (tx, guard) => {
                const store = tx.objectStore(PENDING_BOOKMARK_STORE);
                const getReq = store.get(entry.key);
                getReq.onsuccess = guard(() => {
                  const existing = getReq.result as
                    | PendingBookmarkEntry
                    | undefined;
                  if (existing && entry.token < existing.token) {
                    return;
                  }
                  store.put(entry);
                  written = true;
                });
              },
            );
            if (written) {
              const existingMem = memoryPendingBookmark.get(entry.key);
              if (!existingMem || entry.token >= existingMem.token) {
                memoryPendingBookmark.set(entry.key, entry);
              }
              dirtyPendingBookmark.delete(entry.key);
            }
          },
          () => {
            const existingMem = memoryPendingBookmark.get(entry.key);
            if (existingMem && entry.token < existingMem.token) {
              return;
            }
            memoryPendingBookmark.set(entry.key, entry);
            markDirtyPendingBookmarkPut(entry.key, entry.classroomId);
          },
        );
      });
    },

    ackPendingBookmark(classroomId, anchorId, token) {
      const key = journalKey(classroomId, anchorId);
      const chainKey = `bookmark:${key}`;
      scheduleDirtyBackfill();
      return runSerializedForKey(chainKey, classroomId, async () => {
        await withDbWrite(
          async (db) => {
            await runReadWriteTransaction(
              db,
              PENDING_BOOKMARK_STORE,
              (tx, guard) => {
                const store = tx.objectStore(PENDING_BOOKMARK_STORE);
                const getReq = store.get(key);
                getReq.onsuccess = guard(() => {
                  const stored = getReq.result as
                    | PendingBookmarkEntry
                    | undefined;
                  if (
                    stored &&
                    (token === undefined || stored.token === token)
                  ) {
                    store.delete(key);
                  }
                });
              },
            );
            const existingMem = memoryPendingBookmark.get(key);
            if (
              existingMem &&
              (token === undefined || existingMem.token === token)
            ) {
              memoryPendingBookmark.delete(key);
            }
            dirtyPendingBookmark.delete(key);
          },
          () => {
            const existingMem = memoryPendingBookmark.get(key);
            if (
              existingMem &&
              token !== undefined &&
              existingMem.token > token
            ) {
              return;
            }
            if (
              existingMem &&
              (token === undefined || existingMem.token === token)
            ) {
              memoryPendingBookmark.delete(key);
            }
            markDirtyPendingBookmarkDelete(key, classroomId, token);
          },
        );
      });
    },

    clearPendingBookmarksForClassroom(classroomId) {
      scheduleDirtyBackfill();
      return runSerializedForClassroom(classroomId, async () => {
        const now = getNow();
        await withDbWrite(
          async (db) => {
            await runReadWriteTransaction(
              db,
              PENDING_BOOKMARK_STORE,
              (tx, guard) => {
                const store = tx.objectStore(PENDING_BOOKMARK_STORE);
                const getAllReq = store
                  .index(CLASSROOM_INDEX)
                  .getAll(classroomId);
                getAllReq.onsuccess = guard(() => {
                  const rows =
                    (getAllReq.result as PendingBookmarkEntry[] | undefined) ??
                    [];
                  for (const row of rows) {
                    store.delete(row.key);
                  }
                });
              },
            );
            for (const [key, item] of [...memoryPendingBookmark.entries()]) {
              if (item.classroomId === classroomId) {
                memoryPendingBookmark.delete(key);
                dirtyPendingBookmark.delete(key);
              }
            }
            dirtyClassroomBookmarkClears.delete(classroomId);
          },
          () => {
            for (const [key, item] of [...memoryPendingBookmark.entries()]) {
              if (item.classroomId === classroomId) {
                memoryPendingBookmark.delete(key);
                markDirtyPendingBookmarkDelete(key, classroomId, item.token);
              }
            }
            if (canTrackDirty()) {
              dirtyClassroomBookmarkClears.set(classroomId, now);
            }
          },
        );
      });
    },

    async listAllPendingBookmarks() {
      scheduleDirtyBackfill();
      await waitForInFlight();
      return withDb(
        async (db) => {
          const tx = db.transaction(PENDING_BOOKMARK_STORE, "readonly");
          const rows = (await requestToPromise(
            tx.objectStore(PENDING_BOOKMARK_STORE).getAll(),
          )) as PendingBookmarkEntry[];
          await transactionDone(tx);
          return rows.sort(
            (a, b) => a.token - b.token || a.updatedAt - b.updatedAt,
          );
        },
        () =>
          [...memoryPendingBookmark.values()].sort(
            (a, b) => a.token - b.token || a.updatedAt - b.updatedAt,
          ),
      );
    },

    async listPendingBookmarksForClassroom(classroomId) {
      scheduleDirtyBackfill();
      await waitForInFlight(classroomId);
      return withDb(
        async (db) => {
          const tx = db.transaction(PENDING_BOOKMARK_STORE, "readonly");
          const rows = (await requestToPromise(
            tx
              .objectStore(PENDING_BOOKMARK_STORE)
              .index(CLASSROOM_INDEX)
              .getAll(classroomId),
          )) as PendingBookmarkEntry[];
          await transactionDone(tx);
          return rows.sort(
            (a, b) => a.token - b.token || a.updatedAt - b.updatedAt,
          );
        },
        () =>
          [...memoryPendingBookmark.values()]
            .filter((item) => item.classroomId === classroomId)
            .sort((a, b) => a.token - b.token || a.updatedAt - b.updatedAt),
        classroomId,
      );
    },

    putQuarantined(entry) {
      scheduleDirtyBackfill();
      return runSerializedForKey(entry.key, entry.classroomId, async () => {
        await withDbWrite(
          async (db) => {
            const tx = db.transaction(QUARANTINE_STORE, "readwrite");
            const done = transactionDone(tx);
            tx.objectStore(QUARANTINE_STORE).put(entry);
            await done;
            memoryQuarantine.set(entry.key, entry);
            dirtyQuarantine.delete(entry.key);
          },
          () => {
            memoryQuarantine.set(entry.key, entry);
            markDirtyQuarantinePut(entry.key, entry.classroomId);
          },
        );
      });
    },

    deleteQuarantined(classroomId, segmentId, expectedSourceVersion) {
      const key = journalKey(classroomId, segmentId);
      scheduleDirtyBackfill();
      return runSerializedForKey(key, classroomId, async () => {
        await withDbWrite(
          async (db) => {
            if (expectedSourceVersion === undefined) {
              const tx = db.transaction(QUARANTINE_STORE, "readwrite");
              const done = transactionDone(tx);
              tx.objectStore(QUARANTINE_STORE).delete(key);
              await done;
              memoryQuarantine.delete(key);
              dirtyQuarantine.delete(key);
              return;
            }
            let deletedInDb = false;
            await runReadWriteTransaction(db, QUARANTINE_STORE, (tx, guard) => {
              const store = tx.objectStore(QUARANTINE_STORE);
              const getReq = store.get(key);
              getReq.onsuccess = guard(() => {
                const stored = getReq.result as QuarantinedSegment | undefined;
                if (stored && stored.sourceVersion === expectedSourceVersion) {
                  store.delete(key);
                  deletedInDb = true;
                }
              });
            });
            const existingMem = memoryQuarantine.get(key);
            if (
              existingMem &&
              existingMem.sourceVersion === expectedSourceVersion
            ) {
              memoryQuarantine.delete(key);
              dirtyQuarantine.delete(key);
            } else if (deletedInDb && dirtyQuarantine.get(key)?.kind !== "put") {
              dirtyQuarantine.delete(key);
            }
          },
          () => {
            if (expectedSourceVersion === undefined) {
              memoryQuarantine.delete(key);
              markDirtyQuarantineDelete(key, classroomId);
              return;
            }
            const existingMem = memoryQuarantine.get(key);
            if (
              existingMem &&
              existingMem.sourceVersion !== expectedSourceVersion
            ) {
              return;
            }
            if (
              existingMem &&
              existingMem.sourceVersion === expectedSourceVersion
            ) {
              memoryQuarantine.delete(key);
            }
            markDirtyQuarantineDelete(key, classroomId, expectedSourceVersion);
          },
        );
      });
    },

    async listAllQuarantined() {
      scheduleDirtyBackfill();
      await waitForInFlight();
      return withDb(
        async (db) => {
          const tx = db.transaction(QUARANTINE_STORE, "readonly");
          const rows = (await requestToPromise(
            tx.objectStore(QUARANTINE_STORE).getAll(),
          )) as QuarantinedSegment[];
          await transactionDone(tx);
          return rows.sort((a, b) => a.quarantinedAt - b.quarantinedAt);
        },
        () =>
          [...memoryQuarantine.values()].sort(
            (a, b) => a.quarantinedAt - b.quarantinedAt,
          ),
      );
    },

    async listQuarantinedForClassroom(classroomId) {
      scheduleDirtyBackfill();
      await waitForInFlight(classroomId);
      return withDb(
        async (db) => {
          const tx = db.transaction(QUARANTINE_STORE, "readonly");
          const rows = (await requestToPromise(
            tx
              .objectStore(QUARANTINE_STORE)
              .index(CLASSROOM_INDEX)
              .getAll(classroomId),
          )) as QuarantinedSegment[];
          await transactionDone(tx);
          return rows.sort((a, b) => a.quarantinedAt - b.quarantinedAt);
        },
        () =>
          [...memoryQuarantine.values()]
            .filter((item) => item.classroomId === classroomId)
            .sort((a, b) => a.quarantinedAt - b.quarantinedAt),
        classroomId,
      );
    },

    async isDurable() {
      scheduleDirtyBackfill();
      if (backfillInFlight.size > 0) {
        await Promise.all([...backfillInFlight.values()]);
      }
      if (hasDirtyEntries()) {
        return false;
      }
      return Boolean(await getDbEntry());
    },

    close() {
      closed = true;
      if (!dbPromise) return;
      const pending = dbPromise;
      dbPromise = null;
      void pending
        .then((db) => {
          try {
            db?.close();
          } catch {
            // Ignore close failures on an already-closed handle.
          }
        })
        .catch(() => undefined);
    },
  };

  return journal;
}
