import { MAX_JOB_PCM_BYTES } from "./gemini-chunks";

export const STREAM_SAMPLE_RATE = 16000;
export const STREAM_BYTES_PER_SAMPLE = 2;
export const STREAM_CHUNK_SECONDS = 18;
export const STREAM_OVERLAP_SECONDS = 1;

export type StreamMediaPcmChunk = {
  index: number;
  total: number;
  startSample: number;
  endSample: number;
  offsetMs: number;
  hasOverlap: boolean;
  pcm: Uint8Array;
};

export type ChunkWindowConfig = {
  sampleRate?: number;
  chunkSeconds?: number;
  overlapSeconds?: number;
  maxChunkBytes?: number;
};

export type ResolvedChunkWindow = {
  sampleRate: number;
  windowSamples: number;
  overlapSamples: number;
  stepSamples: number;
};

export function resolveChunkWindow(
  options: ChunkWindowConfig = {},
): ResolvedChunkWindow {
  const sampleRate = options.sampleRate ?? STREAM_SAMPLE_RATE;
  const maxChunkBytes = Math.min(
    MAX_JOB_PCM_BYTES,
    options.maxChunkBytes ?? MAX_JOB_PCM_BYTES,
  );
  const maxChunkSamples = Math.floor(maxChunkBytes / STREAM_BYTES_PER_SAMPLE);
  const requestedWindowSamples = Math.round(
    (options.chunkSeconds ?? STREAM_CHUNK_SECONDS) * sampleRate,
  );
  const windowSamples = Math.max(
    1,
    Math.min(requestedWindowSamples, maxChunkSamples),
  );
  const requestedOverlapSamples = Math.round(
    (options.overlapSeconds ?? STREAM_OVERLAP_SECONDS) * sampleRate,
  );
  const overlapSamples = Math.max(
    0,
    Math.min(requestedOverlapSamples, Math.floor(windowSamples / 2)),
  );
  const stepSamples = Math.max(1, windowSamples - overlapSamples);
  return {
    sampleRate,
    windowSamples,
    overlapSamples,
    stepSamples,
  };
}

export function estimateChunkCount(
  durationSeconds: number,
  options: ChunkWindowConfig = {},
): number {
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) return 0;
  const { sampleRate, windowSamples, overlapSamples, stepSamples } =
    resolveChunkWindow(options);
  const totalSamples = Math.max(1, Math.ceil(durationSeconds * sampleRate));
  if (totalSamples <= windowSamples) return 1;
  let count = 1;
  let startSample = stepSamples;
  while (startSample < totalSamples) {
    const endSample = Math.min(totalSamples, startSample + windowSamples);
    if (endSample - startSample <= overlapSamples) break;
    count++;
    if (endSample >= totalSamples) break;
    startSample += stepSamples;
  }
  return count;
}

export function float32SampleToInt16(sample: number): number {
  const clamped = Number.isFinite(sample)
    ? Math.max(-1, Math.min(1, sample))
    : 0;
  return clamped < 0
    ? Math.round(clamped * 0x8000)
    : Math.round(clamped * 0x7fff);
}

export function float32ToInt16PcmBytes(samples: Float32Array): Uint8Array {
  const buffer = new ArrayBuffer(samples.length * STREAM_BYTES_PER_SAMPLE);
  const view = new DataView(buffer);
  for (let i = 0; i < samples.length; i++) {
    view.setInt16(i * 2, float32SampleToInt16(samples[i]), true);
  }
  return new Uint8Array(buffer);
}

export type AudioDataLike = {
  readonly format?: string | null;
  readonly sampleRate: number;
  readonly numberOfFrames: number;
  readonly numberOfChannels: number;
  readonly timestamp?: number;
  allocationSize?: (options: { planeIndex: number; format?: string }) => number;
  copyTo: (
    destination: ArrayBuffer | ArrayBufferView,
    options: { planeIndex: number; format?: string },
  ) => void;
  close: () => void;
};

/**
 * Extracts mono Float32 samples from a WebCodecs AudioData frame without
 * retaining references to the underlying frame. Always closes nothing itself
 * (callers must close frames in a finally block).
 */
