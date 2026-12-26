import { requestToPromise, transactionDone } from "./idb-helpers";
import {
  retainedAudioTimelineEndMs,
  type AudioTimelineSegment,
} from "./audio-timeline";

export const AUDIO_STORE_DB_NAME = "lectureflow-audio-store";
export const AUDIO_STORE_DB_VERSION = 1;
const META_STORE = "metadata";
const CHUNKS_STORE = "chunks";
const CLASSROOM_INDEX = "by_classroom";

/** Matches MAX_IMPORT_FILE_BYTES (200 MB) in lib/media-import.ts. */
export const MAX_AUDIO_STORE_BYTES = 200 * 1024 * 1024;

export type AudioSourceKind = "live" | "import" | "attached";

export type ClassroomAudioMeta = {
  classroomId: string;
  source: AudioSourceKind;
  mimeType: string;
  fileName?: string;
  totalBytes: number;
  durationMs: number;
  chunkCount: number;
  timelineSegments: AudioTimelineSegment[];
  createdAt: number;
  updatedAt: number;
};

export type AudioChunkRecord = {
  classroomId: string;
  chunkIndex: number;
  sessionIndex: number;
  blob: Blob;
  byteLength: number;
  createdAt: number;
};

export type LoadedAudioSession = {
  sessionIndex: number;
  mimeType: string;
  fileName?: string;
  blob: Blob;
  byteLength: number;
};

export type LoadedClassroomAudio = {
  meta: ClassroomAudioMeta;
  sessions: LoadedAudioSession[];
};

export type AudioWriteResult =
  | { ok: true; totalBytes: number; chunkIndex: number; sessionIndex?: number }
  | {
      ok: false;
      reason: "quota" | "limit" | "unsupported" | "error";
      message: string;
    };

export type AppendLiveChunkSegmentRange = {
  timelineStartMs: number;
  timelineEndMs: number;
  audioStartMs: number;
  durationMs: number;
};

export type AppendLiveChunkInput = {
  classroomId: string;
  sessionIndex: number;
  blob: Blob;
  mimeType: string;
  timelineStartMs: number;
  timelineEndMs: number;
  audioStartMs: number;
  durationMs: number;
  priorSegments?: readonly AppendLiveChunkSegmentRange[];
};

export type SaveMediaBlobInput = {
  classroomId: string;
  blob: Blob;
  source: "import" | "attached";
  fileName?: string;
  mimeType?: string;
  durationMs?: number;
  timelineStartMs?: number;
  /** When true, appends as a new session after existing audio instead of replacing. */
  append?: boolean;
};

export interface ClassroomAudioStore {
  appendLiveChunk(input: AppendLiveChunkInput): Promise<AudioWriteResult>;
  saveMediaBlob(input: SaveMediaBlobInput): Promise<AudioWriteResult>;
  updateSessionDuration?(
    classroomId: string,
    sessionIndex: number,
    durationMs: number,
  ): Promise<void>;
  getAudioMetadata(classroomId: string): Promise<ClassroomAudioMeta | null>;
  getClassroomAudio(classroomId: string): Promise<LoadedClassroomAudio | null>;
  deleteClassroomAudio(classroomId: string): Promise<void>;
  close(): void;
}

export function isQuotaExceededError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const err = error as { name?: unknown; code?: unknown; message?: unknown };
  const name = typeof err.name === "string" ? err.name : "";
  const message = typeof err.message === "string" ? err.message : "";
  if (
    name === "QuotaExceededError" ||
    name === "NS_ERROR_DOM_QUOTA_REACHED" ||
    err.code === 22 ||
    err.code === 1014
  ) {
    return true;
  }
  return /quota|storage.*full|exceeded.*storage/i.test(message);
}

function isClosedConnectionError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const err = error as { name?: unknown; code?: unknown; message?: unknown };
  const name = typeof err.name === "string" ? err.name : "";
  const message = typeof err.message === "string" ? err.message : "";
  if (name === "InvalidStateError" || err.code === 11) {
    return true;
  }
  return /database connection is closing|connection.*closed/i.test(message);
}

function toWriteFailure(error: unknown): AudioWriteResult {
  if (isQuotaExceededError(error)) {
    return {
      ok: false,
      reason: "quota",
      message:
        "浏览器本地存储空间不足，当前课堂音频未能继续保存；转写与笔记不受影响，可清理其他课堂录音后重试。",
    };
  }
  const msg =
    error instanceof Error && error.message
      ? error.message
      : "本地音频保存失败，转写与笔记不受影响。";
  return { ok: false, reason: "error", message: msg };
}

