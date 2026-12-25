import { api } from "./classroom-client";
import {
  MAX_JOB_PCM_BYTES,
  formatPreviousTranscript,
  trimOverlap,
  wavBase64,
} from "./gemini-chunks";
import {
  computeBackoffDelay,
  isAuthFailure,
  isRetryableGeminiError,
} from "./mic-capture";
import { parseRetryAfterMs } from "./retry-after";

export const IMPORT_SAMPLE_RATE = 16000;
export const IMPORT_BYTES_PER_SAMPLE = 2;
export const IMPORT_BYTES_PER_SECOND =
  IMPORT_SAMPLE_RATE * IMPORT_BYTES_PER_SAMPLE;
export const IMPORT_CHUNK_SECONDS = 18;
export const IMPORT_OVERLAP_SECONDS = 1;

export const MAX_IMPORT_FILE_BYTES = 200 * 1024 * 1024; // 200 MB
export const MAX_IMPORT_DURATION_SECONDS = 2 * 60 * 60; // 2 hours

export const SUPPORTED_MEDIA_EXTENSIONS = [
  ".mp3",
  ".wav",
  ".m4a",
  ".ogg",
  ".flac",
  ".webm",
  ".mp4",
] as const;

export const SUPPORTED_AUDIO_MIME_TYPES = new Set([
  "audio/mpeg",
  "audio/mp3",
  "audio/wav",
  "audio/wave",
  "audio/x-wav",
  "audio/mp4",
  "audio/x-m4a",
  "audio/m4a",
  "audio/aac",
  "audio/ogg",
  "audio/flac",
  "audio/x-flac",
  "audio/webm",
]);

export const SUPPORTED_VIDEO_MIME_TYPES = new Set([
  "video/mp4",
  "video/webm",
  "video/ogg",
]);

export const MEDIA_FILE_ACCEPT = [
  ...SUPPORTED_MEDIA_EXTENSIONS,
  ...SUPPORTED_AUDIO_MIME_TYPES,
  ...SUPPORTED_VIDEO_MIME_TYPES,
].join(",");

const VIDEO_EXTENSIONS = new Set([".mp4", ".webm"]);

export type MediaFileLike = {
  name: string;
  size: number;
  type?: string;
};

export type MediaValidationResult =
  | {
      ok: true;
      kind: "audio" | "video";
      extension: string;
    }
  | {
      ok: false;
      error: string;
    };

export function getFileExtension(filename: string): string {
  const trimmed = filename.trim();
  const dot = trimmed.lastIndexOf(".");
  if (dot <= 0 || dot === trimmed.length - 1) return "";
  return trimmed.slice(dot).toLowerCase();
}

export function validateMediaFile(file: MediaFileLike): MediaValidationResult {
  if (!file || typeof file.name !== "string" || !file.name.trim()) {
    return { ok: false, error: "请选择有效的音频或视频文件。" };
  }
  if (!Number.isFinite(file.size) || file.size <= 0) {
    return { ok: false, error: "所选文件为空，请重新选择有效的音视频文件。" };
  }
  if (file.size > MAX_IMPORT_FILE_BYTES) {
    return {
      ok: false,
      error: `文件大小超过 ${formatFileSize(MAX_IMPORT_FILE_BYTES)} 上限（当前 ${formatFileSize(file.size)}），请压缩或分段后再导入。`,
    };
  }

  const ext = getFileExtension(file.name);
  const mime = (file.type || "").split(";")[0].trim().toLowerCase();
  const hasSupportedExt = (
    SUPPORTED_MEDIA_EXTENSIONS as readonly string[]
  ).includes(ext);
  const hasSupportedAudioMime = Boolean(
    mime && SUPPORTED_AUDIO_MIME_TYPES.has(mime),
  );
  const hasSupportedVideoMime = Boolean(
    mime && SUPPORTED_VIDEO_MIME_TYPES.has(mime),
  );

  // Reject explicitly unsupported extensions (such as .mkv, .wma, .avi) even if the OS leaves MIME empty.
  if (ext && !hasSupportedExt) {
    return {
      ok: false,
      error: `暂不支持 ${ext.toUpperCase()} 格式。请使用浏览器支持的 MP3、WAV、M4A、OGG、FLAC、WebM 或 MP4 文件。`,
    };
  }
  if (!hasSupportedExt && !hasSupportedAudioMime && !hasSupportedVideoMime) {
    return {
      ok: false,
      error:
        "不支持的文件格式。请选择 MP3、WAV、M4A、OGG、FLAC、WebM 或 MP4 音视频文件。",
    };
  }

  const kind: "audio" | "video" =
    hasSupportedVideoMime || (VIDEO_EXTENSIONS.has(ext) && !hasSupportedAudioMime)
      ? "video"
      : "audio";
  return { ok: true, kind, extension: ext };
}

