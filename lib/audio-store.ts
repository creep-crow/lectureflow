import {
  isClosedConnectionError,
  requestToPromise,
  transactionDone,
} from "./idb-helpers";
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
  | {
      ok: true;
      totalBytes: number;
      chunkIndex: number;
      sessionIndex?: number;
      audioStartMs?: number;
    }
  | {
      ok: false;
      reason: "quota" | "limit" | "unsupported" | "conflict" | "error";
      message: string;
    };

export type AudioMetadataReadResult =
  | { ok: true; meta: ClassroomAudioMeta | null }
  | { ok: false; reason: "unsupported" | "error"; message: string };

export type LiveAudioSessionHandle = {
  classroomId: string;
  sessionToken: string;
};

export type AppendLiveChunkSegmentRange = {
  timelineStartMs: number;
  timelineEndMs: number;
  audioStartMs: number;
  durationMs: number;
};

export type AppendLiveChunkInput = {
  classroomId: string;
  /** Optional when `sessionToken` is provided (allocated atomically on first chunk). */
  sessionIndex?: number;
  /** Store-issued live session token from `openLiveSession(classroomId)`. */
  sessionToken?: string;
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
  openLiveSession?(classroomId: string): LiveAudioSessionHandle;
  closeLiveSession?(handle: LiveAudioSessionHandle): void;
  appendLiveChunk(input: AppendLiveChunkInput): Promise<AudioWriteResult>;
  saveMediaBlob(input: SaveMediaBlobInput): Promise<AudioWriteResult>;
  updateSessionDuration?(
    classroomId: string,
    sessionIndex: number,
    durationMs: number,
  ): Promise<void>;
  readAudioMetadata?(classroomId: string): Promise<AudioMetadataReadResult>;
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

function toMetadataReadFailure(error: unknown): AudioMetadataReadResult {
  const msg =
    error instanceof Error && error.message
      ? error.message
      : "本地音频元数据读取失败，转写与笔记不受影响。";
  return { ok: false, reason: "error", message: msg };
}

const UNSUPPORTED_STORAGE_MESSAGE =
  "当前浏览器环境不支持本地 IndexedDB 音频存储。";
const SESSION_CONFLICT_MESSAGE =
  "本地录音会话状态已变更或存在冲突，为避免覆盖已有录音已停止本地保存（转写与笔记不受影响）。";

type AllocatedLiveSession = {
  sessionIndex: number;
  audioStartMs: number;
  audioShiftMs: number;
};

type LiveSessionRecord = {
  classroomId: string;
  sessionToken: string;
  allocated: AllocatedLiveSession | null;
  closed: boolean;
};

function createLiveSessionRegistry() {
  let seq = 0;
  const sessionsByToken = new Map<string, LiveSessionRecord>();
  const ownerTokenByClassroomSession = new Map<string, Map<number, string>>();

  const getClassroomOwners = (classroomId: string) => {
    let map = ownerTokenByClassroomSession.get(classroomId);
    if (!map) {
      map = new Map<number, string>();
      ownerTokenByClassroomSession.set(classroomId, map);
    }
    return map;
  };

  return {
    open(classroomId: string): LiveAudioSessionHandle {
      seq += 1;
      const sessionToken = `live-${Date.now()}-${seq}-${Math.random().toString(36).slice(2, 8)}`;
      sessionsByToken.set(sessionToken, {
        classroomId,
        sessionToken,
        allocated: null,
        closed: false,
      });
      return { classroomId, sessionToken };
    },
    get(sessionToken: string): LiveSessionRecord | undefined {
      return sessionsByToken.get(sessionToken);
    },
    getOwnerToken(classroomId: string, sessionIndex: number): string | undefined {
      return ownerTokenByClassroomSession.get(classroomId)?.get(sessionIndex);
    },
    commitAllocation(
      record: LiveSessionRecord,
      allocated: AllocatedLiveSession,
    ) {
      record.allocated = allocated;
      getClassroomOwners(record.classroomId).set(
        allocated.sessionIndex,
        record.sessionToken,
      );
    },
    close(handle: LiveAudioSessionHandle) {
      const record = sessionsByToken.get(handle.sessionToken);
      if (record && record.classroomId === handle.classroomId) {
        record.closed = true;
        sessionsByToken.delete(handle.sessionToken);
      }
    },
    invalidateClassroom(classroomId: string) {
      for (const [token, record] of sessionsByToken.entries()) {
        if (record.classroomId === classroomId) {
          record.closed = true;
          sessionsByToken.delete(token);
        }
      }
      ownerTokenByClassroomSession.delete(classroomId);
    },
    clearAll() {
      for (const record of sessionsByToken.values()) {
        record.closed = true;
      }
      sessionsByToken.clear();
      ownerTokenByClassroomSession.clear();
    },
  };
}

type ResolvedLiveChunkWrite =
  | {
      ok: true;
      sessionIndex: number;
      audioStartMs: number;
      priorSegments?: readonly AppendLiveChunkSegmentRange[];
      sessionBaseAudioStartMs: number;
      pendingAllocation?: {
        record: LiveSessionRecord;
        allocated: AllocatedLiveSession;
      };
    }
  | {
      ok: false;
      reason: "conflict";
      message: string;
    };

function maxSessionIndex(segments: readonly AudioTimelineSegment[]): number {
  return segments.reduce((max, s) => Math.max(max, s.sessionIndex), -1);
}

function callerBaseAudioStartMs(input: AppendLiveChunkInput): number {
  let base = Math.max(0, Math.round(input.audioStartMs));
  for (const seg of input.priorSegments ?? []) {
    if (Math.max(0, Math.round(seg.durationMs)) <= 0) continue;
    const segStart = Math.max(0, Math.round(seg.audioStartMs));
    if (segStart < base) base = segStart;
  }
  return base;
}

function shiftLiveChunkSegments(
  input: AppendLiveChunkInput,
  audioShiftMs: number,
): {
  audioStartMs: number;
  priorSegments?: readonly AppendLiveChunkSegmentRange[];
} {
  const shiftedAudioStartMs = Math.max(
    0,
    Math.round(input.audioStartMs + audioShiftMs),
  );
  if (!input.priorSegments?.length) {
    return { audioStartMs: shiftedAudioStartMs };
  }
  const shiftedPrior = input.priorSegments.map((seg) => ({
    ...seg,
    audioStartMs: Math.max(0, Math.round(seg.audioStartMs + audioShiftMs)),
  }));
  return {
    audioStartMs: shiftedAudioStartMs,
    priorSegments: shiftedPrior,
  };
}

function resolveLiveChunkWrite(
  registry: ReturnType<typeof createLiveSessionRegistry>,
  existing: ClassroomAudioMeta | undefined,
  input: AppendLiveChunkInput,
): ResolvedLiveChunkWrite {
  const existingSegments = existing?.timelineSegments ?? [];
  const existingMaxSession = maxSessionIndex(existingSegments);
  const existingDurationMs = existing
    ? computeMetaDurationMs(existingSegments, existing.durationMs)
    : 0;

  if (input.sessionToken !== undefined) {
    const record = registry.get(input.sessionToken);
    if (!record || record.closed || record.classroomId !== input.classroomId) {
      return {
        ok: false,
        reason: "conflict",
        message: SESSION_CONFLICT_MESSAGE,
      };
    }

    if (!record.allocated) {
      const allocatedSessionIndex = existing ? existingMaxSession + 1 : 0;
      const allocatedAudioStartMs = existingDurationMs;
      const audioShiftMs = allocatedAudioStartMs - callerBaseAudioStartMs(input);
      const shifted = shiftLiveChunkSegments(input, audioShiftMs);
      return {
        ok: true,
        sessionIndex: allocatedSessionIndex,
        audioStartMs: shifted.audioStartMs,
        priorSegments: shifted.priorSegments,
        sessionBaseAudioStartMs: allocatedAudioStartMs,
        pendingAllocation: {
          record,
          allocated: {
            sessionIndex: allocatedSessionIndex,
            audioStartMs: allocatedAudioStartMs,
            audioShiftMs,
          },
        },
      };
    }

    const bound = record.allocated;
    if (
      input.sessionIndex !== undefined &&
      input.sessionIndex !== bound.sessionIndex
    ) {
      return {
        ok: false,
        reason: "conflict",
        message: SESSION_CONFLICT_MESSAGE,
      };
    }
    if (!existing || existingMaxSession !== bound.sessionIndex) {
      return {
        ok: false,
        reason: "conflict",
        message: SESSION_CONFLICT_MESSAGE,
      };
    }
    const shifted = shiftLiveChunkSegments(input, bound.audioShiftMs);
    return {
      ok: true,
      sessionIndex: bound.sessionIndex,
      audioStartMs: shifted.audioStartMs,
      priorSegments: shifted.priorSegments,
      sessionBaseAudioStartMs: bound.audioStartMs,
    };
  }

  // Legacy/direct caller without a store-issued sessionToken.
  const targetSessionIndex = input.sessionIndex ?? 0;
  if (!Number.isInteger(targetSessionIndex) || targetSessionIndex < 0) {
    return {
      ok: false,
      reason: "conflict",
      message: SESSION_CONFLICT_MESSAGE,
    };
  }

  const incomingTimelineStartMs = Math.max(0, Math.round(input.timelineStartMs));
  const incomingAudioStartMs = Math.max(0, Math.round(input.audioStartMs));
  const incomingDurationMs = Math.max(0, Math.round(input.durationMs));

  if (!existing || existingSegments.length === 0) {
    if (targetSessionIndex !== 0) {
      return {
        ok: false,
        reason: "conflict",
        message: SESSION_CONFLICT_MESSAGE,
      };
    }
    return {
      ok: true,
      sessionIndex: 0,
      audioStartMs: incomingAudioStartMs,
      priorSegments: input.priorSegments,
      sessionBaseAudioStartMs: callerBaseAudioStartMs(input),
    };
  }

  if (targetSessionIndex < existingMaxSession) {
    return {
      ok: false,
      reason: "conflict",
      message: SESSION_CONFLICT_MESSAGE,
    };
  }

  if (targetSessionIndex === existingMaxSession) {
    // Reject if a store-issued live session owns this sessionIndex.
    if (registry.getOwnerToken(input.classroomId, targetSessionIndex)) {
      return {
        ok: false,
        reason: "conflict",
        message: SESSION_CONFLICT_MESSAGE,
      };
    }
    if (existing.source !== "live") {
      return {
        ok: false,
        reason: "conflict",
        message: SESSION_CONFLICT_MESSAGE,
      };
    }
    const lastSeg = existingSegments[existingSegments.length - 1];
    const lastAudioEndMs =
      Math.max(0, lastSeg.audioStartMs) + Math.max(0, lastSeg.durationMs);
    const lastTimelineEndMs = Math.max(
      lastSeg.timelineEndMs,
      lastSeg.timelineStartMs + Math.max(0, lastSeg.durationMs),
    );
    const extendsLastSegment =
      lastSeg.sessionIndex === targetSessionIndex &&
      lastSeg.timelineStartMs === incomingTimelineStartMs &&
      lastSeg.audioStartMs === incomingAudioStartMs &&
      incomingDurationMs >= lastSeg.durationMs &&
      (!input.priorSegments || input.priorSegments.length === 0);
    const appendsAfterLastSegment =
      lastSeg.sessionIndex === targetSessionIndex &&
      incomingAudioStartMs >= lastAudioEndMs &&
      incomingTimelineStartMs >= lastTimelineEndMs &&
      (input.priorSegments ?? []).every(
        (seg) => Math.max(0, Math.round(seg.audioStartMs)) >= lastSeg.audioStartMs,
      );
    if (!extendsLastSegment && !appendsAfterLastSegment) {
      return {
        ok: false,
        reason: "conflict",
        message: SESSION_CONFLICT_MESSAGE,
      };
    }
    return {
      ok: true,
      sessionIndex: targetSessionIndex,
      audioStartMs: incomingAudioStartMs,
      priorSegments: input.priorSegments,
      sessionBaseAudioStartMs: lastSeg.audioStartMs,
    };
  }

  // targetSessionIndex > existingMaxSession: starting a newer session directly.
  if (callerBaseAudioStartMs(input) < existingDurationMs) {
    return {
      ok: false,
      reason: "conflict",
      message: SESSION_CONFLICT_MESSAGE,
    };
  }
  return {
    ok: true,
    sessionIndex: targetSessionIndex,
    audioStartMs: incomingAudioStartMs,
    priorSegments: input.priorSegments,
    sessionBaseAudioStartMs: callerBaseAudioStartMs(input),
  };
}

export async function readAudioMetadataWithRetry(
  store: Pick<ClassroomAudioStore, "getAudioMetadata" | "readAudioMetadata">,
  classroomId: string,
  options?: {
    maxAttempts?: number;
    retryDelayMs?: number;
    shouldCancel?: () => boolean;
    signal?: AbortSignal;
    sleep?: (ms: number) => Promise<void>;
  },
): Promise<AudioMetadataReadResult> {
  const maxAttempts = Math.max(1, Math.round(options?.maxAttempts ?? 3));
  const retryDelayMs = Math.max(0, options?.retryDelayMs ?? 50);
  const signal = options?.signal;
  const isCancelled = () => Boolean(signal?.aborted || options?.shouldCancel?.());
  const sleep =
    options?.sleep ??
    ((ms: number) =>
      new Promise<void>((resolve) => {
        if (isCancelled()) {
          resolve();
          return;
        }
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal?.removeEventListener("abort", finish);
          resolve();
        };
        const timer = setTimeout(finish, ms);
        signal?.addEventListener("abort", finish, { once: true });
      }));

  let lastResult: AudioMetadataReadResult = {
    ok: false,
    reason: "error",
    message: "本地音频元数据读取失败，转写与笔记不受影响。",
  };

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (isCancelled()) {
      return lastResult;
    }
    let result: AudioMetadataReadResult;
    if (typeof store.readAudioMetadata === "function") {
      try {
        result = await store.readAudioMetadata(classroomId);
      } catch (err) {
        result = toMetadataReadFailure(err);
      }
    } else {
      try {
        const meta = await store.getAudioMetadata(classroomId);
        result = { ok: true, meta };
      } catch (err) {
        result = toMetadataReadFailure(err);
      }
    }
    if (result.ok || result.reason === "unsupported") {
      return result;
    }
    lastResult = result;
    if (attempt >= maxAttempts || isCancelled()) {
      return lastResult;
    }
    const delayMs = retryDelayMs * attempt;
    if (delayMs > 0) {
      await sleep(delayMs);
    }
  }
  return lastResult;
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
  resolved: Pick<
    Extract<ResolvedLiveChunkWrite, { ok: true }>,
    "sessionIndex" | "audioStartMs" | "priorSegments"
  >,
  chunkIndex: number,
  mimeType: string,
): AudioTimelineSegment[] {
  let timelineSegments = [...existing];
  const prior = resolved.priorSegments ?? [];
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
      sessionIndex: resolved.sessionIndex,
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
      audioStartMs: Math.max(0, Math.round(resolved.audioStartMs)),
      durationMs: incomingDurationMs,
      sessionIndex: resolved.sessionIndex,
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
  const liveSessions = createLiveSessionRegistry();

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

  const readMetadataStrictFromDb = async (
    classroomId: string,
  ): Promise<AudioMetadataReadResult> => {
    try {
      return await withDb<AudioMetadataReadResult>(
        async (db) => {
          const tx = db.transaction(META_STORE, "readonly");
          const meta = (await requestToPromise(
            tx.objectStore(META_STORE).get(classroomId),
          )) as ClassroomAudioMeta | undefined;
          await transactionDone(tx);
          return { ok: true, meta: meta ?? null };
        },
        () => ({
          ok: false,
          reason: "unsupported",
          message: UNSUPPORTED_STORAGE_MESSAGE,
        }),
        { throwOnFactoryError: true },
      );
    } catch (err) {
      return toMetadataReadFailure(err);
    }
  };

  const defaultGetAudioMetadata = async (
    classroomId: string,
  ): Promise<ClassroomAudioMeta | null> => {
    const result = await readMetadataStrictFromDb(classroomId);
    return result.ok ? result.meta : null;
  };

  const store: ClassroomAudioStore = {
    openLiveSession(classroomId) {
      return liveSessions.open(classroomId);
    },

    closeLiveSession(handle) {
      liveSessions.close(handle);
    },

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

            const resolved = resolveLiveChunkWrite(
              liveSessions,
              existing,
              input,
            );
            if (!resolved.ok) {
              tx.abort();
              return resolved;
            }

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
              sessionIndex: resolved.sessionIndex,
              blob: input.blob,
              byteLength: input.blob.size,
              createdAt: now,
            };
            chunksStore.put(chunkRecord);

            const resolvedMime = input.mimeType || input.blob.type || "audio/webm";
            const timelineSegments = mergeLiveChunkTimelineSegments(
              existing?.timelineSegments ?? [],
              input,
              resolved,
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
            if (resolved.pendingAllocation) {
              liveSessions.commitAllocation(
                resolved.pendingAllocation.record,
                resolved.pendingAllocation.allocated,
              );
            }
            return {
              ok: true,
              totalBytes: nextBytes,
              chunkIndex,
              sessionIndex: resolved.sessionIndex,
              audioStartMs: resolved.sessionBaseAudioStartMs,
            };
          },
          () => ({
            ok: false,
            reason: "unsupported",
            message: UNSUPPORTED_STORAGE_MESSAGE,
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
            liveSessions.invalidateClassroom(input.classroomId);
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

    async readAudioMetadata(classroomId) {
      if (this.getAudioMetadata !== defaultGetAudioMetadata) {
        try {
          const meta = await this.getAudioMetadata(classroomId);
          return { ok: true, meta };
        } catch (err) {
          return toMetadataReadFailure(err);
        }
      }
      return readMetadataStrictFromDb(classroomId);
    },

    getAudioMetadata: defaultGetAudioMetadata,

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
          liveSessions.invalidateClassroom(classroomId);
        },
        () => undefined,
        { throwOnFactoryError: true },
      );
    },

    close() {
      closed = true;
      liveSessions.clearAll();
      if (dbPromise) {
        const pending = dbPromise;
        dbPromise = null;
        void pending
          .then((db) => db.close())
          .catch(() => undefined);
      }
    },
  };
  return store;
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
  const liveSessions = createLiveSessionRegistry();

  const totalStoredBytes = () => {
    let sum = 0;
    for (const meta of metas.values()) sum += meta.totalBytes;
    return sum;
  };

  return {
    openLiveSession(classroomId) {
      return liveSessions.open(classroomId);
    },

    closeLiveSession(handle) {
      liveSessions.close(handle);
    },

    async appendLiveChunk(input) {
      if (!input.blob || input.blob.size === 0) {
        return { ok: true, totalBytes: 0, chunkIndex: 0 };
      }
      const existing = metas.get(input.classroomId);
      const resolved = resolveLiveChunkWrite(liveSessions, existing, input);
      if (!resolved.ok) {
        return resolved;
      }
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
        sessionIndex: resolved.sessionIndex,
        blob: input.blob,
        byteLength: input.blob.size,
        createdAt: now,
      });
      chunksByClassroom.set(input.classroomId, list);

      const resolvedMime = input.mimeType || input.blob.type || "audio/webm";
      const timelineSegments = mergeLiveChunkTimelineSegments(
        existing?.timelineSegments ?? [],
        input,
        resolved,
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
      if (resolved.pendingAllocation) {
        liveSessions.commitAllocation(
          resolved.pendingAllocation.record,
          resolved.pendingAllocation.allocated,
        );
      }
      return {
        ok: true,
        totalBytes: nextBytes,
        chunkIndex,
        sessionIndex: resolved.sessionIndex,
        audioStartMs: resolved.sessionBaseAudioStartMs,
      };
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
      liveSessions.invalidateClassroom(input.classroomId);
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

    async readAudioMetadata(classroomId) {
      try {
        const meta = await this.getAudioMetadata(classroomId);
        return { ok: true, meta };
      } catch (err) {
        return toMetadataReadFailure(err);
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
      liveSessions.invalidateClassroom(classroomId);
    },

    close() {
      liveSessions.clearAll();
    },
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
