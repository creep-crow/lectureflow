import { createAbortError, isAbortError } from "./abortable-sleep";
import {
  demuxWavMonoFloat32Stream,
  openStreamingPacketDemuxer,
  parseWavHeader,
  resolveWavPcmFormat,
  type DemuxedAudioConfig,
  type SliceableMediaFile,
} from "./media-demuxer";
import {
  BoundedPcmChunker,
  STREAM_CHUNK_SECONDS,
  STREAM_OVERLAP_SECONDS,
  STREAM_SAMPLE_RATE,
  StreamingResampler,
  extractMonoFromAudioData,
  type AudioDataLike,
  type StreamMediaPcmChunk,
} from "./media-stream-processor";

export type EncodedAudioChunkInitLike = {
  type: "key" | "delta";
  timestamp: number;
  duration?: number;
  data: ArrayBuffer | ArrayBufferView;
};

export type AudioDecoderConfigLike = {
  codec: string;
  sampleRate: number;
  numberOfChannels: number;
  description?: ArrayBuffer | ArrayBufferView;
};

export type AudioDecoderLike = {
  readonly state: string;
  readonly decodeQueueSize?: number;
  configure: (config: AudioDecoderConfigLike) => void;
  decode: (chunk: unknown) => void;
  flush: () => Promise<void>;
  close: () => void;
  addEventListener?: (
    type: string,
    listener: () => void,
    options?: { once?: boolean },
  ) => void;
  removeEventListener?: (type: string, listener: () => void) => void;
  ondequeue?: (() => void) | null;
};

export type AudioDecoderCtorLike = {
  new (init: {
    output: (frame: AudioDataLike) => void;
    error: (err: unknown) => void;
  }): AudioDecoderLike;
  isConfigSupported?: (
    config: AudioDecoderConfigLike,
  ) => Promise<{ supported?: boolean }>;
};

export type EncodedAudioChunkCtorLike = new (
  init: EncodedAudioChunkInitLike,
) => unknown;

export class WebCodecsUnsupportedError extends Error {
  constructor(message = "WebCodecs streaming decode unavailable for this file.") {
    super(message);
    this.name = "WebCodecsUnsupportedError";
  }
}

export type StreamingDecodeOptions = {
  signal?: AbortSignal;
  targetSampleRate?: number;
  chunkSeconds?: number;
  overlapSeconds?: number;
  maxChunkBytes?: number;
  estimatedTotalChunks?: number;
  maxDurationSeconds?: number;
  formatDuration?: (seconds: number) => string;
  AudioDecoderCtor?: AudioDecoderCtorLike;
  EncodedAudioChunkCtor?: EncodedAudioChunkCtorLike;
};

const IMPORT_ABORT_MESSAGE = "已取消导入。";

function getErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message) return err.message;
  if (
    typeof err === "object" &&
    err !== null &&
    "message" in err &&
    typeof (err as { message?: unknown }).message === "string" &&
    (err as { message: string }).message
  ) {
    return (err as { message: string }).message;
  }
  return fallback;
}

/**
 * Streams bounded independent MediaPcmChunk windows directly from a media file
 * using either direct slice-based WAV PCM streaming or WebCodecs AudioDecoder.
 *
 * Guarantees:
 * - Every AudioData frame is closed in a `finally` block.
 * - AudioDecoder is closed on completion, error, or AbortSignal cancellation.
 * - Pull-based: never decodes far ahead of the consumer, keeping peak PCM
 *   memory strictly bounded to O(18s chunk).
 * - Throws WebCodecsUnsupportedError BEFORE emitting any chunk if the runtime
 *   lacks WebCodecs or the container/codec is unsupported, allowing callers to
 *   fall back to the guarded Web Audio path.
 */
