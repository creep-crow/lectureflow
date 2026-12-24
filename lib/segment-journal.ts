import type { Segment } from "./classroom-types";
import { applyReloadTranslationErrors } from "./semantic-translation";

export type PersistedSegment = Pick<
  Segment,
  "id" | "english" | "chinese" | "offset_ms" | "translation_group"
>;

export type PendingJournalEntry = {
  key: string;
  classroomId: string;
  segment: PersistedSegment;
  version: number;
  seq: number;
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
    a.offset_ms !== b.offset_ms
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
const DB_VERSION = 1;
const PENDING_STORE = "pending";
const QUARANTINE_STORE = "quarantine";
const CLASSROOM_INDEX = "by_classroom";

export function journalKey(classroomId: string, segmentId: string): string {
  return `${classroomId}:${segmentId}`;
}

export function collectRefinedSegmentIds(
  segments: Pick<Segment, "id" | "chinese" | "translation_group">[],
): Set<string> {
  const refined = new Set<string>();
  for (const row of segments) {
    const ids = row.translation_group;
    if (ids?.length) {
      refined.add(row.id);
      if (row.chinese && ids[0] === row.id) {
        for (const id of ids) refined.add(id);
      }
    }
  }
  return refined;
}

export function findSupersededPendingEntries(
  serverSegments: Segment[],
  pendingEntries: PendingJournalEntry[],
): PendingJournalEntry[] {
  if (!pendingEntries.length || !serverSegments.length) return [];
  const refinedServerIds = collectRefinedSegmentIds(serverSegments);
  if (!refinedServerIds.size) return [];
  return pendingEntries.filter(
    (entry) =>
      !entry.segment.translation_group?.length &&
      refinedServerIds.has(entry.segment.id),
  );
}

export function mergePendingSegments(
  serverSegments: Segment[],
  pendingEntries: PendingJournalEntry[],
): Segment[] {
  if (!pendingEntries.length) {
    return applyReloadTranslationErrors(serverSegments);
  }
  const orderedPending = [...pendingEntries].sort((a, b) => a.seq - b.seq);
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
      !pending.segment.translation_group?.length &&
      refinedServerIds.has(row.id)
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
    };
  });
  const unmatched: PendingJournalEntry[] = [];
  for (const entry of orderedPending) {
    if (seen.has(entry.segment.id)) continue;
    seen.add(entry.segment.id);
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

function requestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () =>
      reject(request.error ?? new Error("IndexedDB request failed."));
  });
}

function transactionDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () =>
      reject(tx.error ?? new Error("IndexedDB transaction failed."));
    tx.onabort = () =>
      reject(tx.error ?? new Error("IndexedDB transaction aborted."));
  });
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
  putQuarantined(entry: QuarantinedSegment): Promise<void>;
  deleteQuarantined(classroomId: string, segmentId: string): Promise<void>;
  listAllQuarantined(): Promise<QuarantinedSegment[]>;
  listQuarantinedForClassroom(
    classroomId: string,
  ): Promise<QuarantinedSegment[]>;
  /** Returns true when backed by durable IndexedDB storage rather than an ephemeral in-memory fallback. */
  isDurable?(): Promise<boolean>;
  close(): void;
}

