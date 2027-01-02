import { sleepOrThrowAbort } from "./abortable-sleep";
import { api } from "./classroom-client";
import { SPEAKER_ID_RE } from "./classroom-types";
import {
  MAX_PREVIOUS_SPEAKERS,
  formatPreviousTranscript,
  trimOverlap,
  trimTurnOverlap,
  wavBase64,
  type ChunkTranscriptTurn,
  type PreviousSpeakerTurn,
  type TranscribeChunkResponse,
} from "./gemini-chunks";
import {
  WebCodecsUnsupportedError,
  runStreamingDecode,
  type AudioDecoderCtorLike,
  type EncodedAudioChunkCtorLike,
} from "./media-decode-engine";
import {
  probeMediaDuration,
  scanContainerDecodedBounds,
  scanMp3DecodedBounds,
  type ProbedMediaInfo,
  type SliceableMediaFile,
} from "./media-demuxer";
import {
  BoundedPcmChunker,
  StreamingResampler,
  estimateChunkCount,
  float32ToInt16PcmBytes,
  resolveChunkWindow,
} from "./media-stream-processor";
import {
  computeBackoffDelay,
  isAuthFailure,
  isRetryableGeminiError,
} from "./mic-capture";
import { parseRetryAfterMs } from "./retry-after";

export {
  BoundedPcmChunker,
  StreamingResampler,
  WebCodecsUnsupportedError,
  estimateChunkCount,
  probeMediaDuration,
  type AudioDecoderCtorLike,
  type EncodedAudioChunkCtorLike,
  type ProbedMediaInfo,
  type SliceableMediaFile,
};

export const IMPORT_SAMPLE_RATE = 16000;
export const IMPORT_BYTES_PER_SAMPLE = 2;
export const IMPORT_BYTES_PER_SECOND =
  IMPORT_SAMPLE_RATE * IMPORT_BYTES_PER_SAMPLE;
export const IMPORT_CHUNK_SECONDS = 18;
export const IMPORT_OVERLAP_SECONDS = 1;

export const MAX_IMPORT_FILE_BYTES = 200 * 1024 * 1024; // 200 MB
export const MAX_IMPORT_DURATION_SECONDS = 2 * 60 * 60; // 2 hours
/** Safe Float32 decoded-PCM memory ceiling for the non-streaming Web Audio fallback. */
export const MAX_FALLBACK_DECODED_PCM_BYTES = 512 * 1024 * 1024; // 512 MiB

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
  return float32ToInt16PcmBytes(samples);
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

export function isMediaMemoryError(error: unknown): boolean {
  if (error instanceof RangeError) return true;
  if (typeof error === "object" && error !== null) {
    const name = "name" in error ? String((error as { name?: unknown }).name || "") : "";
    if (name === "QuotaExceededError" || name === "RangeError") return true;
    const message =
      "message" in error ? String((error as { message?: unknown }).message || "") : "";
    if (
      /out of memory|memory|oom|allocation|array buffer|buffer size|too large/i.test(
        message,
      )
    ) {
      return true;
    }
  }
  return false;
}

function formatDurationLimitError(
  maxDurationSeconds: number,
  actualSeconds: number,
): Error {
  return new Error(
    `音频时长超过 ${formatMediaDuration(maxDurationSeconds)} 上限（当前 ${formatMediaDuration(actualSeconds)}），请分段后再导入。`,
  );
}

function createFallbackMemoryLimitError(): Error {
  return new Error(
    "当前浏览器不支持流式 WebCodecs 音频解码，且该文件解码所需内存超出兼容模式安全上限。请升级至支持 WebCodecs 的新版 Chrome/Edge/Safari，或将文件分段后再导入。",
  );
}

