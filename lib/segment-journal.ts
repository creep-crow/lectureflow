import type { Segment } from "./classroom-types";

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
  if (!pendingEntries.length) return serverSegments;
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
      translationError: !pending.segment.chinese,
    };
  });
  for (const entry of orderedPending) {
    if (seen.has(entry.segment.id)) continue;
    seen.add(entry.segment.id);
    merged.push({
      ...entry.segment,
      translationError: !entry.segment.chinese,
    });
  }
  return merged;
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

export interface SegmentJournal {
  putPending(entry: PendingJournalEntry): Promise<void>;
  ackPending(
    classroomId: string,
    segmentId: string,
    version: number,
  ): Promise<void>;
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
      memoryPending.set(entry.key, entry);
      await withDb(
        async (db) => {
          const tx = db.transaction(PENDING_STORE, "readwrite");
          tx.objectStore(PENDING_STORE).put(entry);
          await transactionDone(tx);
        },
        () => undefined,
      );
    },

    async ackPending(classroomId, segmentId, version) {
      const key = journalKey(classroomId, segmentId);
      const existingMem = memoryPending.get(key);
      if (existingMem && existingMem.version === version) {
        memoryPending.delete(key);
      }
      await withDb(
        async (db) => {
          const tx = db.transaction(PENDING_STORE, "readwrite");
          const store = tx.objectStore(PENDING_STORE);
          const stored = (await requestToPromise(store.get(key))) as
            | PendingJournalEntry
            | undefined;
          if (stored && stored.version === version) {
            store.delete(key);
          }
          await transactionDone(tx);
        },
        () => undefined,
      );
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
      memoryQuarantine.set(entry.key, entry);
      await withDb(
        async (db) => {
          const tx = db.transaction(QUARANTINE_STORE, "readwrite");
          tx.objectStore(QUARANTINE_STORE).put(entry);
          await transactionDone(tx);
        },
        () => undefined,
      );
    },

    async deleteQuarantined(classroomId, segmentId) {
      const key = journalKey(classroomId, segmentId);
      memoryQuarantine.delete(key);
      await withDb(
        async (db) => {
          const tx = db.transaction(QUARANTINE_STORE, "readwrite");
          tx.objectStore(QUARANTINE_STORE).delete(key);
          await transactionDone(tx);
        },
        () => undefined,
      );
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
