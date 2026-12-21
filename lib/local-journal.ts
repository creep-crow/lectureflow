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

function requestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () =>
      reject(request.error ?? new Error("IndexedDB request failed"));
  });
}

function transactionDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () =>
      reject(tx.error ?? new Error("IndexedDB transaction failed"));
    tx.onabort = () =>
      reject(tx.error ?? new Error("IndexedDB transaction aborted"));
  });
}

export function createIndexedDbBackend(
  factory?: IDBFactory,
  dbName = JOURNAL_DB_NAME,
): JournalBackend {
  let dbPromise: Promise<IDBDatabase> | null = null;

  const openDb = (): Promise<IDBDatabase> => {
    const idb =
      factory ??
      (typeof globalThis !== "undefined" ? globalThis.indexedDB : undefined);
    if (!idb) {
      return Promise.reject(new Error("IndexedDB is unavailable"));
    }
    if (dbPromise) return dbPromise;
    dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
      let request: IDBOpenDBRequest;
      try {
        request = idb.open(dbName, JOURNAL_DB_VERSION);
      } catch (error) {
        dbPromise = null;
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
        db.onversionchange = () => {
          db.close();
          dbPromise = null;
        };
        resolve(db);
      };
      request.onerror = () => {
        dbPromise = null;
        reject(request.error ?? new Error("Failed to open IndexedDB"));
      };
      request.onblocked = () => {
        dbPromise = null;
        reject(new Error("IndexedDB open blocked"));
      };
    });
    return dbPromise;
  };

  return {
    async getNote(classroomId) {
      const db = await openDb();
      const tx = db.transaction(NOTES_STORE_NAME, "readonly");
      const result = await requestToPromise<JournalNoteEntry | undefined>(
        tx.objectStore(NOTES_STORE_NAME).get(classroomId),
      );
      await transactionDone(tx);
      return result ?? null;
    },
    async putNote(entry) {
      const db = await openDb();
      const tx = db.transaction(NOTES_STORE_NAME, "readwrite");
      tx.objectStore(NOTES_STORE_NAME).put(entry);
      await transactionDone(tx);
    },
    async deleteNote(classroomId, expectedWriteId) {
      const db = await openDb();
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