type AudioContextLike = {
  sampleRate?: number;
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
  maxFallbackPcmBytes?: number;
  disableHtmlAudioFallback?: boolean;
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

type WebAudioFileLike = Pick<File, "arrayBuffer" | "name" | "size" | "type"> & {
  slice?: (start?: number, end?: number, contentType?: string) => Blob;
};

async function decodeAndRenderWithWebAudio(
  file: WebAudioFileLike,
  options: DecodeAndResampleOptions & { probed?: ProbedMediaInfo } = {},
): Promise<{
  mono: Float32Array;
  sampleRate: number;
  durationSeconds: number;
}> {
  const {
    signal,
    targetSampleRate = IMPORT_SAMPLE_RATE,
    maxDurationSeconds = MAX_IMPORT_DURATION_SECONDS,
    maxFallbackPcmBytes = MAX_FALLBACK_DECODED_PCM_BYTES,
    disableHtmlAudioFallback,
  } = options;

  if (signal?.aborted) throw createAbortError();

  const validation = validateMediaFile(file);
  if (!validation.ok) {
    throw new Error(validation.error);
  }

  // Pre-decode duration check using container metadata before touching Web Audio.
  const probed =
    options.probed ??
    (await probeMediaDuration(file, { signal, disableHtmlAudioFallback }));
  if (signal?.aborted) throw createAbortError();

  const hasReliableDuration =
    probed.durationSeconds !== undefined &&
    Number.isFinite(probed.durationSeconds) &&
    probed.durationReliable !== false;

  if (hasReliableDuration && probed.durationSeconds! > maxDurationSeconds) {
    throw formatDurationLimitError(maxDurationSeconds, probed.durationSeconds!);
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

  const audioCtx = new AudioCtx();
  let rawBuffer: ArrayBuffer | null = null;
  let decoded: AudioBuffer | null = null;
  try {
    const contextSampleRate =
      typeof audioCtx.sampleRate === "number" &&
      Number.isFinite(audioCtx.sampleRate) &&
      audioCtx.sampleRate > 0
        ? audioCtx.sampleRate
        : undefined;

    const hasReliableChannelCount =
      typeof probed.numberOfChannels === "number" &&
      Number.isFinite(probed.numberOfChannels) &&
      probed.numberOfChannels > 0;
    const hasReliableSampleRate =
      typeof probed.sampleRate === "number" &&
      Number.isFinite(probed.sampleRate) &&
      probed.sampleRate > 0;

    if (hasReliableDuration) {
      const sourceSampleRate = hasReliableSampleRate ? probed.sampleRate! : 48000;
      const effectiveSampleRate =
        contextSampleRate !== undefined
          ? Math.max(sourceSampleRate, contextSampleRate)
          : sourceSampleRate;
      const estChannels = hasReliableChannelCount ? probed.numberOfChannels! : 2;
      const estFloat32Bytes =
        probed.durationSeconds! * effectiveSampleRate * estChannels * 4;
      if (estFloat32Bytes > maxFallbackPcmBytes) {
        throw createFallbackMemoryLimitError();
      }
    }

    if (!hasReliableDuration || !hasReliableChannelCount || !hasReliableSampleRate) {
      // Unknown duration, channel count, or sample rate on the non-streaming Web Audio
      // fallback path: never assume stereo/48 kHz and skip bounds checking (e.g. a 5.1
      // 6-channel recording can exceed the 512 MiB Float32 ceiling even when stereo
      // would fit), and never rely on a compressed-size expansion heuristic (low-bitrate
      // Opus/VBR can exceed 100x+ expansion). Scan headers/packets in bounded slices to
      // compute decoded duration and Float32 PCM bytes accounting for channels and
      // AudioContext resampling, or decline unsafe whole-file fallback when no bound
      // can be established.
      const bounds =
        typeof file.slice === "function"
          ? probed.container === "mp3"
            ? await scanMp3DecodedBounds(file as SliceableMediaFile, {
                maxDurationSeconds,
                maxFloat32Bytes: maxFallbackPcmBytes,
                outputSampleRate: contextSampleRate,
                signal,
              })
            : await scanContainerDecodedBounds(file as SliceableMediaFile, {
                maxDurationSeconds,
                maxFloat32Bytes: maxFallbackPcmBytes,
                outputSampleRate: contextSampleRate,
                signal,
              })
          : null;
      if (signal?.aborted) throw createAbortError();
      if (bounds?.exceeded === "duration") {
        throw formatDurationLimitError(maxDurationSeconds, bounds.durationSeconds);
      }
      if (bounds?.exceeded === "memory") {
        throw createFallbackMemoryLimitError();
      }
      if (!bounds) {
        const maxUnboundedFileBytes = Math.min(
          64 * 1024,
          Math.floor(maxFallbackPcmBytes / 256),
        );
        if (file.size > maxUnboundedFileBytes) {
          throw createFallbackMemoryLimitError();
        }
      }
    }

    rawBuffer = await file.arrayBuffer();
    if (signal?.aborted) {
      rawBuffer = null;
      throw createAbortError();
    }

    // Pass rawBuffer directly without duplicating via rawBuffer.slice(0).
    const inputBuffer = rawBuffer;
    rawBuffer = null;
    try {
      decoded = await audioCtx.decodeAudioData(inputBuffer);
    } catch (err) {
      if (isAbortError(err)) throw err;
      if (isMediaMemoryError(err)) {
        throw createFallbackMemoryLimitError();
      }
      throw new Error(
        "浏览器无法解码该文件的音轨。文件可能已损坏、不包含音轨，或使用了当前浏览器不支持的编码格式。",
      );
    }
  } finally {
    rawBuffer = null;
    try {
      await audioCtx.close?.();
    } catch {
      // Ignore AudioContext close errors.
    }
  }

  if (signal?.aborted) {
    decoded = null;
    throw createAbortError();
  }

  const durationSeconds = decoded.duration;
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0 || decoded.length <= 0) {
    decoded = null;
    throw new Error("未在所选文件中检测到有效音频时长。");
  }
  if (durationSeconds > maxDurationSeconds) {
    decoded = null;
    throw formatDurationLimitError(maxDurationSeconds, durationSeconds);
  }

  const decodedChannels = Math.max(1, decoded.numberOfChannels || 1);
  const decodedFloat32Bytes = decoded.length * decodedChannels * 4;
  if (decodedFloat32Bytes > maxFallbackPcmBytes) {
    decoded = null;
    throw createFallbackMemoryLimitError();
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
    // Release decoded reference as soon as source holds it.
    decoded = null;
    source.connect(offlineCtx.destination);
    source.start(0);
    rendered = await offlineCtx.startRendering();
  } catch (err) {
    decoded = null;
    if (isAbortError(err)) throw err;
    if (isMediaMemoryError(err)) {
      throw createFallbackMemoryLimitError();
    }
    throw new Error("音频重采样至 16 kHz 单声道时失败，请重试或换用较小文件。");
  }

  if (signal?.aborted) throw createAbortError();

  return {
    mono: rendered.getChannelData(0),
    sampleRate: targetSampleRate,
    durationSeconds,
  };
}

export async function decodeAndResampleMedia(
  file: WebAudioFileLike,
  options: DecodeAndResampleOptions = {},
): Promise<DecodedMediaPcm> {
  const { mono, sampleRate, durationSeconds } = await decodeAndRenderWithWebAudio(
    file,
    options,
  );
  const pcm = float32ToInt16Pcm(mono);
  return {
    pcm,
    sampleRate,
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
  const { sampleRate, windowSamples, overlapSamples, stepSamples } =
    resolveChunkWindow(options);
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
      // Independent copy so callers never retain the full-track PCM buffer.
      pcm: pcm.slice(byteStart, byteEnd),
    });
    if (endSample >= totalSamples) break;
    startSample += stepSamples;
    index++;
  }

  const total = rawSlices.length;
  return rawSlices.map((slice) => ({ ...slice, total }));
}

export type StreamMediaOptions = DecodeAndResampleOptions & {
  chunkSeconds?: number;
  overlapSeconds?: number;
  maxChunkBytes?: number;
  useWorker?: boolean;
  AudioDecoderCtor?: AudioDecoderCtorLike;
  EncodedAudioChunkCtor?: EncodedAudioChunkCtorLike;
};

export type MediaChunkStream = {
  sampleRate: number;
  durationSeconds?: number;
  estimatedTotalChunks: number;
  chunks: AsyncIterable<MediaPcmChunk>;
  close: () => Promise<void>;
  getDecodedDurationSeconds: () => number | undefined;
};