export function createSegmentJournal(
  idbFactory?: IDBFactory | null,
): SegmentJournal {
  const memoryPending = new Map<string, PendingJournalEntry>();
  const memoryQuarantine = new Map<string, QuarantinedSegment>();
  let dbPromise: Promise<IDBDatabase | null> | null = null;
  let disabled = false;

  const getFactory = (): IDBFactory | null => {
    if (idbFactory !== undefined) return idbFactory;
    try {
      return typeof indexedDB !== "undefined" ? indexedDB : null;
    } catch {
      return null;
    }
  };

  const openDb = (): Promise<IDBDatabase | null> => {
    if (disabled) return Promise.resolve(null);
    if (dbPromise) return dbPromise;
    const factory = getFactory();
    if (!factory) {
      disabled = true;
      return Promise.resolve(null);
    }
    dbPromise = new Promise<IDBDatabase | null>((resolve) => {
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
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => {
          disabled = true;
          resolve(null);
        };
      } catch {
        disabled = true;
        resolve(null);
      }
    });
    return dbPromise;
  };

  const withDb = async <T>(
    run: (db: IDBDatabase) => Promise<T>,
    fallback: () => T,
  ): Promise<T> => {
    const db = await openDb();
    if (!db) return fallback();
    try {
      return await run(db);
    } catch {
      disabled = true;
      dbPromise = null;
      return fallback();
    }
  };

  return {
    async putPending(entry) {
      const db = await openDb();
      if (!db) {
        const existingMem = memoryPending.get(entry.key);
        if (existingMem && entry.version < existingMem.version) {
          return;
        }
        const nextEntry: PendingJournalEntry = existingMem
          ? { ...entry, seq: existingMem.seq }
          : entry;
        memoryPending.set(entry.key, nextEntry);
        return;
      }
      const tx = db.transaction(PENDING_STORE, "readwrite");
      const done = transactionDone(tx);
      const store = tx.objectStore(PENDING_STORE);
      let txError: unknown = null;
      const written: { entry: PendingJournalEntry | null } = { entry: null };
      const getReq = store.get(entry.key);
      getReq.onsuccess = () => {
        try {
          const existing = getReq.result as PendingJournalEntry | undefined;
          if (existing && entry.version < existing.version) {
            return;
          }
          const nextEntry: PendingJournalEntry = existing
            ? { ...entry, seq: existing.seq }
            : entry;
          store.put(nextEntry);
          written.entry = nextEntry;
        } catch (err) {
          txError = err;
          written.entry = null;
          try {
            tx.abort();
          } catch {
            // ignore if already aborting
          }
        }
      };
      try {
        await done;
      } catch (err) {
        throw txError ?? err;
      }
      if (txError) throw txError;
      if (written.entry) {
        const existingMem = memoryPending.get(entry.key);
        if (!existingMem || written.entry.version >= existingMem.version) {
          memoryPending.set(entry.key, written.entry);
        }
      }
    },

    async ackPending(classroomId, segmentId, version) {
      const key = journalKey(classroomId, segmentId);
      const db = await openDb();
      if (!db) {
        const existingMem = memoryPending.get(key);
        if (existingMem && existingMem.version === version) {
          memoryPending.delete(key);
        }
        return;
      }
      const tx = db.transaction(PENDING_STORE, "readwrite");
      const done = transactionDone(tx);
      const store = tx.objectStore(PENDING_STORE);
      let txError: unknown = null;
      const getReq = store.get(key);
      getReq.onsuccess = () => {
        try {
          const stored = getReq.result as PendingJournalEntry | undefined;
          if (stored && stored.version === version) {
            store.delete(key);
          }
        } catch (err) {
          txError = err;
          try {
            tx.abort();
          } catch {
            // ignore if already aborting
          }
        }
      };
      try {
        await done;
      } catch (err) {
        throw txError ?? err;
      }
      if (txError) throw txError;
      const existingMem = memoryPending.get(key);
      if (existingMem && existingMem.version === version) {
        memoryPending.delete(key);
      }
    },

    async quarantinePending(entry, expectedVersion) {
      const nextEntry: QuarantinedSegment = {
        ...entry,
        sourceVersion: expectedVersion,
      };
      const db = await openDb();
      if (!db) {
        const existing = memoryPending.get(entry.key);
        if (existing) {
          if (existing.version !== expectedVersion) {
            return false;
          }
          memoryPending.delete(entry.key);
          memoryQuarantine.set(entry.key, nextEntry);
          return true;
        }
        const existingQuarantine = memoryQuarantine.get(entry.key);
        if (
          existingQuarantine &&
          isExactQuarantinedMatch(existingQuarantine, entry, expectedVersion)
        ) {
          return true;
        }
        return false;
      }
      const tx = db.transaction([PENDING_STORE, QUARANTINE_STORE], "readwrite");
      const done = transactionDone(tx);
      const pendingStore = tx.objectStore(PENDING_STORE);
      const quarantineStore = tx.objectStore(QUARANTINE_STORE);
      let txError: unknown = null;
      let moved = false;
      let reconciledEntry: QuarantinedSegment | null = null;

      const getReq = pendingStore.get(entry.key);
      getReq.onsuccess = () => {
        try {
          const stored = getReq.result as PendingJournalEntry | undefined;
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
          getQReq.onsuccess = () => {
            try {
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
            } catch (err) {
              txError = err;
              moved = false;
              reconciledEntry = null;
              try {
                tx.abort();
              } catch {
                // ignore if already aborting
              }
            }
          };
        } catch (err) {
          txError = err;
          moved = false;
          reconciledEntry = null;
          try {
            tx.abort();
          } catch {
            // ignore if already aborting
          }
        }
      };

      try {
        await done;
      } catch (err) {
        throw txError ?? err;
      }
      if (txError) throw txError;

      if (moved) {
        const existingMem = memoryPending.get(entry.key);
        if (existingMem && existingMem.version === expectedVersion) {
          memoryPending.delete(entry.key);
        }
        memoryQuarantine.set(entry.key, reconciledEntry ?? nextEntry);
      }
      return moved;
    },

    async quarantinePendingForClassroom(classroomId, status, reason) {
      const now = Date.now();
      const db = await openDb();
      if (!db) {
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
          moved.push(entry);
        }
        return moved;
      }

      const tx = db.transaction([PENDING_STORE, QUARANTINE_STORE], "readwrite");
      const done = transactionDone(tx);
      const pendingStore = tx.objectStore(PENDING_STORE);
      const quarantineStore = tx.objectStore(QUARANTINE_STORE);
      let txError: unknown = null;
      let moved: QuarantinedSegment[] = [];

      const getAllReq = pendingStore.index(CLASSROOM_INDEX).getAll(classroomId);
      getAllReq.onsuccess = () => {
        try {
          const rows = (
            (getAllReq.result as PendingJournalEntry[] | undefined) ?? []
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
        } catch (err) {
          txError = err;
          moved = [];
          try {
            tx.abort();
          } catch {
            // ignore if already aborting
          }
        }
      };

      try {
        await done;
      } catch (err) {
        throw txError ?? err;
      }
      if (txError) throw txError;

      for (const entry of moved) {
        memoryPending.delete(entry.key);
        memoryQuarantine.set(entry.key, entry);
      }
      return moved;
    },

    async restoreQuarantined(entry) {
      const db = await openDb();
      if (!db) {
        const existingQuarantine = memoryQuarantine.get(entry.key);
        if (!existingQuarantine) {
          return { restored: false, pending: memoryPending.get(entry.key) };
        }
        const existingPending = memoryPending.get(entry.key);
        memoryQuarantine.delete(entry.key);
        if (existingPending) {
          return { restored: false, pending: existingPending };
        }
        memoryPending.set(entry.key, entry);
        return { restored: true, pending: entry };
      }
      const tx = db.transaction([QUARANTINE_STORE, PENDING_STORE], "readwrite");
      const done = transactionDone(tx);
      const quarantineStore = tx.objectStore(QUARANTINE_STORE);
      const pendingStore = tx.objectStore(PENDING_STORE);
      let txError: unknown = null;
      let quarantineExisted = false;
      let outcome: RestoreQuarantinedResult = { restored: false };

      const getQReq = quarantineStore.get(entry.key);
      getQReq.onsuccess = () => {
        try {
          const existingQuarantine = getQReq.result as
            | QuarantinedSegment
            | undefined;
          const getPReq = pendingStore.get(entry.key);
          getPReq.onsuccess = () => {
            try {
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
            } catch (err) {
              txError = err;
              quarantineExisted = false;
              outcome = { restored: false };
              try {
                tx.abort();
              } catch {
                // ignore if already aborting
              }
            }
          };
        } catch (err) {
          txError = err;
          quarantineExisted = false;
          outcome = { restored: false };
          try {
            tx.abort();
          } catch {
            // ignore if already aborting
          }
        }
      };

      try {
        await done;
      } catch (err) {
        throw txError ?? err;
      }
      if (txError) throw txError;

      if (quarantineExisted) {
        memoryQuarantine.delete(entry.key);
      }
      if (outcome.restored) {
        memoryPending.set(entry.key, entry);
      }
      return outcome;
    },

    async listAllPending() {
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
      );
    },

    async putQuarantined(entry) {
      const db = await openDb();
      if (!db) {
        memoryQuarantine.set(entry.key, entry);
        return;
      }
      const tx = db.transaction(QUARANTINE_STORE, "readwrite");
      const done = transactionDone(tx);
      tx.objectStore(QUARANTINE_STORE).put(entry);
      await done;
      memoryQuarantine.set(entry.key, entry);
    },

    async deleteQuarantined(classroomId, segmentId) {
      const key = journalKey(classroomId, segmentId);
      const db = await openDb();
      if (!db) {
        memoryQuarantine.delete(key);
        return;
      }
      const tx = db.transaction(QUARANTINE_STORE, "readwrite");
      const done = transactionDone(tx);
      tx.objectStore(QUARANTINE_STORE).delete(key);
      await done;
      memoryQuarantine.delete(key);
    },

    async listAllQuarantined() {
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
      );
    },

    async isDurable() {
      return Boolean(await openDb());
    },

    close() {
      if (!dbPromise) return;
      const pending = dbPromise;
      dbPromise = null;
      void pending.then((db) => db?.close()).catch(() => undefined);
    },
  };
}