function mergeTimelineSegment(
  existing: readonly AudioTimelineSegment[],
  incoming: AudioTimelineSegment,
): AudioTimelineSegment[] {
  const next = [...existing];
  const last = next[next.length - 1];
  if (
    last &&
    last.sessionIndex === incoming.sessionIndex &&
    last.timelineStartMs === incoming.timelineStartMs &&
    last.audioStartMs === incoming.audioStartMs
  ) {
    next[next.length - 1] = {
      ...last,
      timelineEndMs: Math.max(last.timelineEndMs, incoming.timelineEndMs),
      durationMs: Math.max(last.durationMs, incoming.durationMs),
      endChunkIndex: Math.max(last.endChunkIndex, incoming.endChunkIndex),
      mimeType: incoming.mimeType || last.mimeType,
    };
    return next;
  }
  next.push(incoming);
  return next;
}

function mergeLiveChunkTimelineSegments(
  existing: readonly AudioTimelineSegment[],
  input: AppendLiveChunkInput,
  chunkIndex: number,
  mimeType: string,
): AudioTimelineSegment[] {
  let timelineSegments = [...existing];
  const prior = input.priorSegments ?? [];
  for (const seg of prior) {
    const durationMs = Math.max(0, Math.round(seg.durationMs));
    if (durationMs <= 0) continue;
    const timelineStartMs = Math.max(0, Math.round(seg.timelineStartMs));
    const timelineEndMs = Math.max(
      timelineStartMs + durationMs,
      Math.round(seg.timelineEndMs),
    );
    timelineSegments = mergeTimelineSegment(timelineSegments, {
      timelineStartMs,
      timelineEndMs,
      audioStartMs: Math.max(0, Math.round(seg.audioStartMs)),
      durationMs,
      sessionIndex: input.sessionIndex,
      mimeType,
      startChunkIndex: chunkIndex,
      endChunkIndex: chunkIndex,
    });
  }
  const incomingDurationMs = Math.max(0, Math.round(input.durationMs));
  if (incomingDurationMs > 0 || prior.length === 0) {
    timelineSegments = mergeTimelineSegment(timelineSegments, {
      timelineStartMs: Math.max(0, Math.round(input.timelineStartMs)),
      timelineEndMs: Math.max(0, Math.round(input.timelineEndMs)),
      audioStartMs: Math.max(0, Math.round(input.audioStartMs)),
      durationMs: incomingDurationMs,
      sessionIndex: input.sessionIndex,
      mimeType,
      startChunkIndex: chunkIndex,
      endChunkIndex: chunkIndex,
    });
  }
  return timelineSegments;
}

function computeMetaDurationMs(
  segments: readonly AudioTimelineSegment[],
  fallbackMs = 0,
): number {
  let maxEnd = 0;
  for (const seg of segments) {
    const end = Math.max(0, seg.audioStartMs) + Math.max(0, seg.durationMs);
    if (end > maxEnd) maxEnd = end;
  }
  return Math.max(maxEnd, Math.max(0, fallbackMs));
}

export function applySessionDurationUpdate(
  existing: ClassroomAudioMeta,
  sessionIndex: number,
  durationMs: number,
): ClassroomAudioMeta | null {
  const normalizedMs = Math.max(0, Math.round(durationMs));
  if (normalizedMs <= 0) return null;
  const matching = existing.timelineSegments.filter(
    (seg) => seg.sessionIndex === sessionIndex,
  );
  if (matching.length !== 1) return null;
  if (normalizedMs <= matching[0].durationMs) return null;

  let runningAudioMs = 0;
  const timelineSegments = existing.timelineSegments.map((seg) => {
    const nextDurationMs =
      seg.sessionIndex === sessionIndex
        ? normalizedMs
        : Math.max(0, seg.durationMs);
    const nextTimelineEndMs =
      seg.sessionIndex === sessionIndex
        ? seg.timelineStartMs + nextDurationMs
        : seg.timelineEndMs;
    const nextSeg: AudioTimelineSegment = {
      ...seg,
      audioStartMs: runningAudioMs,
      durationMs: nextDurationMs,
      timelineEndMs: nextTimelineEndMs,
    };
    runningAudioMs += nextDurationMs;
    return nextSeg;
  });

  return {
    ...existing,
    durationMs: computeMetaDurationMs(timelineSegments),
    timelineSegments,
    updatedAt: Date.now(),
  };
}

