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
};

const DB_NAME = "lectureflow-segment-journal";
const DB_VERSION = 1;
const PENDING_STORE = "pending";
const QUARANTINE_STORE = "quarantine";
const CLASSROOM_INDEX = "by_classroom";

export function journalKey(classroomId: string, segmentId: string): string {
  return `${classroomId}:${segmentId}`;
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
  const seen = new Set<string>();
  const merged = serverSegments.map((row) => {
    const pending = byId.get(row.id);
    if (!pending) return row;
    seen.add(row.id);
    return {
      ...row,
      english: pending.segment.english,
      chinese: pending.segment.chinese,
      offset_ms: pending.segment.offset_ms,
      translation_group: pending.segment.translation_group,
    };
  });
  for (const entry of orderedPending) {
    if (seen.has(entry.segment.id)) continue;
    seen.add(entry.segment.id);
    merged.push({ ...entry.segment });
  }
  return applyReloadTranslationErrors(merged);
}

export function mergeSegmentsForExport(
  baseSegments: Segment[],
  pendingEntries: PendingJournalEntry[],
  quarantinedEntries: QuarantinedSegment[],
): Segment[] {
  if (!pendingEntries.length && !quarantinedEntries.length) {
    return baseSegments;
  }
  const orderedPending = [...pendingEntries].sort((a, b) => a.seq - b.seq);
  const pendingById = new Map<string, PendingJournalEntry>();
  for (const entry of orderedPending) {
    pendingById.set(entry.segment.id, entry);
  }
  const orderedQuarantined = [...quarantinedEntries].sort(
    (a, b) => a.quarantinedAt - b.quarantinedAt,
  );
  const quarantinedById = new Map<string, QuarantinedSegment>();
  for (const entry of orderedQuarantined) {
    if (!pendingById.has(entry.segment.id)) {
      quarantinedById.set(entry.segment.id, entry);
    }
  }
  const seen = new Set<string>();
  const merged = baseSegments.map((row) => {
    const pending = pendingById.get(row.id);
    if (pending) {
      seen.add(row.id);
      return {
        ...row,
        english: pending.segment.english,
        chinese: pending.segment.chinese,
        offset_ms: pending.segment.offset_ms,
        translation_group: pending.segment.translation_group,
      };
    }
    const quarantined = quarantinedById.get(row.id);
    if (quarantined) {
      seen.add(row.id);
      return {
        ...row,
        english: quarantined.segment.english,
        chinese: quarantined.segment.chinese,
        offset_ms: quarantined.segment.offset_ms,
        translation_group: quarantined.segment.translation_group,
      };
    }
    return row;
  });
  const extras: Segment[] = [];
  for (const entry of orderedQuarantined) {
    if (pendingById.has(entry.segment.id) || seen.has(entry.segment.id)) {
      continue;
    }
    seen.add(entry.segment.id);
    extras.push({ ...entry.segment });
  }
  for (const entry of orderedPending) {
    if (seen.has(entry.segment.id)) continue;
    seen.add(entry.segment.id);
    extras.push({ ...entry.segment });
  }
  if (!extras.length) {
    return applyReloadTranslationErrors(merged);
  }
  const combined = [...merged, ...extras].sort(
    (a, b) => a.offset_ms - b.offset_ms,
  );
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
        memoryPending.set(entry.key, entry);
        return;
      }
      const tx = db.transaction(PENDING_STORE, "readwrite");
      const done = transactionDone(tx);
      tx.objectStore(PENDING_STORE).put(entry);
      await done;
      memoryPending.set(entry.key, entry);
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
      const db = await openDb();
      if (!db) {
        const existing = memoryPending.get(entry.key);
        if (!existing || existing.version !== expectedVersion) {
          return false;
        }
        memoryPending.delete(entry.key);
        memoryQuarantine.set(entry.key, entry);
        return true;
      }
      const tx = db.transaction([PENDING_STORE, QUARANTINE_STORE], "readwrite");
      const done = transactionDone(tx);
      const pendingStore = tx.objectStore(PENDING_STORE);
      const quarantineStore = tx.objectStore(QUARANTINE_STORE);
      let txError: unknown = null;
      let moved = false;

      const getReq = pendingStore.get(entry.key);
      getReq.onsuccess = () => {
        try {
          const stored = getReq.result as PendingJournalEntry | undefined;
          if (!stored || stored.version !== expectedVersion) {
            return;
          }
          pendingStore.delete(entry.key);
          quarantineStore.put(entry);
          moved = true;
        } catch (err) {
          txError = err;
          moved = false;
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

    close() {
      if (!dbPromise) return;
      const pending = dbPromise;
      dbPromise = null;
      void pending.then((db) => db?.close()).catch(() => undefined);
    },
  };
}