export function deriveClassroomTitle(filename: string): string {
  const base = filename
    .trim()
    .replace(/\.[^./\\]+$/, "")
    .replace(/[_]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!base) return "导入的英语课堂";
  return base.slice(0, 160);
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(1)} MB`;
  return `${(mb / 1024).toFixed(2)} GB`;
}

export function formatMediaDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "00:00";
  const total = Math.round(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? `${pad(h)}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

export function float32ToInt16Pcm(samples: Float32Array): Uint8Array {
  const buffer = new ArrayBuffer(samples.length * IMPORT_BYTES_PER_SAMPLE);
  const view = new DataView(buffer);
  for (let i = 0; i < samples.length; i++) {
    const raw = samples[i];
    const clamped = Number.isFinite(raw) ? Math.max(-1, Math.min(1, raw)) : 0;
    const int16 =
      clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
    view.setInt16(i * 2, int16, true);
  }
  return new Uint8Array(buffer);
}

function createAbortError(message = "已取消导入。"): Error {
  const err = new Error(message);
  err.name = "AbortError";
  return err;
}

export function isAbortError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "name" in error &&
    (error as { name?: unknown }).name === "AbortError"
  );
}

type AudioContextLike = {
  decodeAudioData: (audioData: ArrayBuffer) => Promise<AudioBuffer>;
  close?: () => Promise<void> | void;
};

type OfflineAudioContextLike = {
  createBufferSource: () => {
    buffer: AudioBuffer | null;
    connect: (destination: unknown) => void;
    start: (when?: number) => void;
  };
  destination: unknown;
  startRendering: () => Promise<AudioBuffer>;
};

export type DecodeAndResampleOptions = {
  signal?: AbortSignal;
  targetSampleRate?: number;
  maxDurationSeconds?: number;
  AudioContextCtor?: new () => AudioContextLike;
  OfflineAudioContextCtor?: new (
    numberOfChannels: number,
    length: number,
    sampleRate: number,
  ) => OfflineAudioContextLike;
};

export type DecodedMediaPcm = {
  pcm: Uint8Array;
  sampleRate: number;
  durationSeconds: number;
  sampleCount: number;
};

export async function decodeAndResampleMedia(
  file: Pick<File, "arrayBuffer" | "name" | "size" | "type">,
  options: DecodeAndResampleOptions = {},
): Promise<DecodedMediaPcm> {
  const {
    signal,
    targetSampleRate = IMPORT_SAMPLE_RATE,
    maxDurationSeconds = MAX_IMPORT_DURATION_SECONDS,
  } = options;

  if (signal?.aborted) throw createAbortError();

  const validation = validateMediaFile(file);
  if (!validation.ok) {
    throw new Error(validation.error);
  }

  const globalAudio = globalThis as unknown as {
    AudioContext?: new () => AudioContextLike;
    webkitAudioContext?: new () => AudioContextLike;
    OfflineAudioContext?: new (
      numberOfChannels: number,
      length: number,
      sampleRate: number,
    ) => OfflineAudioContextLike;
    webkitOfflineAudioContext?: new (
      numberOfChannels: number,
      length: number,
      sampleRate: number,
    ) => OfflineAudioContextLike;
  };

  const AudioCtx =
    options.AudioContextCtor ??
    globalAudio.AudioContext ??
    globalAudio.webkitAudioContext;
  const OfflineAudioCtx =
    options.OfflineAudioContextCtor ??
    globalAudio.OfflineAudioContext ??
    globalAudio.webkitOfflineAudioContext;

  if (!AudioCtx || !OfflineAudioCtx) {
    throw new Error(
      "当前浏览器不支持 Web Audio API，无法在本地解码音视频文件。",
    );
  }

  const rawBuffer = await file.arrayBuffer();
  if (signal?.aborted) throw createAbortError();

  const audioCtx = new AudioCtx();
  let decoded: AudioBuffer;
  try {
    decoded = await audioCtx.decodeAudioData(rawBuffer.slice(0));
  } catch {
    throw new Error(
      "浏览器无法解码该文件的音轨。文件可能已损坏、不包含音轨，或使用了当前浏览器不支持的编码格式。",
    );
  } finally {
    try {
      await audioCtx.close?.();
    } catch {
      // Ignore AudioContext close errors.
    }
  }

  if (signal?.aborted) throw createAbortError();

  const durationSeconds = decoded.duration;
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0 || decoded.length <= 0) {
    throw new Error("未在所选文件中检测到有效音频时长。");
  }
  if (durationSeconds > maxDurationSeconds) {
    throw new Error(
      `音频时长超过 ${formatMediaDuration(maxDurationSeconds)} 上限（当前 ${formatMediaDuration(durationSeconds)}），请分段后再导入。`,
    );
  }

  const targetLength = Math.max(
    1,
    Math.ceil(durationSeconds * targetSampleRate),
  );

  let rendered: AudioBuffer;
  try {
    const offlineCtx = new OfflineAudioCtx(1, targetLength, targetSampleRate);
    const source = offlineCtx.createBufferSource();
    source.buffer = decoded;
    source.connect(offlineCtx.destination);
    source.start(0);
    rendered = await offlineCtx.startRendering();
  } catch {
    throw new Error("音频重采样至 16 kHz 单声道时失败，请重试或换用较小文件。");
  }

  if (signal?.aborted) throw createAbortError();

  const mono = rendered.getChannelData(0);
  const pcm = float32ToInt16Pcm(mono);
  return {
    pcm,
    sampleRate: targetSampleRate,
    durationSeconds,
    sampleCount: mono.length,
  };
}