function assembleSessions(
  meta: ClassroomAudioMeta,
  chunks: readonly AudioChunkRecord[],
): LoadedAudioSession[] {
  const ordered = [...chunks].sort((a, b) => a.chunkIndex - b.chunkIndex);
  const bySession = new Map<number, AudioChunkRecord[]>();
  for (const chunk of ordered) {
    const list = bySession.get(chunk.sessionIndex);
    if (list) {
      list.push(chunk);
    } else {
      bySession.set(chunk.sessionIndex, [chunk]);
    }
  }
  const mimeBySession = new Map<number, string>();
  const fileNameBySession = new Map<number, string>();
  for (const seg of meta.timelineSegments) {
    if (seg.mimeType) mimeBySession.set(seg.sessionIndex, seg.mimeType);
    if (seg.fileName) fileNameBySession.set(seg.sessionIndex, seg.fileName);
  }
  const sessionIndices = [...bySession.keys()].sort((a, b) => a - b);
  return sessionIndices.map((sessionIndex) => {
    const list = bySession.get(sessionIndex) ?? [];
    const mimeType =
      mimeBySession.get(sessionIndex) ||
      list[0]?.blob.type ||
      meta.mimeType ||
      "audio/webm";
    const fileName =
      fileNameBySession.get(sessionIndex) ??
      (sessionIndices.length === 1 ? meta.fileName : undefined);
    const blob =
      list.length === 1
        ? list[0].blob
        : new Blob(
            list.map((c) => c.blob),
            { type: mimeType },
          );
    const byteLength = list.reduce((sum, c) => sum + c.byteLength, 0);
    return {
      sessionIndex,
      mimeType,
      ...(fileName ? { fileName } : {}),
      blob,
      byteLength,
    };
  });
}

function openAudioDb(
  factory: IDBFactory,
  dbName: string,
  onInvalidate?: () => void,
): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const request = factory.open(dbName, AUDIO_STORE_DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(META_STORE)) {
        db.createObjectStore(META_STORE, { keyPath: "classroomId" });
      }
      if (!db.objectStoreNames.contains(CHUNKS_STORE)) {
        const chunksStore = db.createObjectStore(CHUNKS_STORE, {
          keyPath: ["classroomId", "chunkIndex"],
        });
        chunksStore.createIndex(CLASSROOM_INDEX, "classroomId", {
          unique: false,
        });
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
        onInvalidate?.();
      };
      db.onversionchange = () => {
        onInvalidate?.();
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
      onInvalidate?.();
      reject(request.error ?? new Error("无法打开本地音频数据库"));
    };
    request.onblocked = () => {
      if (settled) return;
      settled = true;
      onInvalidate?.();
      reject(new Error("本地音频数据库打开被阻塞"));
    };
  });
}

async function deleteAllChunksForClassroom(
  chunksStore: IDBObjectStore,
  classroomId: string,
): Promise<void> {
  const index = chunksStore.index(CLASSROOM_INDEX);
  const keys = await requestToPromise(index.getAllKeys(classroomId));
  for (const key of keys) {
    chunksStore.delete(key);
  }
}

