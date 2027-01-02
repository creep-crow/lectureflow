import {
  isClosedConnectionError,
  requestToPromise,
  transactionDone,
} from "./idb-helpers";

export const JOURNAL_DB_NAME = "lectureflow-journal";
export const JOURNAL_DB_VERSION = 1;
export const NOTES_STORE_NAME = "notes";

export type JournalStorageState = "unknown" | "available" | "unavailable";

export type JournalNoteEntry = {
  classroomId: string;
  draft: string;
  baseRevision: number;
  updatedAt: number;
  writeId?: string;
};

export type JournalBackend = {
  getNote(classroomId: string): Promise<JournalNoteEntry | null>;
  putNote(entry: JournalNoteEntry): Promise<void>;
  deleteNote(
    classroomId: string,
    expectedWriteId?: string | null,
  ): Promise<void>;
};

function openJournalDb(
  factory: IDBFactory,
  dbName: string,
  onInvalidate: () => void,
): Promise<IDBDatabase> {
  return new Promise<IDBDatabase>((resolve, reject) => {
    let settled = false;
    let request: IDBOpenDBRequest;
    try {
      request = factory.open(dbName, JOURNAL_DB_VERSION);
    } catch (error) {
      settled = true;
      onInvalidate();
      reject(error);
      return;
    }
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(NOTES_STORE_NAME)) {
        db.createObjectStore(NOTES_STORE_NAME, { keyPath: "classroomId" });
      }
    };
    request.onsuccess = () => {
      const db = request.result;
      if (settled) {
        try {
          db.close();
        } catch {
          // Ignore close failures on late success after onblocked/onerror.
        }
        return;
      }
      settled = true;
      db.onclose = () => {
        onInvalidate();
      };
      db.onversionchange = () => {
        onInvalidate();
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
      onInvalidate();
      reject(request.error ?? new Error("Failed to open IndexedDB"));
    };
    request.onblocked = () => {
      if (settled) return;
      settled = true;
      onInvalidate();
      reject(new Error("IndexedDB open blocked"));
    };
  });
}

export function createIndexedDbBackend(
  factory?: IDBFactory,
  dbName = JOURNAL_DB_NAME,
): JournalBackend {
  let dbPromise: Promise<IDBDatabase> | null = null;

  const invalidateDbPromise = (target: Promise<IDBDatabase> | null) => {
    if (target && dbPromise === target) {
      dbPromise = null;
    }
  };

  const getDbEntry = async (): Promise<{
    db: IDBDatabase;
    promise: Promise<IDBDatabase>;
  }> => {
    const idb =
      factory ??
      (typeof globalThis !== "undefined" ? globalThis.indexedDB : undefined);
    if (!idb) {
      throw new Error("IndexedDB is unavailable");
    }
    if (!dbPromise) {
      let currentPromise: Promise<IDBDatabase> | null = null;
      currentPromise = openJournalDb(idb, dbName, () => {
        invalidateDbPromise(currentPromise);
      }).catch((err) => {
        invalidateDbPromise(currentPromise);
        throw err;
      });
      dbPromise = currentPromise;
    }
    const promise = dbPromise;
    const db = await promise;
    return { db, promise };
  };

  async function withDb<T>(
    operation: (db: IDBDatabase) => Promise<T>,
  ): Promise<T> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const entry = await getDbEntry();
      try {
        return await operation(entry.db);
      } catch (err) {
        if (attempt === 0 && isClosedConnectionError(err)) {
          invalidateDbPromise(entry.promise);
          try {
            entry.db.close();
          } catch {
            // Ignore close failures on an already-closed handle.
          }
          continue;
        }
        throw err;
      }
    }
    throw new Error("IndexedDB operation failed");
  }

  return {
    async getNote(classroomId) {
      return withDb(async (db) => {
        const tx = db.transaction(NOTES_STORE_NAME, "readonly");
        const result = await requestToPromise<JournalNoteEntry | undefined>(
          tx.objectStore(NOTES_STORE_NAME).get(classroomId),
        );
        await transactionDone(tx);
        return result ?? null;
      });
    },
    async putNote(entry) {
      return withDb(async (db) => {
        const tx = db.transaction(NOTES_STORE_NAME, "readwrite");
        tx.objectStore(NOTES_STORE_NAME).put(entry);
        await transactionDone(tx);
      });
    },
    async deleteNote(classroomId, expectedWriteId) {
      return withDb(async (db) => {
        const tx = db.transaction(NOTES_STORE_NAME, "readwrite");
        const store = tx.objectStore(NOTES_STORE_NAME);
        if (expectedWriteId === undefined) {
          store.delete(classroomId);
        } else {
          const getRequest = store.get(classroomId) as IDBRequest<
            JournalNoteEntry | undefined
          >;
          getRequest.onsuccess = () => {
            const existing = getRequest.result;
            if (!existing) return;
            if (
              expectedWriteId === null
                ? existing.writeId === undefined
                : existing.writeId === expectedWriteId
            ) {
              store.delete(classroomId);
            }
          };
        }
        await transactionDone(tx);
      });
    },
  };
}

export class LocalJournal {
  private storageState: JournalStorageState = "unknown";
  private listeners = new Set<() => void>();
  private writeChain: Promise<void> = Promise.resolve();

  constructor(
    private readonly backend: JournalBackend = createIndexedDbBackend(),
  ) {}

  getStorageState = (): JournalStorageState => this.storageState;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private setStorageState(next: JournalStorageState) {
    if (this.storageState === next) return;
    this.storageState = next;
    for (const listener of this.listeners) {
      listener();
    }
  }

  private enqueueWrite(task: () => Promise<void>): Promise<boolean> {
    let ok = false;
    const next = this.writeChain
      .catch(() => {})
      .then(async () => {
        try {
          await task();
          this.setStorageState("available");
          ok = true;
        } catch {
          this.setStorageState("unavailable");
          ok = false;
        }
      });
    this.writeChain = next;
    return next.then(() => ok);
  }

  async awaitPendingWrites(): Promise<void> {
    await this.writeChain.catch(() => {});
  }

  async loadNoteDraft(classroomId: string): Promise<JournalNoteEntry | null> {
    try {
      const entry = await this.backend.getNote(classroomId);
      this.setStorageState("available");
      return entry;
    } catch {
      this.setStorageState("unavailable");
      return null;
    }
  }

  saveNoteDraft(
    classroomId: string,
    draft: string,
    baseRevision: number,
    writeId?: string,
  ): Promise<boolean> {
    return this.enqueueWrite(() =>
      this.backend.putNote({
        classroomId,
        draft,
        baseRevision,
        updatedAt: Date.now(),
        ...(writeId !== undefined ? { writeId } : {}),
      }),
    );
  }

  clearNoteDraft(
    classroomId: string,
    expectedWriteId?: string | null,
  ): Promise<boolean> {
    return this.enqueueWrite(() =>
      this.backend.deleteNote(classroomId, expectedWriteId),
    );
  }
}

export const localJournal = new LocalJournal();