export type MediaPcmChunk = {
  index: number;
  total: number;
  startSample: number;
  endSample: number;
  offsetMs: number;
  hasOverlap: boolean;
  pcm: Uint8Array;
};

export type SlicePcmOptions = {
  sampleRate?: number;
  chunkSeconds?: number;
  overlapSeconds?: number;
  maxChunkBytes?: number;
};

export function slicePcmIntoChunks(
  pcm: Uint8Array,
  options: SlicePcmOptions = {},
): MediaPcmChunk[] {
  const sampleRate = options.sampleRate ?? IMPORT_SAMPLE_RATE;
  const maxChunkBytes = Math.min(
    MAX_JOB_PCM_BYTES,
    options.maxChunkBytes ?? MAX_JOB_PCM_BYTES,
  );
  const maxChunkSamples = Math.floor(maxChunkBytes / IMPORT_BYTES_PER_SAMPLE);
  const requestedWindowSamples = Math.round(
    (options.chunkSeconds ?? IMPORT_CHUNK_SECONDS) * sampleRate,
  );
  const windowSamples = Math.max(
    1,
    Math.min(requestedWindowSamples, maxChunkSamples),
  );
  const requestedOverlapSamples = Math.round(
    (options.overlapSeconds ?? IMPORT_OVERLAP_SECONDS) * sampleRate,
  );
  const overlapSamples = Math.max(
    0,
    Math.min(requestedOverlapSamples, Math.floor(windowSamples / 2)),
  );
  const stepSamples = Math.max(1, windowSamples - overlapSamples);
  const totalSamples = Math.floor(pcm.byteLength / IMPORT_BYTES_PER_SAMPLE);
  if (totalSamples <= 0) return [];

  const rawSlices: Omit<MediaPcmChunk, "total">[] = [];
  let startSample = 0;
  let index = 0;
  while (startSample < totalSamples) {
    const endSample = Math.min(totalSamples, startSample + windowSamples);
    if (index > 0 && endSample - startSample <= overlapSamples) {
      // Remaining audio is already fully covered by the previous chunk.
      break;
    }
    const byteStart = startSample * IMPORT_BYTES_PER_SAMPLE;
    const byteEnd = endSample * IMPORT_BYTES_PER_SAMPLE;
    rawSlices.push({
      index,
      startSample,
      endSample,
      offsetMs: Math.round((startSample / sampleRate) * 1000),
      hasOverlap: index > 0 && overlapSamples > 0,
      pcm: pcm.subarray(byteStart, byteEnd),
    });
    if (endSample >= totalSamples) break;
    startSample += stepSamples;
    index++;
  }

  const total = rawSlices.length;
  return rawSlices.map((slice) => ({ ...slice, total }));
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(createAbortError());
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function isRetryableImportChunkError(error: unknown): boolean {
  if (isAbortError(error) || isAuthFailure(error)) return false;
  const record = error as
    | { status?: number; upstreamCategory?: string }
    | null
    | undefined;
  if (record?.upstreamCategory === "permanent") return false;
  if (
    record?.upstreamCategory === "rate_limit" ||
    record?.upstreamCategory === "transient"
  ) {
    return true;
  }
  return isRetryableGeminiError(error);
}

export type ImportDestination = "new" | "current";

export type ImportPhase =
  | "idle"
  | "decoding"
  | "transcribing"
  | "translating"
  | "completed"
  | "partial"
  | "cancelled"
  | "error";

export type ImportPreview = {
  segmentId: string;
  offsetMs: number;
  english: string;
  chinese: string;
};

export type ImportProgressEvent = {
  phase: ImportPhase;
  durationSeconds?: number;
  completedChunks: number;
  currentChunk: number;
  totalChunks: number;
  retrying?: boolean;
  classroomId?: string;
  /** Segments acknowledged by POST /api/classrooms/[id]/segments. */
  savedSegments: number;
  /** Segments transcribed locally and queued for sync, not yet acknowledged. */
  queuedSegments?: number;
  /** Segments whose draft or refinement translation failed or could not be persisted. */
  failedTranslations?: number;
  /** Segments whose English text is saved on the server but whose translation could not be persisted to server or reloadable local storage. */
  unpersistedTranslations?: number;
  /** Segments that failed server save and could not be persisted to reloadable local storage. */
  unpersistedSegments?: number;
  /** Total segments transcribed so far. */
  transcribedSegments?: number;
  preview?: ImportPreview;
};

export type ImportRunResult = {
  classroomId: string | null;
  phase: "completed" | "partial" | "cancelled";
  /** Segments acknowledged by POST /api/classrooms/[id]/segments. */
  savedSegments: number;
  /** Segments still queued for sync in a reloadable journal and not yet acknowledged by the server. */
  queuedSegments: number;
  /** Segments whose draft or refinement translation failed or could not be persisted. */
  failedTranslations: number;
  /** Segments whose English text is saved on the server but whose translation could not be persisted to server or reloadable local storage. */
  unpersistedTranslations?: number;
  /** Segments that failed server save and could not be persisted to reloadable local storage. */
  unpersistedSegments?: number;
  /** Total segments transcribed during this import run. */
  transcribedSegments: number;
  cancelled: boolean;
};

export type ChunkTranscriptResult = {
  text: string;
  offsetMs: number;
  chunkIndex: number;
  totalChunks: number;
};

export type TranscribeMediaChunksOptions = {
  chunks: readonly MediaPcmChunk[];
  sampleRate?: number;
  signal?: AbortSignal;
  transcribe: (
    audioBase64: string,
    previousTranscript: string | undefined,
    signal?: AbortSignal,
  ) => Promise<string>;
  onProgress?: (info: {
    completedChunks: number;
    currentChunk: number;
    totalChunks: number;
    retrying?: boolean;
  }) => void;
  onChunkTranscript?: (result: ChunkTranscriptResult) => void | Promise<void>;
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  retryAfterMaxMs?: number;
  jitterRatio?: number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  random?: () => number;
  now?: () => number;
};

export type TranscribeMediaChunksSummary = {
  completedChunks: number;
  totalChunks: number;
  emittedCount: number;
  cancelled: boolean;
};

export async function transcribeMediaChunks(
  options: TranscribeMediaChunksOptions,
): Promise<TranscribeMediaChunksSummary> {
  const {
    chunks,
    sampleRate = IMPORT_SAMPLE_RATE,
    signal,
    transcribe,
    onProgress,
    onChunkTranscript,
    maxAttempts = 4,
    baseDelayMs = 600,
    maxDelayMs = 8000,
    retryAfterMaxMs = 15000,
    jitterRatio = 0.25,
    sleep = abortableSleep,
    random = Math.random,
    now = Date.now,
  } = options;

  let lastTranscript = "";
  let overlapAnchor = "";
  let completedChunks = 0;
  let emittedCount = 0;
  const totalChunks = chunks.length;

  for (let i = 0; i < totalChunks; i++) {
    if (signal?.aborted) {
      return {
        completedChunks,
        totalChunks,
        emittedCount,
        cancelled: true,
      };
    }

    const chunk = chunks[i];
    onProgress?.({
      completedChunks,
      currentChunk: i + 1,
      totalChunks,
    });

    const audioBase64 = wavBase64([chunk.pcm], sampleRate);
    const previousTranscript = lastTranscript
      ? formatPreviousTranscript(lastTranscript)
      : undefined;

    let rawResult: string | undefined;
    let lastError: unknown;

    for (let attempt = 0; attempt < Math.max(1, maxAttempts); attempt++) {
      if (signal?.aborted) {
        return {
          completedChunks,
          totalChunks,
          emittedCount,
          cancelled: true,
        };
      }
      try {
        rawResult = await transcribe(audioBase64, previousTranscript, signal);
        lastError = undefined;
        break;
      } catch (err) {
        if (signal?.aborted || isAbortError(err)) {
          return {
            completedChunks,
            totalChunks,
            emittedCount,
            cancelled: true,
          };
        }
        lastError = err;
        if (
          !isRetryableImportChunkError(err) ||
          attempt + 1 >= Math.max(1, maxAttempts)
        ) {
          throw err;
        }
        onProgress?.({
          completedChunks,
          currentChunk: i + 1,
          totalChunks,
          retrying: true,
        });
        const backoff = computeBackoffDelay(attempt, {
          baseDelayMs,
          maxDelayMs,
          jitterRatio,
          random,
        });
        const status = (err as { status?: number } | null | undefined)?.status;
        const retryAfterMs =
          status === 429 ? parseRetryAfterMs(err, now()) : undefined;
        const delay =
          retryAfterMs !== undefined
            ? Math.max(backoff, Math.min(retryAfterMaxMs, retryAfterMs))
            : backoff;
        try {
          await sleep(delay, signal);
        } catch (sleepErr) {
          if (signal?.aborted || isAbortError(sleepErr)) {
            return {
              completedChunks,
              totalChunks,
              emittedCount,
              cancelled: true,
            };
          }
          throw sleepErr;
        }
      }
    }

    if (lastError !== undefined) {
      throw lastError;
    }

    completedChunks++;
    const raw = (rawResult ?? "").trim();
    if (!raw) {
      // Silence invalidates boundary overlap with subsequent speech windows.
      overlapAnchor = "";
    } else {
      const deduped =
        chunk.hasOverlap && overlapAnchor
          ? trimOverlap(overlapAnchor, raw)
          : raw;
      if (deduped) {
        lastTranscript = raw;
        overlapAnchor = raw;
        emittedCount++;
        await onChunkTranscript?.({
          text: deduped,
          offsetMs: chunk.offsetMs,
          chunkIndex: i + 1,
          totalChunks,
        });
      } else {
        overlapAnchor = "";
      }
    }

    onProgress?.({
      completedChunks,
      currentChunk: i + 1,
      totalChunks,
    });
  }

  return {
    completedChunks,
    totalChunks,
    emittedCount,
    cancelled: false,
  };
}

export async function waitWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal,
): Promise<{ aborted: true } | { aborted: false; value: T }> {
  if (signal.aborted) {
    void promise.catch(() => {});
    return { aborted: true };
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      void promise.catch(() => {});
      resolve({ aborted: true });
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        if (signal.aborted) {
          resolve({ aborted: true });
        } else {
          resolve({ aborted: false, value });
        }
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        if (signal.aborted) {
          resolve({ aborted: true });
        } else {
          reject(err);
        }
      },
    );
  });
}