export function createClassroomAudioStore(options?: {
  indexedDB?: IDBFactory | null;
  dbName?: string;
  maxBytes?: number;
}): ClassroomAudioStore {
  const explicitFactory =
    options && "indexedDB" in options ? (options.indexedDB ?? null) : undefined;
  const getFactory = (throwOnError = false): IDBFactory | null => {
    if (explicitFactory !== undefined) return explicitFactory;
    try {
      return typeof indexedDB !== "undefined" && indexedDB ? indexedDB : null;
    } catch (err) {
      if (throwOnError) throw err;
      return null;
    }
  };
  const dbName = options?.dbName ?? AUDIO_STORE_DB_NAME;
  const maxBytes = options?.maxBytes ?? MAX_AUDIO_STORE_BYTES;
  let dbPromise: Promise<IDBDatabase> | null = null;
  let closed = false;

  const invalidateDbPromise = (target: Promise<IDBDatabase> | null) => {
    if (target && dbPromise === target) {
      dbPromise = null;
    }
  };

  const getDbEntry = async (opts?: {
    throwOnFactoryError?: boolean;
  }): Promise<{
    db: IDBDatabase;
    promise: Promise<IDBDatabase>;
  } | null> => {
    if (closed) return null;
    const factory = getFactory(opts?.throwOnFactoryError);
    if (!factory) return null;
    if (!dbPromise) {
      let currentPromise: Promise<IDBDatabase> | null = null;
      currentPromise = openAudioDb(factory, dbName, () => {
        invalidateDbPromise(currentPromise);
      }).catch((err) => {
        invalidateDbPromise(currentPromise);
        throw err;
      });
      dbPromise = currentPromise;
    }
    const promise = dbPromise;
    const db = await promise;
    if (closed) return null;
    return { db, promise };
  };

  async function withDb<T>(
    operation: (db: IDBDatabase) => Promise<T>,
    onUnavailable: () => T,
    opts?: { throwOnFactoryError?: boolean },
  ): Promise<T> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const entry = await getDbEntry({
        throwOnFactoryError: opts?.throwOnFactoryError,
      });
      if (!entry) return onUnavailable();
      try {
        return await operation(entry.db);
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
        throw err;
      }
    }
    return onUnavailable();
  }

  return {
    async appendLiveChunk(input) {
      if (!input.blob || input.blob.size === 0) {
        return { ok: true, totalBytes: 0, chunkIndex: 0 };
      }
      try {
        return await withDb<AudioWriteResult>(
          async (db) => {
            const tx = db.transaction([META_STORE, CHUNKS_STORE], "readwrite");
            const metaStore = tx.objectStore(META_STORE);
            const chunksStore = tx.objectStore(CHUNKS_STORE);
            const existing = (await requestToPromise(
              metaStore.get(input.classroomId),
            )) as ClassroomAudioMeta | undefined;

            const prevBytes = existing?.totalBytes ?? 0;
            const nextBytes = prevBytes + input.blob.size;
            if (nextBytes > maxBytes) {
              tx.abort();
              return {
                ok: false,
                reason: "limit",
                message: `本地录音已达到单课堂 ${Math.round(maxBytes / (1024 * 1024))} MB 存储上限，后续录音将不再写入本地存储（转写与笔记不受影响）。`,
              };
            }

            const chunkIndex = existing?.chunkCount ?? 0;
            const now = Date.now();
            const chunkRecord: AudioChunkRecord = {
              classroomId: input.classroomId,
              chunkIndex,
              sessionIndex: input.sessionIndex,
              blob: input.blob,
              byteLength: input.blob.size,
              createdAt: now,
            };
            chunksStore.put(chunkRecord);

            const resolvedMime = input.mimeType || input.blob.type || "audio/webm";
            const timelineSegments = mergeLiveChunkTimelineSegments(
              existing?.timelineSegments ?? [],
              input,
              chunkIndex,
              resolvedMime,
            );
            const nextMeta: ClassroomAudioMeta = {
              classroomId: input.classroomId,
              source: existing?.source ?? "live",
              mimeType: existing?.mimeType || resolvedMime,
              fileName: existing?.fileName,
              totalBytes: nextBytes,
              durationMs: computeMetaDurationMs(timelineSegments),
              chunkCount: chunkIndex + 1,
              timelineSegments,
              createdAt: existing?.createdAt ?? now,
              updatedAt: now,
            };
            metaStore.put(nextMeta);
            await transactionDone(tx);
            return { ok: true, totalBytes: nextBytes, chunkIndex };
          },
          () => ({
            ok: false,
            reason: "unsupported",
            message: "当前浏览器环境不支持本地 IndexedDB 音频存储。",
          }),
        );
      } catch (err) {
        return toWriteFailure(err);
      }
    },

    async saveMediaBlob(input) {
      if (!input.blob || input.blob.size === 0) {
        return {
          ok: false,
          reason: "error",
          message: "音频文件为空，无法保存到本地。",
        };
      }
      if (input.blob.size > maxBytes) {
        return {
          ok: false,
          reason: "limit",
          message: `文件超过本地音频存储上限（${Math.round(maxBytes / (1024 * 1024))} MB），未保存到本地播放器。`,
        };
      }
      try {
        return await withDb<AudioWriteResult>(
          async (db) => {
            const tx = db.transaction([META_STORE, CHUNKS_STORE], "readwrite");
            const metaStore = tx.objectStore(META_STORE);
            const chunksStore = tx.objectStore(CHUNKS_STORE);
            const existing = (await requestToPromise(
              metaStore.get(input.classroomId),
            )) as ClassroomAudioMeta | undefined;

            const now = Date.now();
            const mimeType = input.mimeType || input.blob.type || "audio/mpeg";
            const durationMs = Math.max(0, Math.round(input.durationMs ?? 0));

            if (input.append && existing) {
              const nextBytes = existing.totalBytes + input.blob.size;
              if (nextBytes > maxBytes) {
                tx.abort();
                return {
                  ok: false,
                  reason: "limit",
                  message: `追加音频后超出单课堂 ${Math.round(maxBytes / (1024 * 1024))} MB 本地存储上限，本次未保存本地音频。`,
                };
              }
              const chunkIndex = existing.chunkCount;
              const nextSessionIndex =
                existing.timelineSegments.reduce(
                  (max, s) => Math.max(max, s.sessionIndex),
                  -1,
                ) + 1;
              const audioStartMs = computeMetaDurationMs(
                existing.timelineSegments,
                existing.durationMs,
              );
              const existingTimelineEndMs = retainedAudioTimelineEndMs(
                existing.timelineSegments,
              );
              const timelineStartMs = Math.max(
                existingTimelineEndMs,
                Math.round(input.timelineStartMs ?? audioStartMs),
              );
              const seg: AudioTimelineSegment = {
                timelineStartMs,
                timelineEndMs: timelineStartMs + durationMs,
                audioStartMs,
                durationMs,
                sessionIndex: nextSessionIndex,
                mimeType,
                ...(input.fileName ? { fileName: input.fileName } : {}),
                startChunkIndex: chunkIndex,
                endChunkIndex: chunkIndex,
              };
              chunksStore.put({
                classroomId: input.classroomId,
                chunkIndex,
                sessionIndex: nextSessionIndex,
                blob: input.blob,
                byteLength: input.blob.size,
                createdAt: now,
              } satisfies AudioChunkRecord);
              const timelineSegments = [...existing.timelineSegments, seg];
              metaStore.put({
                ...existing,
                totalBytes: nextBytes,
                durationMs: computeMetaDurationMs(timelineSegments),
                chunkCount: chunkIndex + 1,
                timelineSegments,
                updatedAt: now,
              } satisfies ClassroomAudioMeta);
              await transactionDone(tx);
              return {
                ok: true,
                totalBytes: nextBytes,
                chunkIndex,
                sessionIndex: nextSessionIndex,
              };
            }

            if (existing) {
              await deleteAllChunksForClassroom(chunksStore, input.classroomId);
            }

            const timelineStartMs = Math.max(
              0,
              Math.round(input.timelineStartMs ?? 0),
            );
            const seg: AudioTimelineSegment = {
              timelineStartMs,
              timelineEndMs: timelineStartMs + durationMs,
              audioStartMs: 0,
              durationMs,
              sessionIndex: 0,
              mimeType,
              ...(input.fileName ? { fileName: input.fileName } : {}),
              startChunkIndex: 0,
              endChunkIndex: 0,
            };
            chunksStore.put({
              classroomId: input.classroomId,
              chunkIndex: 0,
              sessionIndex: 0,
              blob: input.blob,
              byteLength: input.blob.size,
              createdAt: now,
            } satisfies AudioChunkRecord);
            metaStore.put({
              classroomId: input.classroomId,
              source: input.source,
              mimeType,
              fileName: input.fileName,
              totalBytes: input.blob.size,
              durationMs,
              chunkCount: 1,
              timelineSegments: [seg],
              createdAt: now,
              updatedAt: now,
            } satisfies ClassroomAudioMeta);
            await transactionDone(tx);
            return {
              ok: true,
              totalBytes: input.blob.size,
              chunkIndex: 0,
              sessionIndex: 0,
            };
          },
          () => ({
            ok: false,
            reason: "unsupported",
            message: "当前浏览器环境不支持本地 IndexedDB 音频存储。",
          }),
        );
      } catch (err) {
        return toWriteFailure(err);
      }
    },

    async updateSessionDuration(classroomId, sessionIndex, durationMs) {
      const normalizedMs = Math.max(0, Math.round(durationMs));
      if (normalizedMs <= 0) return;
      try {
        await withDb<void>(
          async (db) => {
            const tx = db.transaction(META_STORE, "readwrite");
            const metaStore = tx.objectStore(META_STORE);
            const existing = (await requestToPromise(
              metaStore.get(classroomId),
            )) as ClassroomAudioMeta | undefined;
            if (!existing) {
              await transactionDone(tx);
              return;
            }
            const updated = applySessionDurationUpdate(
              existing,
              sessionIndex,
              normalizedMs,
            );
            if (updated) {
              metaStore.put(updated satisfies ClassroomAudioMeta);
            }
            await transactionDone(tx);
          },
          () => undefined,
        );
      } catch {
        // Non-blocking metadata update.
      }
    },

    async getAudioMetadata(classroomId) {
      try {
        return await withDb<ClassroomAudioMeta | null>(
          async (db) => {
            const tx = db.transaction(META_STORE, "readonly");
            const meta = (await requestToPromise(
              tx.objectStore(META_STORE).get(classroomId),
            )) as ClassroomAudioMeta | undefined;
            await transactionDone(tx);
            return meta ?? null;
          },
          () => null,
        );
      } catch {
        return null;
      }
    },

    async getClassroomAudio(classroomId) {
      try {
        return await withDb<LoadedClassroomAudio | null>(
          async (db) => {
            const tx = db.transaction([META_STORE, CHUNKS_STORE], "readonly");
            const meta = (await requestToPromise(
              tx.objectStore(META_STORE).get(classroomId),
            )) as ClassroomAudioMeta | undefined;
            if (!meta) {
              await transactionDone(tx);
              return null;
            }
            const index = tx.objectStore(CHUNKS_STORE).index(CLASSROOM_INDEX);
            const chunks = (await requestToPromise(
              index.getAll(classroomId),
            )) as AudioChunkRecord[];
            await transactionDone(tx);
            if (!chunks.length) return null;
            return {
              meta,
              sessions: assembleSessions(meta, chunks),
            };
          },
          () => null,
        );
      } catch {
        return null;
      }
    },

    async deleteClassroomAudio(classroomId) {
      await withDb<void>(
        async (db) => {
          const tx = db.transaction([META_STORE, CHUNKS_STORE], "readwrite");
          const metaStore = tx.objectStore(META_STORE);
          const chunksStore = tx.objectStore(CHUNKS_STORE);
          metaStore.delete(classroomId);
          await deleteAllChunksForClassroom(chunksStore, classroomId);
          await transactionDone(tx);
        },
        () => undefined,
        { throwOnFactoryError: true },
      );
    },

    close() {
      closed = true;
      if (dbPromise) {
        const pending = dbPromise;
        dbPromise = null;
        void pending
          .then((db) => db.close())
          .catch(() => undefined);
      }
    },
  };
}