export async function* runStreamingDecode(
  file: SliceableMediaFile,
  options: StreamingDecodeOptions = {},
): AsyncGenerator<StreamMediaPcmChunk> {
  const {
    signal,
    targetSampleRate = STREAM_SAMPLE_RATE,
    chunkSeconds = STREAM_CHUNK_SECONDS,
    overlapSeconds = STREAM_OVERLAP_SECONDS,
    maxChunkBytes,
    estimatedTotalChunks = 0,
    maxDurationSeconds,
    formatDuration,
  } = options;

  if (signal?.aborted) throw createAbortError(IMPORT_ABORT_MESSAGE);

  const chunker = new BoundedPcmChunker({
    sampleRate: targetSampleRate,
    chunkSeconds,
    overlapSeconds,
    maxChunkBytes,
    estimatedTotalChunks,
    maxDurationSeconds,
    formatDuration,
  });

  // Fast path: WAV PCM can be streamed directly via file.slice() without WebCodecs!
  const wavHeader = await parseWavHeader(file);
  if (wavHeader) {
    const wavPcmFormat = resolveWavPcmFormat(wavHeader);
    if (
      (wavPcmFormat === 1 &&
        (wavHeader.bitsPerSample === 8 ||
          wavHeader.bitsPerSample === 16 ||
          wavHeader.bitsPerSample === 24 ||
          wavHeader.bitsPerSample === 32)) ||
      (wavPcmFormat === 3 && wavHeader.bitsPerSample === 32)
    ) {
      const resampler = new StreamingResampler(
        wavHeader.sampleRate,
        targetSampleRate,
      );
      for await (const monoFrame of demuxWavMonoFloat32Stream(
        file,
        wavHeader,
        signal,
      )) {
        if (signal?.aborted) throw createAbortError(IMPORT_ABORT_MESSAGE);
        const resampled = resampler.process(monoFrame);
        const ready = chunker.pushFloat32(resampled);
        for (const chunk of ready) {
          if (signal?.aborted) throw createAbortError(IMPORT_ABORT_MESSAGE);
          yield chunk;
        }
      }
      if (signal?.aborted) throw createAbortError(IMPORT_ABORT_MESSAGE);
      const tailResampled = resampler.flush();
      for (const chunk of chunker.pushFloat32(tailResampled)) {
        yield chunk;
      }
      const last = chunker.flush();
      if (last) yield last;
      return;
    }
  }

  // WebCodecs AudioDecoder path for compressed containers (.mp3, .m4a, .mp4, .flac, .ogg, .webm)
  const globalWebCodecs = globalThis as unknown as {
    AudioDecoder?: AudioDecoderCtorLike;
    EncodedAudioChunk?: EncodedAudioChunkCtorLike;
  };
  const DecoderCtor = options.AudioDecoderCtor ?? globalWebCodecs.AudioDecoder;
  const ChunkCtor =
    options.EncodedAudioChunkCtor ?? globalWebCodecs.EncodedAudioChunk;

  if (!DecoderCtor || !ChunkCtor) {
    throw new WebCodecsUnsupportedError("WebCodecs AudioDecoder is unavailable.");
  }

  const demuxer = await openStreamingPacketDemuxer(file);
  if (!demuxer) {
    throw new WebCodecsUnsupportedError("Container is not supported by streaming demuxer.");
  }

  const decoderConfig: AudioDecoderConfigLike = {
    codec: demuxer.config.codec,
    sampleRate: demuxer.config.sampleRate,
    numberOfChannels: demuxer.config.numberOfChannels,
    ...(demuxer.config.description
      ? { description: demuxer.config.description }
      : {}),
  };

  if (typeof DecoderCtor.isConfigSupported === "function") {
    try {
      const support = await DecoderCtor.isConfigSupported(decoderConfig);
      if (!support?.supported) {
        throw new WebCodecsUnsupportedError(
          `AudioDecoder does not support codec ${demuxer.config.codec}.`,
        );
      }
    } catch (err) {
      if (err instanceof WebCodecsUnsupportedError) throw err;
      throw new WebCodecsUnsupportedError(
        `AudioDecoder config check failed for ${demuxer.config.codec}.`,
      );
    }
  }

  let resampler: StreamingResampler | null = null;
  const readyChunks: StreamMediaPcmChunk[] = [];
  let decodeError: unknown = null;
  let emittedAnyChunk = false;
  let wakeQueueWaiter: (() => void) | null = null;

  const notifyQueueWaiter = () => {
    const wake = wakeQueueWaiter;
    wakeQueueWaiter = null;
    wake?.();
  };

  const decoder = new DecoderCtor({
    output(frame: AudioDataLike) {
      try {
        if (signal?.aborted || decodeError) return;
        const mono = extractMonoFromAudioData(frame);
        if (mono.length === 0) return;
        const frameRate = frame.sampleRate || demuxer.config.sampleRate;
        if (!resampler || resampler.sourceSampleRate !== frameRate) {
          resampler = new StreamingResampler(frameRate, targetSampleRate);
        }
        const resampled = resampler.process(mono);
        const produced = chunker.pushFloat32(resampled);
        for (const c of produced) {
          readyChunks.push(c);
        }
      } catch (err) {
        if (!decodeError) decodeError = err;
      } finally {
        try {
          frame.close();
        } catch {
          // Ignore close errors on already-closed AudioData.
        }
        notifyQueueWaiter();
      }
    },
    error(err: unknown) {
      if (!decodeError) decodeError = err;
      notifyQueueWaiter();
    },
  });

  const onAbort = () => {
    try {
      if (decoder.state !== "closed") {
        decoder.close();
      }
    } catch {
      // Ignore close errors during abort.
    }
    notifyQueueWaiter();
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  const MAX_QUEUE_PACKETS = 16;

  const waitForQueueProgress = (): Promise<void> =>
    new Promise<void>((resolve) => {
      if (
        signal?.aborted ||
        decodeError ||
        decoder.state === "closed" ||
        typeof decoder.decodeQueueSize !== "number" ||
        decoder.decodeQueueSize < MAX_QUEUE_PACKETS
      ) {
        resolve();
        return;
      }

      let settled = false;
      let fallbackTimer: ReturnType<typeof setTimeout> | null = null;
      const hasEventTarget = typeof decoder.addEventListener === "function";
      const hasOnDequeue = !hasEventTarget && "ondequeue" in decoder;
      const prevOnDequeue = hasOnDequeue ? decoder.ondequeue : undefined;

      const cleanup = () => {
        if (settled) return;
        settled = true;
        if (wakeQueueWaiter === onWake) {
          wakeQueueWaiter = null;
        }
        if (hasEventTarget) {
          decoder.removeEventListener?.("dequeue", onWake);
        } else if (hasOnDequeue && decoder.ondequeue === onDequeueHandler) {
          decoder.ondequeue = prevOnDequeue ?? null;
        }
        if (fallbackTimer !== null) {
          clearTimeout(fallbackTimer);
          fallbackTimer = null;
        }
        resolve();
      };

      const onWake = () => {
        cleanup();
      };

      const onDequeueHandler = () => {
        try {
          prevOnDequeue?.();
        } finally {
          cleanup();
        }
      };

      wakeQueueWaiter = onWake;
      if (hasEventTarget) {
        decoder.addEventListener!("dequeue", onWake, { once: true });
      } else if (hasOnDequeue) {
        decoder.ondequeue = onDequeueHandler;
      } else {
        fallbackTimer = setTimeout(onWake, 0);
      }
    });

  try {
    try {
      decoder.configure(decoderConfig);
    } catch {
      throw new WebCodecsUnsupportedError(
        `AudioDecoder.configure failed for ${demuxer.config.codec}.`,
      );
    }

    const packetStream = demuxer.packets(signal);

    for await (const packet of packetStream) {
      if (signal?.aborted) throw createAbortError(IMPORT_ABORT_MESSAGE);
      if (decodeError) throw decodeError;

      const encoded = new ChunkCtor({
        type: packet.keyframe ? "key" : "delta",
        timestamp: packet.timestampUs,
        ...(packet.durationUs !== undefined ? { duration: packet.durationUs } : {}),
        data: packet.data,
      });
      decoder.decode(encoded);

      // Apply backpressure via dequeue events without resetting codec state via mid-stream flush().
      if (
        typeof decoder.decodeQueueSize === "number" &&
        decoder.decodeQueueSize >= MAX_QUEUE_PACKETS
      ) {
        while (
          typeof decoder.decodeQueueSize === "number" &&
          decoder.decodeQueueSize >= MAX_QUEUE_PACKETS
        ) {
          if (signal?.aborted) throw createAbortError(IMPORT_ABORT_MESSAGE);
          if (decodeError) throw decodeError;
          if (decoder.state === "closed") break;
          await waitForQueueProgress();
        }
      } else if (readyChunks.length === 0) {
        // Yield to microtask/event loop so decoder callbacks can run.
        await Promise.resolve();
      }

      if (decodeError) throw decodeError;
      while (readyChunks.length > 0) {
        if (signal?.aborted) throw createAbortError(IMPORT_ABORT_MESSAGE);
        const nextChunk = readyChunks.shift()!;
        emittedAnyChunk = true;
        yield nextChunk;
      }
    }

    if (signal?.aborted) throw createAbortError(IMPORT_ABORT_MESSAGE);
    if (decodeError) throw decodeError;

    if (decoder.state !== "closed") {
      await decoder.flush();
    }
    if (decodeError) throw decodeError;
    if (signal?.aborted) throw createAbortError(IMPORT_ABORT_MESSAGE);

    while (readyChunks.length > 0) {
      const nextChunk = readyChunks.shift()!;
      emittedAnyChunk = true;
      yield nextChunk;
    }

    if (resampler) {
      const tail = (resampler as StreamingResampler).flush();
      for (const c of chunker.pushFloat32(tail)) {
        emittedAnyChunk = true;
        yield c;
      }
    }
    const finalChunk = chunker.flush();
    if (finalChunk) {
      emittedAnyChunk = true;
      yield finalChunk;
    }
    if (!emittedAnyChunk) {
      throw new WebCodecsUnsupportedError(
        "WebCodecs streaming decode produced no audio frames.",
      );
    }
  } catch (err) {
    if (signal?.aborted) {
      throw createAbortError(IMPORT_ABORT_MESSAGE);
    }
    const effectiveError = decodeError ?? err;
    if (
      !emittedAnyChunk &&
      !(effectiveError instanceof WebCodecsUnsupportedError) &&
      !(effectiveError instanceof Error && effectiveError.message.includes("上限"))
    ) {
      // Allow fallback to Web Audio if WebCodecs failed before emitting any chunk
      throw new WebCodecsUnsupportedError(
        getErrorMessage(effectiveError, "WebCodecs decode failed."),
      );
    }
    if (emittedAnyChunk && isAbortError(effectiveError)) {
      throw new Error(
        getErrorMessage(effectiveError, "WebCodecs decode failed."),
      );
    }
    throw effectiveError;
  } finally {
    signal?.removeEventListener("abort", onAbort);
    try {
      if (decoder.state !== "closed") {
        decoder.close();
      }
    } catch {
      // Ignore close errors.
    }
  }
}

export type { DemuxedAudioConfig };