export type TranscribeGeminiChunkParams = {
  audio: string;
  model: string;
  classroomId: string;
  geminiKey?: string;
  previousTranscript?: string;
  signal?: AbortSignal;
};

export async function transcribeGeminiChunk(
  params: TranscribeGeminiChunkParams,
): Promise<string> {
  const result = await api<{ text: string }>("/api/gemini/transcribe", {
    method: "POST",
    signal: params.signal,
    headers: params.geminiKey ? { "x-gemini-key": params.geminiKey } : {},
    body: JSON.stringify({
      audio: params.audio,
      model: params.model,
      classroomId: params.classroomId,
      ...(params.previousTranscript
        ? { previousTranscript: params.previousTranscript }
        : {}),
    }),
  });
  return result.text;
}

export type ImportCounts = {
  savedSegments: number;
  queuedSegments: number;
  failedTranslations: number;
  transcribedSegments: number;
  unpersistedTranslations?: number;
  unpersistedSegments?: number;
};

export type ImportTranscribeConfig = {
  geminiKey?: string;
  chunkModel: string;
};

export type ChunkedMediaImportSession = {
  classroomId: string;
  transcribeConfig: ImportTranscribeConfig | (() => ImportTranscribeConfig);
  onChunkTranscript: (result: ChunkTranscriptResult) => void | Promise<void>;
  hasImportedSegments: () => boolean;
  getCounts: (options?: { includeInFlight?: boolean }) => ImportCounts;
  isPartial: (counts: ImportCounts) => boolean;
  getTerminalError?: (counts: ImportCounts) => unknown;
  finishTranslation: () => Promise<unknown>;
  drainSaves: () => Promise<unknown>;
  finalizePendingSaves?: () => void | Promise<void>;
  disposeTranslator: () => void;
  getPreview?: () => ImportPreview | undefined;
  onAbortProgress?: (info: {
    counts: ImportCounts;
    preview?: ImportPreview;
  }) => void;
  onError?: (info: {
    error: unknown;
    completedChunks: number;
    currentChunk: number;
    counts: ImportCounts;
    preview?: ImportPreview;
  }) => void;
  cleanup?: () => void | Promise<void>;
};