export function extractMonoFromAudioData(frame: AudioDataLike): Float32Array {
  const frameCount = frame.numberOfFrames;
  const channels = Math.max(1, frame.numberOfChannels);
  if (frameCount <= 0) return new Float32Array(0);

  const fmt = frame.format ?? "f32-planar";
  const mono = new Float32Array(frameCount);

  if (fmt === "f32-planar") {
    const plane = new Float32Array(frameCount);
    const inv = 1 / channels;
    for (let ch = 0; ch < channels; ch++) {
      frame.copyTo(plane, { planeIndex: ch, format: "f32-planar" });
      if (ch === 0) {
        for (let i = 0; i < frameCount; i++) mono[i] = plane[i] * inv;
      } else {
        for (let i = 0; i < frameCount; i++) mono[i] += plane[i] * inv;
      }
    }
    return mono;
  }

  if (fmt === "f32") {
    const interleaved = new Float32Array(frameCount * channels);
    frame.copyTo(interleaved, { planeIndex: 0, format: "f32" });
    const inv = 1 / channels;
    for (let i = 0; i < frameCount; i++) {
      let sum = 0;
      const base = i * channels;
      for (let ch = 0; ch < channels; ch++) sum += interleaved[base + ch];
      mono[i] = sum * inv;
    }
    return mono;
  }

  if (fmt === "s16-planar") {
    const plane = new Int16Array(frameCount);
    const scale = 1 / (32768 * channels);
    for (let ch = 0; ch < channels; ch++) {
      frame.copyTo(plane, { planeIndex: ch, format: "s16-planar" });
      for (let i = 0; i < frameCount; i++) mono[i] += plane[i] * scale;
    }
    return mono;
  }

  if (fmt === "s16") {
    const interleaved = new Int16Array(frameCount * channels);
    frame.copyTo(interleaved, { planeIndex: 0, format: "s16" });
    const scale = 1 / (32768 * channels);
    for (let i = 0; i < frameCount; i++) {
      let sum = 0;
      const base = i * channels;
      for (let ch = 0; ch < channels; ch++) sum += interleaved[base + ch];
      mono[i] = sum * scale;
    }
    return mono;
  }

  if (fmt === "s32-planar") {
    const plane = new Int32Array(frameCount);
    const scale = 1 / (2147483648 * channels);
    for (let ch = 0; ch < channels; ch++) {
      frame.copyTo(plane, { planeIndex: ch, format: "s32-planar" });
      for (let i = 0; i < frameCount; i++) mono[i] += plane[i] * scale;
    }
    return mono;
  }

  if (fmt === "s32") {
    const interleaved = new Int32Array(frameCount * channels);
    frame.copyTo(interleaved, { planeIndex: 0, format: "s32" });
    const scale = 1 / (2147483648 * channels);
    for (let i = 0; i < frameCount; i++) {
      let sum = 0;
      const base = i * channels;
      for (let ch = 0; ch < channels; ch++) sum += interleaved[base + ch];
      mono[i] = sum * scale;
    }
    return mono;
  }

  if (fmt === "u8-planar") {
    const plane = new Uint8Array(frameCount);
    const scale = 1 / (128 * channels);
    for (let ch = 0; ch < channels; ch++) {
      frame.copyTo(plane, { planeIndex: ch, format: "u8-planar" });
      for (let i = 0; i < frameCount; i++) mono[i] += (plane[i] - 128) * scale;
    }
    return mono;
  }

  if (fmt === "u8") {
    const interleaved = new Uint8Array(frameCount * channels);
    frame.copyTo(interleaved, { planeIndex: 0, format: "u8" });
    const scale = 1 / (128 * channels);
    for (let i = 0; i < frameCount; i++) {
      let sum = 0;
      const base = i * channels;
      for (let ch = 0; ch < channels; ch++) sum += interleaved[base + ch] - 128;
      mono[i] = sum * scale;
    }
    return mono;
  }

  // Fallback: request f32-planar conversion from AudioData.copyTo
  const plane = new Float32Array(frameCount);
  const inv = 1 / channels;
  for (let ch = 0; ch < channels; ch++) {
    frame.copyTo(plane, { planeIndex: ch, format: "f32-planar" });
    for (let i = 0; i < frameCount; i++) mono[i] += plane[i] * inv;
  }
  return mono;
}

/**
 * Stateful streaming resampler from sourceSampleRate to targetSampleRate.
 * Uses box-filter anti-aliasing when downsampling (ratio > 1) and linear
 * interpolation when upsampling or fractional-ratio resampling, preserving
 * phase seamlessly across arbitrary input frame sizes.
 */
export class StreamingResampler {
  readonly sourceSampleRate: number;
  readonly targetSampleRate: number;
  private readonly ratio: number;
  private phase = 0;
  private tail = new Float32Array(0);