type WorkerOutMsg =
  | { type: "chunk"; chunk: MediaPcmChunk }
  | { type: "done" }
  | { type: "fallback"; reason: string }
  | { type: "error"; name: string; message: string };

async function* streamChunksFromWorker(
  file: File,
  options: {
    signal?: AbortSignal;
    targetSampleRate: number;
    chunkSeconds: number;
    overlapSeconds: number;
    maxChunkBytes?: number;
    estimatedTotalChunks: number;
    maxDurationSeconds: number;
  },
): AsyncGenerator<MediaPcmChunk> {
  const { signal } = options;
  if (signal?.aborted) throw createAbortError();

  let worker: Worker;
  try {
    worker = new Worker(new URL("./media-decode-worker.ts", import.meta.url), {
      type: "module",
    });
  } catch {
    throw new WebCodecsUnsupportedError("Worker creation failed.");
  }

  let closed = false;
  const terminateWorker = () => {
    if (closed) return;
    closed = true;
    try {
      worker.postMessage({ type: "cancel" });
    } catch {
      // Ignore postMessage errors during teardown.
    }
    try {
      worker.terminate();
    } catch {
      // Ignore terminate errors.
    }
  };

  let nextResolve: ((msg: WorkerOutMsg) => void) | null = null;
  let nextReject: ((err: unknown) => void) | null = null;
  const pendingMessages: WorkerOutMsg[] = [];
  let pendingError: unknown = null;

  const pushMessage = (msg: WorkerOutMsg) => {
    if (nextResolve) {
      const r = nextResolve;
      nextResolve = null;
      nextReject = null;
      r(msg);
    } else {
      pendingMessages.push(msg);
    }
  };

  const pushError = (err: unknown) => {
    if (nextReject) {
      const r = nextReject;
      nextResolve = null;
      nextReject = null;
      r(err);
    } else if (!pendingError) {
      pendingError = err;
    }
  };

  const onAbort = () => {
    terminateWorker();
    pushError(createAbortError());
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  worker.onmessage = (event: MessageEvent<WorkerOutMsg>) => {
    pushMessage(event.data);
  };
  worker.onerror = (event: ErrorEvent) => {
    pushError(
      new WebCodecsUnsupportedError(
        event.message || "Media decode worker error.",
      ),
    );
  };

  const pullNextMessage = (): Promise<WorkerOutMsg> => {
    if (pendingMessages.length > 0) {
      return Promise.resolve(pendingMessages.shift()!);
    }
    if (pendingError) {
      const err = pendingError;
      pendingError = null;
      return Promise.reject(err);
    }
    if (signal?.aborted) {
      return Promise.reject(createAbortError());
    }
    return new Promise<WorkerOutMsg>((resolve, reject) => {
      nextResolve = resolve;
      nextReject = reject;
    });
  };

  try {
    worker.postMessage({
      type: "start",
      file,
      targetSampleRate: options.targetSampleRate,
      chunkSeconds: options.chunkSeconds,
      overlapSeconds: options.overlapSeconds,
      maxChunkBytes: options.maxChunkBytes,
      estimatedTotalChunks: options.estimatedTotalChunks,
      maxDurationSeconds: options.maxDurationSeconds,
    });

    while (true) {
      if (signal?.aborted) throw createAbortError();
      worker.postMessage({ type: "next" });
      const msg = await pullNextMessage();
      if (msg.type === "chunk") {
        yield msg.chunk;
      } else if (msg.type === "done") {
        return;
      } else if (msg.type === "fallback") {
        throw new WebCodecsUnsupportedError(msg.reason);
      } else if (msg.type === "error") {
        const err = new Error(msg.message);
        err.name = msg.name;
        throw err;
      }
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
    terminateWorker();
  }
}

async function* streamChunksViaWebAudioFallback(
  file: WebAudioFileLike,
  options: StreamMediaOptions & {
    probed?: ProbedMediaInfo;
    onDurationResolved?: (seconds: number) => void;
  },
): AsyncGenerator<MediaPcmChunk> {
  const { mono, sampleRate, durationSeconds } = await decodeAndRenderWithWebAudio(
    file,
    options,
  );
  options.onDurationResolved?.(durationSeconds);

  const { windowSamples, overlapSamples, stepSamples } = resolveChunkWindow({
    sampleRate,
    chunkSeconds: options.chunkSeconds,
    overlapSeconds: options.overlapSeconds,
    maxChunkBytes: options.maxChunkBytes,
  });

  const totalSamples = mono.length;
  if (totalSamples <= 0) return;

  const totalChunks = estimateChunkCount(totalSamples / sampleRate, {
    sampleRate,
    chunkSeconds: options.chunkSeconds,
    overlapSeconds: options.overlapSeconds,
    maxChunkBytes: options.maxChunkBytes,
  });

  let startSample = 0;
  let index = 0;
  while (startSample < totalSamples) {
    if (options.signal?.aborted) throw createAbortError();
    const endSample = Math.min(totalSamples, startSample + windowSamples);
    if (index > 0 && endSample - startSample <= overlapSamples) {
      break;
    }
    // Convert only this 18s window to Int16 PCM so we never allocate a full-track Int16 buffer.
    const pcm = float32ToInt16Pcm(mono.subarray(startSample, endSample));
    yield {
      index,
      total: totalChunks,
      startSample,
      endSample,
      offsetMs: Math.round((startSample / sampleRate) * 1000),
      hasOverlap: index > 0 && overlapSamples > 0,
      pcm,
    };
    if (endSample >= totalSamples) break;
    startSample += stepSamples;
    index++;
  }
}

/**
 * Probes container duration before reading the full file, rejects files > 2 hours
 * immediately with zero PCM allocation, and returns a pull-based AsyncIterable
 * of independent 18-second MediaPcmChunk windows.
 */
export async function openMediaChunkStream(
  file: WebAudioFileLike,
  options: StreamMediaOptions = {},
): Promise<MediaChunkStream> {
  const {
    signal,
    targetSampleRate = IMPORT_SAMPLE_RATE,
    chunkSeconds = IMPORT_CHUNK_SECONDS,
    overlapSeconds = IMPORT_OVERLAP_SECONDS,
    maxChunkBytes,
    maxDurationSeconds = MAX_IMPORT_DURATION_SECONDS,
    disableHtmlAudioFallback,
  } = options;

  if (signal?.aborted) throw createAbortError();

  const validation = validateMediaFile(file);
  if (!validation.ok) {
    throw new Error(validation.error);
  }

  // Requirement 1: Probe duration from container metadata before reading full file.
  const probed = await probeMediaDuration(file, {
    signal,
    disableHtmlAudioFallback,
  });
  if (signal?.aborted) throw createAbortError();

  let resolvedDurationSeconds =
    probed.durationSeconds !== undefined &&
    Number.isFinite(probed.durationSeconds) &&
    probed.durationSeconds > 0
      ? probed.durationSeconds
      : undefined;
  let isDurationReliable = probed.durationReliable !== false;

  if (
    resolvedDurationSeconds !== undefined &&
    isDurationReliable &&
    resolvedDurationSeconds > maxDurationSeconds
  ) {
    throw formatDurationLimitError(maxDurationSeconds, resolvedDurationSeconds);
  }

  const estimatedTotalChunks =
    resolvedDurationSeconds !== undefined
      ? estimateChunkCount(resolvedDurationSeconds, {
          sampleRate: targetSampleRate,
          chunkSeconds,
          overlapSeconds,
          maxChunkBytes,
        })
      : 0;

  let activeIterator: AsyncIterator<MediaPcmChunk> | null = null;
  let maxEndSample = 0;

  async function* createChunkGenerator(): AsyncGenerator<MediaPcmChunk> {
    let emittedAny = false;
    const canUseWorker =
      options.useWorker !== false &&
      typeof Worker === "function" &&
      typeof Blob !== "undefined" &&
      file instanceof Blob &&
      !options.AudioDecoderCtor &&
      !options.EncodedAudioChunkCtor;

    try {
      const primary = canUseWorker
        ? streamChunksFromWorker(file as File, {
            signal,
            targetSampleRate,
            chunkSeconds,
            overlapSeconds,
            maxChunkBytes,
            estimatedTotalChunks,
            maxDurationSeconds,
          })
        : runStreamingDecode(file, {
            signal,
            targetSampleRate,
            chunkSeconds,
            overlapSeconds,
            maxChunkBytes,
            estimatedTotalChunks,
            maxDurationSeconds,
            formatDuration: formatMediaDuration,
            AudioDecoderCtor: options.AudioDecoderCtor,
            EncodedAudioChunkCtor: options.EncodedAudioChunkCtor,
          });

      activeIterator = primary;
      for await (const chunk of primary) {
        emittedAny = true;
        if (chunk.endSample > maxEndSample) {
          maxEndSample = chunk.endSample;
        }
        yield chunk;
      }
      return;
    } catch (err) {
      if (emittedAny || !(err instanceof WebCodecsUnsupportedError)) {
        throw err;
      }
    } finally {
      activeIterator = null;
    }

    // Fallback to guarded Web Audio path when WebCodecs is unavailable or unsupported.
    const fallback = streamChunksViaWebAudioFallback(file, {
      ...options,
      probed,
      onDurationResolved: (seconds) => {
        resolvedDurationSeconds = seconds;
        isDurationReliable = true;
      },
    });
    activeIterator = fallback;
    try {
      for await (const chunk of fallback) {
        if (chunk.endSample > maxEndSample) {
          maxEndSample = chunk.endSample;
        }
        yield chunk;
      }
    } finally {
      activeIterator = null;
    }
  }

  const generator = createChunkGenerator();

  return {
    sampleRate: targetSampleRate,
    durationSeconds: resolvedDurationSeconds,
    estimatedTotalChunks,
    chunks: generator,
    async close() {
      try {
        await activeIterator?.return?.();
      } catch {
        // Ignore teardown errors.
      }
      try {
        await generator.return(undefined);
      } catch {
        // Ignore teardown errors.
      }
    },
    getDecodedDurationSeconds() {
      if (resolvedDurationSeconds !== undefined && isDurationReliable) {
        return resolvedDurationSeconds;
      }
      return maxEndSample > 0
        ? maxEndSample / targetSampleRate
        : resolvedDurationSeconds;
    },
  };
}

/**
 * Pulls only the first chunk from a MediaChunkStream so callers can validate
 * that audio decoding succeeds before creating a classroom, while immediately
 * streaming chunk 1 + remaining chunks without waiting for full-file decode.
 */
export async function primeMediaChunkStream(
  stream: MediaChunkStream,
): Promise<{
  chunks: AsyncIterable<MediaPcmChunk>;
  estimatedTotalChunks: number;
  hasChunks: boolean;
}> {
  const iterator = stream.chunks[Symbol.asyncIterator]();
  const first = await iterator.next();
  if (first.done) {
    return {
      chunks: (async function* () {})(),
      estimatedTotalChunks: 0,
      hasChunks: false,
    };
  }
  const firstChunk = first.value;
  const estimatedTotalChunks = Math.max(
    stream.estimatedTotalChunks,
    firstChunk.total || 0,
  );
  async function* combined(): AsyncGenerator<MediaPcmChunk> {
    try {
      yield firstChunk;
      while (true) {
        const next = await iterator.next();
        if (next.done) break;
        yield next.value;
      }
    } finally {
      await iterator.return?.();
    }
  }
  return {
    chunks: combined(),
    estimatedTotalChunks,
    hasChunks: true,
  };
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
  turns?: ChunkTranscriptTurn[];
  offsetMs: number;
  chunkIndex: number;
  totalChunks: number;
};

export type TranscribeMediaChunksOptions = {
  chunks:
    | readonly MediaPcmChunk[]
    | Iterable<MediaPcmChunk>
    | AsyncIterable<MediaPcmChunk>;
  estimatedTotalChunks?: number;
  sampleRate?: number;
  signal?: AbortSignal;
  concurrency?: number;
  transcribe: (
    audioBase64: string,
    previousTranscript: string | undefined,
    signal?: AbortSignal,
    previousSpeakers?: PreviousSpeakerTurn[],
  ) => Promise<TranscribeChunkResponse>;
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

const DEFAULT_TRANSCRIBE_CONCURRENCY = 3;

type PendingChunkCommit = {
  index: number;
  offsetMs: number;
  hasOverlap: boolean;
  totalChunks: number;
  rawResult: TranscribeChunkResponse | undefined;
};

function createChunkIterator(
  chunks: TranscribeMediaChunksOptions["chunks"],
): {
  next: () => Promise<IteratorResult<MediaPcmChunk>>;
  return?: () => Promise<unknown>;
} {
  if (
    typeof (chunks as AsyncIterable<MediaPcmChunk>)[Symbol.asyncIterator] ===
    "function"
  ) {
    const it = (chunks as AsyncIterable<MediaPcmChunk>)[Symbol.asyncIterator]();
    return {
      next: () => it.next(),
      return: it.return ? () => it.return!() : undefined,
    };
  }
  const it = (chunks as Iterable<MediaPcmChunk>)[Symbol.iterator]();
  return {
    next: () => {
      try {
        return Promise.resolve(it.next());
      } catch (err) {
        return Promise.reject(err);
      }
    },
    return: it.return
      ? () => {
          try {
            return Promise.resolve(it.return!());
          } catch (err) {
            return Promise.reject(err);
          }
        }
      : undefined,
  };
}

export async function transcribeMediaChunks(
  options: TranscribeMediaChunksOptions,
): Promise<TranscribeMediaChunksSummary> {
  const {
    chunks,
    estimatedTotalChunks = 0,
    sampleRate = IMPORT_SAMPLE_RATE,
    signal,
    concurrency = DEFAULT_TRANSCRIBE_CONCURRENCY,
    transcribe,
    onProgress,
    onChunkTranscript,
    maxAttempts = 4,
    baseDelayMs = 600,
    maxDelayMs = 8000,
    retryAfterMaxMs = 15000,
    jitterRatio = 0.25,
    sleep = (ms, sleepSignal) =>
      sleepOrThrowAbort(ms, sleepSignal, createAbortError),
    random = Math.random,
    now = Date.now,
  } = options;

  const maxConcurrency = Number.isFinite(concurrency)
    ? Math.max(1, Math.floor(concurrency))
    : DEFAULT_TRANSCRIBE_CONCURRENCY;
  const maxBufferSize = maxConcurrency * 2;
  const effectiveMaxAttempts = Math.max(1, maxAttempts);

  let lastTranscript = "";
  let overlapAnchor = "";
  let overlapAnchorTurns: ChunkTranscriptTurn[] = [];
  let recentSpeakers: PreviousSpeakerTurn[] = [];
  let completedChunks = 0;
  let emittedCount = 0;
  const knownArrayLength = Array.isArray(chunks) ? chunks.length : undefined;
  let lastReportedTotal = knownArrayLength ?? Math.max(0, estimatedTotalChunks);

  const poolAbortController = new AbortController();
  const poolSignal = poolAbortController.signal;

  let cancelled = false;
  let hasFatalError = false;
  let fatalError: unknown = undefined;
  let rateLimitCooldownUntil = 0;

  let wakeResolver: (() => void) | null = null;
  const notify = () => {
    const resolve = wakeResolver;
    wakeResolver = null;
    resolve?.();
  };
  const waitForChange = () =>
    new Promise<void>((resolve) => {
      wakeResolver = resolve;
    });

  const triggerCancel = () => {
    if (!cancelled) {
      cancelled = true;
      poolAbortController.abort(signal?.reason);
      notify();
    }
  };

  const failFatal = (err: unknown) => {
    if (!hasFatalError) {
      hasFatalError = true;
      fatalError = err;
      poolAbortController.abort(err);
      notify();
    }
  };

  const onCallerAbort = () => {
    triggerCancel();
  };
  if (signal) {
    if (signal.aborted) {
      triggerCancel();
    } else {
      signal.addEventListener("abort", onCallerAbort, { once: true });
    }
  }
  const onPoolAbort = () => {
    notify();
  };
  poolSignal.addEventListener("abort", onPoolAbort, { once: true });

  const iterator = createChunkIterator(chunks);
  let iteratorDone = false;
  let nextPullIndex = 0;
  let nextCommitIndex = 0;
  let activeCount = 0;
  let committing = false;
  let commitPromise: Promise<void> | null = null;
  const completedBuffer = new Map<number, PendingChunkCommit>();

  const drainCommits = async (): Promise<void> => {
    if (committing) return;
    committing = true;
    try {
      while (completedBuffer.has(nextCommitIndex)) {
        if (hasFatalError || cancelled || signal?.aborted) {
          if (signal?.aborted) triggerCancel();
          return;
        }
        const entry = completedBuffer.get(nextCommitIndex)!;
        completedBuffer.delete(nextCommitIndex);
        nextCommitIndex++;

        const currentChunkNumber = entry.index + 1;
        const totalChunks =
          lastReportedTotal > 0
            ? Math.max(lastReportedTotal, entry.totalChunks, currentChunkNumber)
            : entry.totalChunks;
        if (totalChunks > lastReportedTotal) {
          lastReportedTotal = totalChunks;
        }

        completedChunks++;
        const rawResult = entry.rawResult;
        const rawText = (
          typeof rawResult === "string" ? rawResult : (rawResult?.text ?? "")
        ).trim();
        const rawTurns =
          typeof rawResult === "string" || !Array.isArray(rawResult?.turns)
            ? undefined
            : rawResult.turns
                .map((turn) => ({
                  ...(typeof turn.speaker === "string" && turn.speaker.trim()
                    ? { speaker: turn.speaker.trim() }
                    : {}),
                  text: typeof turn.text === "string" ? turn.text.trim() : "",
                }))
                .filter((turn) => turn.text.length > 0);

        if (rawTurns && rawTurns.length > 0) {
          const dedupedTurns =
            entry.hasOverlap &&
            (overlapAnchorTurns.length > 0 || overlapAnchor)
              ? trimTurnOverlap(overlapAnchorTurns, rawTurns, overlapAnchor)
              : rawTurns;
          const deduped = dedupedTurns.map((t) => t.text).join(" ");
          if (deduped) {
            const fullRaw = rawText || rawTurns.map((t) => t.text).join(" ");
            lastTranscript = fullRaw;
            overlapAnchor = fullRaw;
            overlapAnchorTurns = rawTurns.slice(-MAX_PREVIOUS_SPEAKERS);
            for (const turn of dedupedTurns) {
              if (turn.speaker && SPEAKER_ID_RE.test(turn.speaker)) {
                recentSpeakers.push({
                  speaker: turn.speaker,
                  text: turn.text.slice(0, 180),
                });
              }
            }
            if (recentSpeakers.length > MAX_PREVIOUS_SPEAKERS) {
              recentSpeakers = recentSpeakers.slice(-MAX_PREVIOUS_SPEAKERS);
            }
            emittedCount++;
            await onChunkTranscript?.({
              text: deduped,
              turns: dedupedTurns,
              offsetMs: entry.offsetMs,
              chunkIndex: currentChunkNumber,
              totalChunks,
            });
          } else {
            overlapAnchor = "";
            overlapAnchorTurns = [];
          }
        } else if (!rawText) {
          // Silence invalidates boundary overlap with subsequent speech windows.
          overlapAnchor = "";
          overlapAnchorTurns = [];
        } else {
          const deduped =
            entry.hasOverlap && overlapAnchor
              ? trimOverlap(overlapAnchor, rawText)
              : rawText;
          overlapAnchorTurns = [];
          if (deduped) {
            lastTranscript = rawText;
            overlapAnchor = rawText;
            emittedCount++;
            await onChunkTranscript?.({
              text: deduped,
              offsetMs: entry.offsetMs,
              chunkIndex: currentChunkNumber,
              totalChunks,
            });
          } else {
            overlapAnchor = "";
          }
        }

        if (hasFatalError || cancelled || signal?.aborted) {
          if (signal?.aborted) triggerCancel();
          return;
        }

        onProgress?.({
          completedChunks,
          currentChunk: currentChunkNumber,
          totalChunks,
        });
        notify();
      }
    } catch (err) {
      failFatal(err);
    } finally {
      committing = false;
      notify();
    }
  };

  const launchWorker = (
    chunkIndex: number,
    chunk: MediaPcmChunk,
    totalChunks: number,
  ) => {
    activeCount++;
    // Encode immediately so the worker does not retain the raw PCM buffer while in flight.
    const audioBase64 = wavBase64([chunk.pcm], sampleRate);
    const offsetMs = chunk.offsetMs;
    const hasOverlap = chunk.hasOverlap;

    const run = async () => {
      let rawResult: TranscribeChunkResponse | undefined;
      let lastError: unknown;
      let waitedCooldownUntil = 0;

      for (let attempt = 0; attempt < effectiveMaxAttempts; attempt++) {
        if (hasFatalError || cancelled || signal?.aborted) {
          if (signal?.aborted) triggerCancel();
          return;
        }

        if (rateLimitCooldownUntil > waitedCooldownUntil) {
          const remaining = rateLimitCooldownUntil - now();
          waitedCooldownUntil = rateLimitCooldownUntil;
          if (remaining > 0) {
            try {
              await sleep(remaining, poolSignal);
            } catch (sleepErr) {
              if (hasFatalError) return;
              if (signal?.aborted || (!signal && isAbortError(sleepErr))) {
                triggerCancel();
                return;
              }
              failFatal(sleepErr);
              return;
            }
            if (hasFatalError || cancelled || signal?.aborted) {
              if (signal?.aborted) triggerCancel();
              return;
            }
          }
        }

        const previousTranscript = lastTranscript
          ? formatPreviousTranscript(lastTranscript)
          : undefined;
        const validRecentSpeakers = recentSpeakers.filter((item) =>
          SPEAKER_ID_RE.test(item.speaker),
        );
        const previousSpeakers =
          validRecentSpeakers.length > 0
            ? validRecentSpeakers.slice(-MAX_PREVIOUS_SPEAKERS)
            : undefined;

        try {
          rawResult = await transcribe(
            audioBase64,
            previousTranscript,
            poolSignal,
            previousSpeakers,
          );
          if (
            waitedCooldownUntil > 0 &&
            rateLimitCooldownUntil <= waitedCooldownUntil
          ) {
            rateLimitCooldownUntil = 0;
          }
          lastError = undefined;
          break;
        } catch (err) {
          if (hasFatalError) return;
          if (signal?.aborted || (!signal && isAbortError(err))) {
            triggerCancel();
            return;
          }
          lastError = err;
          if (
            !isRetryableImportChunkError(err) ||
            attempt + 1 >= effectiveMaxAttempts
          ) {
            failFatal(err);
            return;
          }
          const retryingCurrentChunk = Math.min(
            lastReportedTotal > 0
              ? lastReportedTotal
              : Math.max(completedChunks + 1, chunkIndex + 1),
            completedChunks + 1,
          );
          onProgress?.({
            completedChunks,
            currentChunk: retryingCurrentChunk,
            totalChunks: lastReportedTotal,
            retrying: true,
          });
          const backoff = computeBackoffDelay(attempt, {
            baseDelayMs,
            maxDelayMs,
            jitterRatio,
            random,
          });
          const status = (err as { status?: number } | null | undefined)
            ?.status;
          const retryAfterMs =
            status === 429 ? parseRetryAfterMs(err, now()) : undefined;
          const clampedRetryAfterMs =
            retryAfterMs !== undefined
              ? Math.min(retryAfterMaxMs, retryAfterMs)
              : undefined;
          if (clampedRetryAfterMs !== undefined && clampedRetryAfterMs > 0) {
            const candidateUntil = now() + clampedRetryAfterMs;
            if (candidateUntil > rateLimitCooldownUntil) {
              rateLimitCooldownUntil = candidateUntil;
            }
            waitedCooldownUntil = Math.max(waitedCooldownUntil, candidateUntil);
          }
          const delay =
            clampedRetryAfterMs !== undefined
              ? Math.max(backoff, clampedRetryAfterMs)
              : backoff;
          try {
            await sleep(delay, poolSignal);
          } catch (sleepErr) {
            if (hasFatalError) return;
            if (signal?.aborted || (!signal && isAbortError(sleepErr))) {
              triggerCancel();
              return;
            }
            failFatal(sleepErr);
            return;
          }
        }
      }

      if (hasFatalError || cancelled || signal?.aborted) {
        if (signal?.aborted) triggerCancel();
        return;
      }

      if (lastError !== undefined) {
        failFatal(lastError);
        return;
      }

      completedBuffer.set(chunkIndex, {
        index: chunkIndex,
        offsetMs,
        hasOverlap,
        totalChunks,
        rawResult,
      });

      if (!committing && completedBuffer.has(nextCommitIndex)) {
        commitPromise = drainCommits();
      }
    };

    void run().finally(() => {
      activeCount--;
      notify();
    });
  };

  try {
    while (true) {
      if (hasFatalError) {
        break;
      }
      if (cancelled || signal?.aborted) {
        triggerCancel();
        break;
      }

      if (!committing && completedBuffer.has(nextCommitIndex)) {
        commitPromise = drainCommits();
      }

      if (
        iteratorDone &&
        activeCount === 0 &&
        !committing &&
        !completedBuffer.has(nextCommitIndex)
      ) {
        break;
      }

      const canPull =
        !iteratorDone &&
        activeCount < maxConcurrency &&
        completedBuffer.size < maxBufferSize &&
        (maxConcurrency > 1 || !committing);

      if (canPull) {
        let nextResult: IteratorResult<MediaPcmChunk>;
        try {
          const waited = await waitWithAbort(iterator.next(), poolSignal);
          if (waited.aborted) {
            if (hasFatalError) break;
            triggerCancel();
            break;
          }
          nextResult = waited.value;
        } catch (iterErr) {
          if (hasFatalError) break;
          if (signal?.aborted || (!signal && isAbortError(iterErr))) {
            triggerCancel();
            break;
          }
          failFatal(iterErr);
          break;
        }

        if (hasFatalError) break;
        if (cancelled || signal?.aborted) {
          triggerCancel();
          break;
        }

        if (nextResult.done) {
          iteratorDone = true;
          continue;
        }

        const chunk = nextResult.value;
        const chunkIndex = nextPullIndex++;
        const currentChunkNumber = chunkIndex + 1;
        const chunkTotalHint =
          knownArrayLength !== undefined
            ? knownArrayLength
            : Math.max(chunk.total || 0, estimatedTotalChunks || 0);
        const totalChunks =
          chunkTotalHint > 0
            ? Math.max(chunkTotalHint, currentChunkNumber, lastReportedTotal)
            : lastReportedTotal;
        lastReportedTotal = totalChunks;

        if (maxConcurrency === 1 || chunkIndex === 0) {
          onProgress?.({
            completedChunks,
            currentChunk:
              maxConcurrency === 1 ? currentChunkNumber : completedChunks + 1,
            totalChunks,
          });
        }

        launchWorker(chunkIndex, chunk, totalChunks);
        continue;
      }

      await waitForChange();
    }
  } finally {
    if (signal) {
      signal.removeEventListener("abort", onCallerAbort);
    }
    poolSignal.removeEventListener("abort", onPoolAbort);
    if (hasFatalError || cancelled || signal?.aborted) {
      poolAbortController.abort(hasFatalError ? fatalError : signal?.reason);
    }
    if (!iteratorDone && iterator.return) {
      try {
        await iterator.return();
      } catch {
        // Preserve primary error/cancellation result on iterator cleanup.
      }
    }
    if (commitPromise) {
      await commitPromise.catch(() => {});
    }
  }

  if (hasFatalError) {
    throw fatalError;
  }

  if (cancelled || signal?.aborted) {
    return {
      completedChunks,
      totalChunks: lastReportedTotal,
      emittedCount,
      cancelled: true,
    };
  }

  const finalTotalChunks =
    knownArrayLength !== undefined ? knownArrayLength : completedChunks;

  return {
    completedChunks,
    totalChunks: finalTotalChunks,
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
  previousSpeakers?: PreviousSpeakerTurn[];
  diarize?: boolean;
  customVocabulary?: string;
  signal?: AbortSignal;
};

export async function transcribeGeminiChunk(
  params: TranscribeGeminiChunkParams,
): Promise<string> {
  const customVocabulary = params.customVocabulary?.trim();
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
      ...(customVocabulary ? { customVocabulary } : {}),
    }),
  });
  return result.text;
}