export type RunChunkedMediaImportOptions = {
  file: Pick<File, "arrayBuffer" | "name" | "size" | "type">;
  signal: AbortSignal;
  onProgress: (event: ImportProgressEvent) => void;
  setup: (context: {
    decoded: DecodedMediaPcm;
    chunks: readonly MediaPcmChunk[];
    getProgressState: () => { completedChunks: number; currentChunk: number };
    emitChunkProgress: (chunkIndex: number, totalChunks: number) => void;
  }) => Promise<ChunkedMediaImportSession> | ChunkedMediaImportSession;
  decode?: typeof decodeAndResampleMedia;
  slice?: typeof slicePcmIntoChunks;
  transcribeChunks?: typeof transcribeMediaChunks;
  transcribeChunk?: typeof transcribeGeminiChunk;
};

const EMPTY_IMPORT_COUNTS: ImportCounts = {
  savedSegments: 0,
  queuedSegments: 0,
  failedTranslations: 0,
  transcribedSegments: 0,
};

export async function runChunkedMediaImport(
  options: RunChunkedMediaImportOptions,
): Promise<ImportRunResult> {
  const {
    file,
    signal,
    onProgress,
    setup,
    decode = decodeAndResampleMedia,
    slice = slicePcmIntoChunks,
    transcribeChunks = transcribeMediaChunks,
    transcribeChunk = transcribeGeminiChunk,
  } = options;

  let decoded: DecodedMediaPcm | undefined;
  let chunks: MediaPcmChunk[] = [];
  let session: ChunkedMediaImportSession | undefined;
  let completedChunks = 0;
  let currentChunk = 0;
  let terminalError: unknown = null;
  let completedResult: ImportRunResult | undefined;

  const emit = (
    phase: ImportPhase,
    counts: ImportCounts,
    extra: Partial<ImportProgressEvent> = {},
  ) =>
    onProgress({
      phase,
      ...(decoded ? { durationSeconds: decoded.durationSeconds } : {}),
      completedChunks,
      currentChunk,
      totalChunks: chunks.length,
      ...(session ? { classroomId: session.classroomId } : {}),
      ...counts,
      preview: session?.getPreview?.(),
      ...extra,
    });

  try {
    onProgress({
      phase: "decoding",
      completedChunks: 0,
      currentChunk: 0,
      totalChunks: 0,
      ...EMPTY_IMPORT_COUNTS,
    });

    decoded = await decode(file, { signal });
    chunks = slice(decoded.pcm, { sampleRate: decoded.sampleRate });

    if (signal.aborted) {
      return {
        classroomId: null,
        phase: "cancelled",
        ...EMPTY_IMPORT_COUNTS,
        cancelled: true,
      };
    }

    session = await setup({
      decoded,
      chunks,
      getProgressState: () => ({ completedChunks, currentChunk }),
      emitChunkProgress: (chunkIndex, totalChunks) => {
        if (!session) return;
        emit("transcribing", session.getCounts(), {
          completedChunks: chunkIndex,
          currentChunk: chunkIndex,
          totalChunks,
        });
      },
    });

    const activeSession = session;
    const summary = await transcribeChunks({
      chunks,
      sampleRate: decoded.sampleRate,
      signal,
      transcribe: (audio, previousTranscript, reqSignal) => {
        const cfg =
          typeof activeSession.transcribeConfig === "function"
            ? activeSession.transcribeConfig()
            : activeSession.transcribeConfig;
        return transcribeChunk({
          audio,
          model: cfg.chunkModel,
          classroomId: activeSession.classroomId,
          geminiKey: cfg.geminiKey,
          previousTranscript,
          signal: reqSignal,
        });
      },
      onProgress: (info) => {
        completedChunks = info.completedChunks;
        currentChunk = info.currentChunk;
        emit("transcribing", activeSession.getCounts(), {
          totalChunks: info.totalChunks,
          retrying: info.retrying,
        });
      },
      onChunkTranscript: (result) => activeSession.onChunkTranscript(result),
    });

    if (
      !summary.cancelled &&
      !signal.aborted &&
      activeSession.hasImportedSegments()
    ) {
      emit("translating", activeSession.getCounts(), {
        completedChunks: summary.completedChunks,
        currentChunk: summary.completedChunks,
        totalChunks: summary.totalChunks,
      });
      const finishOutcome = await waitWithAbort(
        activeSession.finishTranslation(),
        signal,
      );
      if (finishOutcome.aborted || signal.aborted) {
        activeSession.disposeTranslator();
      } else {
        await waitWithAbort(activeSession.drainSaves(), signal);
      }
    }

    const cancelledBeforeFinalize = summary.cancelled || signal.aborted;
    if (cancelledBeforeFinalize) {
      activeSession.disposeTranslator();
    }
    await activeSession.finalizePendingSaves?.();
    const cancelled = cancelledBeforeFinalize || signal.aborted;
    if (cancelled && !cancelledBeforeFinalize) {
      activeSession.disposeTranslator();
    }
    const finalCounts = activeSession.getCounts({ includeInFlight: false });
    const candidateError = !cancelled
      ? activeSession.getTerminalError?.(finalCounts)
      : undefined;
    if (candidateError !== undefined && candidateError !== null) {
      terminalError = candidateError;
      if (activeSession.onError) {
        activeSession.onError({
          error: candidateError,
          completedChunks: summary.completedChunks,
          currentChunk: summary.completedChunks,
          counts: finalCounts,
          preview: activeSession.getPreview?.(),
        });
      } else {
        emit("error", finalCounts, {
          completedChunks: summary.completedChunks,
          currentChunk: summary.completedChunks,
          totalChunks: summary.totalChunks,
        });
      }
    } else {
      const finalPhase: "completed" | "partial" | "cancelled" = cancelled
        ? "cancelled"
        : activeSession.isPartial(finalCounts)
          ? "partial"
          : "completed";

      emit(finalPhase, finalCounts, {
        completedChunks: summary.completedChunks,
        currentChunk: summary.completedChunks,
        totalChunks: summary.totalChunks,
      });

      completedResult = {
        classroomId: activeSession.classroomId,
        phase: finalPhase,
        ...finalCounts,
        cancelled,
      };
    }
  } catch (err) {
    if (isAbortError(err) || signal.aborted) {
      session?.disposeTranslator();
      await session?.finalizePendingSaves?.();
      const cancelCounts = session
        ? session.getCounts({ includeInFlight: false })
        : { ...EMPTY_IMPORT_COUNTS };
      if (session?.onAbortProgress) {
        session.onAbortProgress({
          counts: cancelCounts,
          preview: session.getPreview?.(),
        });
      } else {
        emit("cancelled", cancelCounts);
      }
      return {
        classroomId: session?.classroomId ?? null,
        phase: "cancelled",
        ...cancelCounts,
        cancelled: true,
      };
    }
    if (session?.hasImportedSegments()) {
      await waitWithAbort(session.drainSaves(), signal).catch(() => {});
    }
    await session?.finalizePendingSaves?.();
    if (session?.onError) {
      session.onError({
        error: err,
        completedChunks,
        currentChunk,
        counts: session.getCounts({ includeInFlight: false }),
        preview: session.getPreview?.(),
      });
    }
    throw err;
  } finally {
    await session?.cleanup?.();
  }

  if (terminalError !== null) {
    throw terminalError;
  }
  return completedResult!;
}