  constructor(sourceSampleRate: number, targetSampleRate = STREAM_SAMPLE_RATE) {
    if (!Number.isFinite(sourceSampleRate) || sourceSampleRate <= 0) {
      throw new Error("Invalid source sample rate.");
    }
    if (!Number.isFinite(targetSampleRate) || targetSampleRate <= 0) {
      throw new Error("Invalid target sample rate.");
    }
    this.sourceSampleRate = sourceSampleRate;
    this.targetSampleRate = targetSampleRate;
    this.ratio = sourceSampleRate / targetSampleRate;
  }

  process(input: Float32Array): Float32Array {
    if (input.length === 0) return new Float32Array(0);
    if (this.sourceSampleRate === this.targetSampleRate) {
      return input;
    }

    const combined =
      this.tail.length > 0
        ? concatFloat32(this.tail, input)
        : input;

    const ratio = this.ratio;

    if (ratio > 1) {
      // Downsampling: average over [pos, pos + ratio) with fractional endpoints
      // to attenuate high-frequency aliasing while keeping memory O(frame).
      let pos = this.phase;
      const available = combined.length - pos;
      const outLen = available >= ratio ? Math.floor(available / ratio) : 0;
      const out = new Float32Array(outLen);
      let outIdx = 0;
      while (pos + ratio <= combined.length && outIdx < outLen) {
        const end = pos + ratio;
        const firstIdx = Math.floor(pos);
        const lastIdx = Math.floor(end);
        let acc = 0;
        if (firstIdx === lastIdx) {
          acc = combined[firstIdx] * ratio;
        } else {
          const firstWeight = 1 - (pos - firstIdx);
          acc += combined[firstIdx] * firstWeight;
          for (let i = firstIdx + 1; i < lastIdx; i++) {
            acc += combined[i];
          }
          const lastWeight = end - lastIdx;
          if (lastWeight > 0 && lastIdx < combined.length) {
            acc += combined[lastIdx] * lastWeight;
          }
        }
        out[outIdx++] = acc / ratio;
        pos = end;
      }
      const consumed = Math.floor(pos);
      this.phase = pos - consumed;
      this.tail =
        consumed < combined.length
          ? combined.slice(consumed)
          : new Float32Array(0);
      return outIdx === outLen ? out : out.subarray(0, outIdx);
    } else {
      // Upsampling: linear interpolation across adjacent source samples.
      let pos = this.phase;
      const maxSpan = combined.length - 1 - pos;
      const outLen = maxSpan > 0 ? Math.floor(maxSpan / ratio) + 1 : 0;
      const out = new Float32Array(outLen);
      let outIdx = 0;
      while (pos + 1 < combined.length && outIdx < outLen) {
        const idx = Math.floor(pos);
        const frac = pos - idx;
        out[outIdx++] = combined[idx] * (1 - frac) + combined[idx + 1] * frac;
        pos += ratio;
      }
      const consumed = Math.floor(pos);
      this.phase = pos - consumed;
      this.tail =
        consumed < combined.length
          ? combined.slice(consumed)
          : new Float32Array(0);
      return outIdx === outLen ? out : out.subarray(0, outIdx);
    }
  }

  flush(): Float32Array {
    if (this.tail.length === 0) return new Float32Array(0);
    const remaining = this.tail;
    this.tail = new Float32Array(0);
    if (this.sourceSampleRate === this.targetSampleRate) {
      return remaining;
    }
    const pos = this.phase;
    this.phase = 0;
    if (pos >= remaining.length) return new Float32Array(0);
    const startIdx = Math.floor(pos);
    let sum = 0;
    let count = 0;
    for (let i = startIdx; i < remaining.length; i++) {
      sum += remaining[i];
      count++;
    }
    return count > 0 ? new Float32Array([sum / count]) : new Float32Array(0);
  }
}