/**
 * In-memory implementation of `ClassroomAudioStore` for deterministic unit tests
 * (including quota / size limit failure simulation).
 */
export function createMemoryAudioStore(options?: {
  maxBytes?: number;
  quotaLimitBytes?: number;
}): ClassroomAudioStore {
  const maxBytes = options?.maxBytes ?? MAX_AUDIO_STORE_BYTES;
  const quotaLimitBytes = options?.quotaLimitBytes ?? Number.POSITIVE_INFINITY;
  const metas = new Map<string, ClassroomAudioMeta>();
  const chunksByClassroom = new Map<string, AudioChunkRecord[]>();

  const totalStoredBytes = () => {
    let sum = 0;
    for (const meta of metas.values()) sum += meta.totalBytes;
    return sum;
  };

  return {
    async appendLiveChunk(input) {
      if (!input.blob || input.blob.size === 0) {
        return { ok: true, totalBytes: 0, chunkIndex: 0 };
      }
      const existing = metas.get(input.classroomId);
      const prevBytes = existing?.totalBytes ?? 0;
      const nextBytes = prevBytes + input.blob.size;
      if (nextBytes > maxBytes) {
        return {
          ok: false,
          reason: "limit",
          message: `本地录音已达到单课堂 ${Math.round(maxBytes / (1024 * 1024))} MB 存储上限。`,
        };
      }
      if (totalStoredBytes() + input.blob.size > quotaLimitBytes) {
        const quotaErr = new Error("Quota exceeded");
        quotaErr.name = "QuotaExceededError";
        return toWriteFailure(quotaErr);
      }
      const chunkIndex = existing?.chunkCount ?? 0;
      const now = Date.now();
      const list = chunksByClassroom.get(input.classroomId) ?? [];
      list.push({
        classroomId: input.classroomId,
        chunkIndex,
        sessionIndex: input.sessionIndex,
        blob: input.blob,
        byteLength: input.blob.size,
        createdAt: now,
      });
      chunksByClassroom.set(input.classroomId, list);

      const resolvedMime = input.mimeType || input.blob.type || "audio/webm";
      const timelineSegments = mergeLiveChunkTimelineSegments(
        existing?.timelineSegments ?? [],
        input,
        chunkIndex,
        resolvedMime,
      );
      metas.set(input.classroomId, {
        classroomId: input.classroomId,
        source: existing?.source ?? "live",
        mimeType: existing?.mimeType || resolvedMime,
        fileName: existing?.fileName,
        totalBytes: nextBytes,
        durationMs: computeMetaDurationMs(timelineSegments),
        chunkCount: chunkIndex + 1,
        timelineSegments,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      });
      return { ok: true, totalBytes: nextBytes, chunkIndex };
    },

    async saveMediaBlob(input) {
      if (!input.blob || input.blob.size === 0) {
        return { ok: false, reason: "error", message: "音频文件为空。" };
      }
      if (input.blob.size > maxBytes) {
        return {
          ok: false,
          reason: "limit",
          message: `文件超过本地音频存储上限（${Math.round(maxBytes / (1024 * 1024))} MB）。`,
        };
      }
      const existing = metas.get(input.classroomId);
      const freedBytes = !input.append && existing ? existing.totalBytes : 0;
      if (totalStoredBytes() - freedBytes + input.blob.size > quotaLimitBytes) {
        const quotaErr = new Error("Quota exceeded");
        quotaErr.name = "QuotaExceededError";
        return toWriteFailure(quotaErr);
      }
      const now = Date.now();
      const mimeType = input.mimeType || input.blob.type || "audio/mpeg";
      const durationMs = Math.max(0, Math.round(input.durationMs ?? 0));

      if (input.append && existing) {
        const nextBytes = existing.totalBytes + input.blob.size;
        if (nextBytes > maxBytes) {
          return {
            ok: false,
            reason: "limit",
            message: `追加音频后超出单课堂 ${Math.round(maxBytes / (1024 * 1024))} MB 存储上限。`,
          };
        }
        const chunkIndex = existing.chunkCount;
        const nextSessionIndex =
          existing.timelineSegments.reduce(
            (max, s) => Math.max(max, s.sessionIndex),
            -1,
          ) + 1;
        const audioStartMs = computeMetaDurationMs(
          existing.timelineSegments,
          existing.durationMs,
        );
        const existingTimelineEndMs = retainedAudioTimelineEndMs(
          existing.timelineSegments,
        );
        const timelineStartMs = Math.max(
          existingTimelineEndMs,
          Math.round(input.timelineStartMs ?? audioStartMs),
        );
        const seg: AudioTimelineSegment = {
          timelineStartMs,
          timelineEndMs: timelineStartMs + durationMs,
          audioStartMs,
          durationMs,
          sessionIndex: nextSessionIndex,
          mimeType,
          ...(input.fileName ? { fileName: input.fileName } : {}),
          startChunkIndex: chunkIndex,
          endChunkIndex: chunkIndex,
        };
        const list = chunksByClassroom.get(input.classroomId) ?? [];
        list.push({
          classroomId: input.classroomId,
          chunkIndex,
          sessionIndex: nextSessionIndex,
          blob: input.blob,
          byteLength: input.blob.size,
          createdAt: now,
        });
        chunksByClassroom.set(input.classroomId, list);
        const timelineSegments = [...existing.timelineSegments, seg];
        metas.set(input.classroomId, {
          ...existing,
          totalBytes: nextBytes,
          durationMs: computeMetaDurationMs(timelineSegments),
          chunkCount: chunkIndex + 1,
          timelineSegments,
          updatedAt: now,
        });
        return {
          ok: true,
          totalBytes: nextBytes,
          chunkIndex,
          sessionIndex: nextSessionIndex,
        };
      }

      const timelineStartMs = Math.max(0, Math.round(input.timelineStartMs ?? 0));
      const seg: AudioTimelineSegment = {
        timelineStartMs,
        timelineEndMs: timelineStartMs + durationMs,
        audioStartMs: 0,
        durationMs,
        sessionIndex: 0,
        mimeType,
        ...(input.fileName ? { fileName: input.fileName } : {}),
        startChunkIndex: 0,
        endChunkIndex: 0,
      };
      chunksByClassroom.set(input.classroomId, [
        {
          classroomId: input.classroomId,
          chunkIndex: 0,
          sessionIndex: 0,
          blob: input.blob,
          byteLength: input.blob.size,
          createdAt: now,
        },
      ]);
      metas.set(input.classroomId, {
        classroomId: input.classroomId,
        source: input.source,
        mimeType,
        fileName: input.fileName,
        totalBytes: input.blob.size,
        durationMs,
        chunkCount: 1,
        timelineSegments: [seg],
        createdAt: now,
        updatedAt: now,
      });
      return {
        ok: true,
        totalBytes: input.blob.size,
        chunkIndex: 0,
        sessionIndex: 0,
      };
    },

    async updateSessionDuration(classroomId, sessionIndex, durationMs) {
      const normalizedMs = Math.max(0, Math.round(durationMs));
      if (normalizedMs <= 0) return;
      const existing = metas.get(classroomId);
      if (!existing) return;
      const updated = applySessionDurationUpdate(
        existing,
        sessionIndex,
        normalizedMs,
      );
      if (updated) {
        metas.set(classroomId, updated);
      }
    },

    async getAudioMetadata(classroomId) {
      return metas.get(classroomId) ?? null;
    },

    async getClassroomAudio(classroomId) {
      const meta = metas.get(classroomId);
      const chunks = chunksByClassroom.get(classroomId);
      if (!meta || !chunks?.length) return null;
      return {
        meta,
        sessions: assembleSessions(meta, chunks),
      };
    },

    async deleteClassroomAudio(classroomId) {
      metas.delete(classroomId);
      chunksByClassroom.delete(classroomId);
    },

    close() {},
  };
}