export async function transcribeGeminiChunkDiarized(
  params: TranscribeGeminiChunkParams,
): Promise<TranscribeChunkResponse> {
  const customVocabulary = params.customVocabulary?.trim();
  const result = await api<{ text: string; turns?: ChunkTranscriptTurn[] }>(
    "/api/gemini/transcribe",
    {
      method: "POST",
      signal: params.signal,
      headers: params.geminiKey ? { "x-gemini-key": params.geminiKey } : {},
      body: JSON.stringify({
        audio: params.audio,
        model: params.model,
        classroomId: params.classroomId,
        diarize: true,
        ...(params.previousTranscript
          ? { previousTranscript: params.previousTranscript }
          : {}),
        ...(params.previousSpeakers?.length
          ? { previousSpeakers: params.previousSpeakers }
          : {}),
        ...(customVocabulary ? { customVocabulary } : {}),
      }),
    },
  );
  if (Array.isArray(result.turns) && result.turns.length > 0) {
    return result;
  }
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
  diarize?: boolean;
  customVocabulary?: string;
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
  file: Pick<File, "arrayBuffer" | "name" | "size" | "type"> &
    Partial<Pick<File, "slice">>;
  signal: AbortSignal;
  onProgress: (event: ImportProgressEvent) => void;
  setup: (context: {
    decoded?: DecodedMediaPcm;
    chunks?: readonly MediaPcmChunk[];
    getDurationSeconds: () => number | undefined;
    getProgressState: () => {
      completedChunks: number;
      currentChunk: number;
      totalChunks: number;
      transcribingDone: boolean;
    };
    emitChunkProgress: (chunkIndex: number, totalChunks: number) => void;
  }) => Promise<ChunkedMediaImportSession> | ChunkedMediaImportSession;
  decode?: typeof decodeAndResampleMedia;
  slice?: typeof slicePcmIntoChunks;
  openStream?: typeof openMediaChunkStream;
  primeStream?: typeof primeMediaChunkStream;
  transcribeChunks?: typeof transcribeMediaChunks;
  transcribeChunk?: (
    params: TranscribeGeminiChunkParams,
  ) => Promise<TranscribeChunkResponse>;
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
    decode,
    slice,
    openStream = openMediaChunkStream,
    primeStream = primeMediaChunkStream,
    transcribeChunks = transcribeMediaChunks,
    transcribeChunk = transcribeGeminiChunk,
  } = options;

  let decoded: DecodedMediaPcm | undefined;
  let chunksArray: MediaPcmChunk[] | undefined;
  let mediaStream: MediaChunkStream | null = null;
  let session: ChunkedMediaImportSession | undefined;
  let completedChunks = 0;
  let currentChunk = 0;
  let totalChunks = 0;
  let transcribingDone = false;
  let terminalError: unknown = null;
  let completedResult: ImportRunResult | undefined;

  const getDurationSeconds = (): number | undefined =>
    decoded ? decoded.durationSeconds : mediaStream?.getDecodedDurationSeconds();

  const emit = (
    phase: ImportPhase,
    counts: ImportCounts,
    extra: Partial<ImportProgressEvent> = {},
  ) => {
    const durationSeconds = getDurationSeconds();
    onProgress({
      phase,
      ...(durationSeconds !== undefined ? { durationSeconds } : {}),
      completedChunks,
      currentChunk,
      totalChunks,
      ...(session ? { classroomId: session.classroomId } : {}),
      ...counts,
      preview: session?.getPreview?.(),
      ...extra,
    });
  };

  try {
    onProgress({
      phase: "decoding",
      completedChunks: 0,
      currentChunk: 0,
      totalChunks: 0,
      ...EMPTY_IMPORT_COUNTS,
    });

    let chunksInput: readonly MediaPcmChunk[] | AsyncIterable<MediaPcmChunk>;
    let sampleRate: number;

    if (decode || slice) {
      const decodeFn = decode ?? decodeAndResampleMedia;
      const sliceFn = slice ?? slicePcmIntoChunks;
      decoded = await decodeFn(file, { signal });
      chunksArray = sliceFn(decoded.pcm, { sampleRate: decoded.sampleRate });
      if (signal.aborted) {
        return {
          classroomId: null,
          phase: "cancelled",
          ...EMPTY_IMPORT_COUNTS,
          cancelled: true,
        };
      }
      if (chunksArray.length === 0) {
        throw new Error(
          "未在所选文件中解码出有效音频，请检查文件是否损坏或包含音轨。",
        );
      }
      chunksInput = chunksArray;
      sampleRate = decoded.sampleRate;
      totalChunks = chunksArray.length;
    } else {
      mediaStream = await openStream(file as File, { signal });
      const primed = await primeStream(mediaStream);
      if (signal.aborted) {
        return {
          classroomId: null,
          phase: "cancelled",
          ...EMPTY_IMPORT_COUNTS,
          cancelled: true,
        };
      }
      if (!primed.hasChunks) {
        throw new Error(
          "未在所选文件中解码出有效音频，请检查文件是否损坏或包含音轨。",
        );
      }
      chunksInput = primed.chunks;
      sampleRate = mediaStream.sampleRate;
      totalChunks = primed.estimatedTotalChunks;
    }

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
      chunks: chunksArray,
      getDurationSeconds,
      getProgressState: () => ({
        completedChunks,
        currentChunk,
        totalChunks,
        transcribingDone,
      }),
      emitChunkProgress: (chunkIndex, reportedTotalChunks) => {
        if (!session) return;
        if (reportedTotalChunks > totalChunks) {
          totalChunks = reportedTotalChunks;
        }
        emit("transcribing", session.getCounts(), {
          completedChunks: chunkIndex,
          currentChunk: chunkIndex,
          totalChunks: reportedTotalChunks,
        });
      },
    });

    const activeSession = session;
    const summary = await transcribeChunks({
      chunks: chunksInput,
      estimatedTotalChunks: totalChunks,
      sampleRate,
      signal,
      transcribe: (audio, previousTranscript, reqSignal, previousSpeakers) => {
        const cfg =
          typeof activeSession.transcribeConfig === "function"
            ? activeSession.transcribeConfig()
            : activeSession.transcribeConfig;
        if (cfg.diarize && !options.transcribeChunk) {
          return transcribeGeminiChunkDiarized({
            audio,
            model: cfg.chunkModel,
            classroomId: activeSession.classroomId,
            geminiKey: cfg.geminiKey,
            previousTranscript,
            previousSpeakers,
            diarize: true,
            customVocabulary: cfg.customVocabulary,
            signal: reqSignal,
          });
        }
        return transcribeChunk({
          audio,
          model: cfg.chunkModel,
          classroomId: activeSession.classroomId,
          geminiKey: cfg.geminiKey,
          previousTranscript,
          ...(cfg.diarize ? { diarize: true, previousSpeakers } : {}),
          customVocabulary: cfg.customVocabulary,
          signal: reqSignal,
        });
      },
      onProgress: (info) => {
        completedChunks = info.completedChunks;
        currentChunk = info.currentChunk;
        if (info.totalChunks > totalChunks) {
          totalChunks = info.totalChunks;
        }
        emit("transcribing", activeSession.getCounts(), {
          totalChunks: info.totalChunks,
          retrying: info.retrying,
        });
      },
      onChunkTranscript: (result) => activeSession.onChunkTranscript(result),
    });

    transcribingDone = true;
    if (summary.totalChunks > 0) {
      totalChunks = summary.totalChunks;
    }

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
    if (signal.aborted) {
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
    session?.disposeTranslator();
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
    await mediaStream?.close();
    await session?.cleanup?.();
  }

  if (terminalError !== null) {
    throw terminalError;
  }
  return completedResult!;
}