function concatFloat32(a: Float32Array, b: Float32Array): Float32Array {
  const out = new Float32Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

export type BoundedPcmChunkerOptions = ChunkWindowConfig & {
  estimatedTotalChunks?: number;
  maxDurationSeconds?: number;
  formatDuration?: (seconds: number) => string;
};

/**
 * Fixed-capacity ring buffer that converts mono Float32 samples (at target
 * sampleRate) into independent little-endian Int16 PCM MediaPcmChunk windows
 * with exact 18s window / 1s overlap semantics.
 *
 * Peak memory is strictly bounded to O(windowSamples) (~576 KiB for 18s @ 16kHz).
 */
export class BoundedPcmChunker {
  readonly sampleRate: number;
  readonly windowSamples: number;
  readonly overlapSamples: number;
  readonly stepSamples: number;
  private readonly estimatedTotalChunks: number;
  private readonly maxSamples: number | null;
  private readonly maxDurationSeconds: number | null;
  private readonly formatDuration: (seconds: number) => string;

  // Fixed-capacity circular buffer holding little-endian Int16 PCM samples.
  private readonly ring: Int16Array;
  private head = 0;
  private count = 0;
  private chunkIndex = 0;
  private nextChunkStartSample = 0;
  private totalSamplesReceived = 0;

  constructor(options: BoundedPcmChunkerOptions = {}) {
    const resolved = resolveChunkWindow(options);
    this.sampleRate = resolved.sampleRate;
    this.windowSamples = resolved.windowSamples;
    this.overlapSamples = resolved.overlapSamples;
    this.stepSamples = resolved.stepSamples;
    this.estimatedTotalChunks = Math.max(0, options.estimatedTotalChunks ?? 0);
    this.maxDurationSeconds =
      options.maxDurationSeconds !== undefined &&
      Number.isFinite(options.maxDurationSeconds) &&
      options.maxDurationSeconds > 0
        ? options.maxDurationSeconds
        : null;
    this.maxSamples =
      this.maxDurationSeconds !== null
        ? Math.floor(this.maxDurationSeconds * this.sampleRate)
        : null;
    this.formatDuration =
      options.formatDuration ?? ((s: number) => `${Math.round(s)}s`);
    this.ring = new Int16Array(this.windowSamples);
  }

  get decodedSamples(): number {
    return this.totalSamplesReceived;
  }

  get decodedDurationSeconds(): number {
    return this.totalSamplesReceived / this.sampleRate;
  }

  get ringCapacityBytes(): number {
    return this.ring.byteLength;
  }

  pushFloat32(samples: Float32Array): StreamMediaPcmChunk[] {
    if (samples.length === 0) return [];
    const emitted: StreamMediaPcmChunk[] = [];
    const cap = this.windowSamples;

    for (let i = 0; i < samples.length; i++) {
      this.totalSamplesReceived++;
      if (
        this.maxSamples !== null &&
        this.totalSamplesReceived > this.maxSamples
      ) {
        const limit = this.maxDurationSeconds!;
        const actual = this.totalSamplesReceived / this.sampleRate;
        throw new Error(
          `音频时长超过 ${this.formatDuration(limit)} 上限（当前 ${this.formatDuration(actual)}），请分段后再导入。`,
        );
      }

      const writePos = (this.head + this.count) % cap;
      this.ring[writePos] = float32SampleToInt16(samples[i]);
      this.count++;

      if (this.count === cap) {
        emitted.push(this.emitFromRing(cap));
        // Advance ring by stepSamples, retaining overlapSamples for next chunk.
        this.head = (this.head + this.stepSamples) % cap;
        this.count -= this.stepSamples;
        this.nextChunkStartSample += this.stepSamples;
      }
    }

    return emitted;
  }

  flush(): StreamMediaPcmChunk | null {
    if (this.count <= 0) return null;
    if (this.chunkIndex > 0 && this.count <= this.overlapSamples) {
      // Remaining audio is already fully covered by the previous chunk.
      this.count = 0;
      return null;
    }
    const chunk = this.emitFromRing(this.count);
    this.count = 0;
    return chunk;
  }

  private emitFromRing(sampleCount: number): StreamMediaPcmChunk {
    const cap = this.windowSamples;
    const buffer = new ArrayBuffer(sampleCount * STREAM_BYTES_PER_SAMPLE);
    const view = new DataView(buffer);
    let idx = this.head;
    for (let i = 0; i < sampleCount; i++) {
      view.setInt16(i * 2, this.ring[idx], true);
      idx++;
      if (idx === cap) idx = 0;
    }

    const startSample = this.nextChunkStartSample;
    const endSample = startSample + sampleCount;
    const index = this.chunkIndex++;
    const total =
      this.estimatedTotalChunks > 0
        ? Math.max(this.estimatedTotalChunks, index + 1)
        : 0;

    return {
      index,
      total,
      startSample,
      endSample,
      offsetMs: Math.round((startSample / this.sampleRate) * 1000),
      hasOverlap: index > 0 && this.overlapSamples > 0,
      pcm: new Uint8Array(buffer),
    };
  }
}