let sharedStore: ClassroomAudioStore | null = null;

export function getClassroomAudioStore(): ClassroomAudioStore {
  if (!sharedStore) {
    sharedStore = createClassroomAudioStore();
  }
  return sharedStore;
}

export type LocalAudioCleanupFailure = {
  classroomId: string;
  classroomTitle: string;
  detail?: string;
};

export type LocalAudioCleanupResult = {
  audioCleanupFailure: LocalAudioCleanupFailure | null;
};

function extractAudioCleanupErrorDetail(err: unknown): string | undefined {
  if (err instanceof Error) {
    const name = err.name && err.name !== "Error" ? err.name : "";
    const msg = err.message?.trim() ?? "";
    if (name && msg && !msg.includes(name)) return `${name}: ${msg}`;
    return msg || name || undefined;
  }
  if (err && typeof err === "object") {
    const obj = err as { name?: unknown; message?: unknown };
    const name = typeof obj.name === "string" ? obj.name.trim() : "";
    const msg = typeof obj.message === "string" ? obj.message.trim() : "";
    if (name && msg && !msg.includes(name)) return `${name}: ${msg}`;
    return msg || name || undefined;
  }
  return undefined;
}

export function formatLocalAudioCleanupError(
  failure: LocalAudioCleanupFailure,
): string {
  const reason = failure.detail ? `（${failure.detail}）` : "";
  return `「${failure.classroomTitle}」已移入回收站，但本地音频未能清除${reason}，录音可能仍占用浏览器存储空间。请恢复存储访问权限后点击重试。`;
}

export async function retryLocalAudioCleanup(params: {
  classroomId: string;
  classroomTitle: string;
  audioStore: Pick<ClassroomAudioStore, "deleteClassroomAudio">;
}): Promise<LocalAudioCleanupResult> {
  try {
    await params.audioStore.deleteClassroomAudio(params.classroomId);
    return { audioCleanupFailure: null };
  } catch (err) {
    return {
      audioCleanupFailure: {
        classroomId: params.classroomId,
        classroomTitle: params.classroomTitle,
        detail: extractAudioCleanupErrorDetail(err),
      },
    };
  }
}

export async function trashClassroomAndClearLocalAudio(params: {
  classroomId: string;
  classroomTitle: string;
  deleteRemote: () => Promise<unknown>;
  quarantineJournal?: () => Promise<void>;
  audioStore: Pick<ClassroomAudioStore, "deleteClassroomAudio">;
}): Promise<LocalAudioCleanupResult> {
  await params.deleteRemote();
  if (params.quarantineJournal) {
    try {
      await params.quarantineJournal();
    } catch {
      // Best-effort local journal cleanup after server soft-delete succeeds.
    }
  }
  return retryLocalAudioCleanup({
    classroomId: params.classroomId,
    classroomTitle: params.classroomTitle,
    audioStore: params.audioStore,
  });
}
