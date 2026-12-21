import {
  MicCapture,
  bytesToBase64,
  computeBackoffDelay,
  dedupeOverlapTranscript,
  isAuthFailure,
  isRetryableGeminiError,
  mapMicError,
  type BufferedPcmFrame,
} from "./mic-capture";

type Callbacks = {
  transcribe: (audio: string) => Promise<string>;
  /** `at` is the Date.now() wall-clock time when speech in this chunk began. */
  onFinal: (text: string, at?: number) => void;
  onInterim: (text: string) => void;
  onState: (s: "connecting" | "live" | "stopped") => void;
  onLevel: (n: number) => void;
  onError: (s: string) => void;
};

export type GeminiChunksOptions = {
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  jitterRatio?: number;
  maxQueuedChunks?: number;
  maxQueuedBytes?: number;
  resumeLowWaterChunks?: number;
  resumeLowWaterBytes?: number;
  overlapMs?: number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  random?: () => number;
};

type ChunkJob = {
  audio: string;
  at: number;
  bytes: number;
  hasOverlap: boolean;
};

const BYTES_PER_SECOND = 16000 * 2;
const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_BASE_DELAY_MS = 500;
const DEFAULT_MAX_DELAY_MS = 8000;
const DEFAULT_JITTER_RATIO = 0.25;
const DEFAULT_MAX_QUEUED_CHUNKS = 12;
const DEFAULT_MAX_QUEUED_BYTES = 4 * 1024 * 1024;
const DEFAULT_OVERLAP_MS = 400;

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function tailPcmBytes(chunks: Uint8Array[], maxBytes: number): Uint8Array {
  const alignedMax = maxBytes - (maxBytes % 2);
  if (alignedMax <= 0 || chunks.length === 0) return new Uint8Array(0);
  const total = chunks.reduce((n, c) => n + c.byteLength, 0);
  if (total === 0) return new Uint8Array(0);
  const keep = Math.min(total, alignedMax);
  const alignedKeep = keep - (keep % 2);
  if (alignedKeep <= 0) return new Uint8Array(0);
  const out = new Uint8Array(alignedKeep);
  let remaining = alignedKeep;
  for (let i = chunks.length - 1; i >= 0 && remaining > 0; i--) {
    const chunk = chunks[i];
    if (chunk.byteLength <= remaining) {
      remaining -= chunk.byteLength;
      out.set(chunk, remaining);
    } else {
      out.set(chunk.subarray(chunk.byteLength - remaining), 0);
      remaining = 0;
    }
  }
  return out;
}

export function wavBase64(chunks: Uint8Array[], rate: number) {
  const size = chunks.reduce((n, c) => n + c.byteLength, 0);
  const buffer = new ArrayBuffer(44 + size);
  const view = new DataView(buffer);
  const word = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++)
      view.setUint8(offset + i, text.charCodeAt(i));
  };
  word(0, "RIFF");
  view.setUint32(4, 36 + size, true);
  word(8, "WAVE");
  word(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  word(36, "data");
  view.setUint32(40, size, true);
  const bytes = new Uint8Array(buffer);
  let offset = 44;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytesToBase64(bytes);
}

export class GeminiChunks {
  private mic: MicCapture;
  private active = false;
  private detached = false;
  private aborted = false;
  private abortController = new AbortController();
  private chunks: Uint8Array[] = [];
  private size = 0;
  private speech = false;
  private silence = 0;
  private speechAt = 0;
  private nextHasOverlap = false;
  private lastEmittedFinal = "";
  private jobs: ChunkJob[] = [];
  private queuedBytes = 0;
  private backpressurePaused = false;
  private processing?: Promise<void>;

  private readonly maxRetries: number;
  private readonly baseDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly jitterRatio: number;
  private readonly maxQueuedChunks: number;
  private readonly maxQueuedBytes: number;
  private readonly resumeLowWaterChunks: number;
  private readonly resumeLowWaterBytes: number;
  private readonly overlapBytes: number;
  private readonly sleepFn: (ms: number, signal: AbortSignal) => Promise<void>;
  private readonly randomFn?: () => number;

  constructor(
    private callbacks: Callbacks,
    options: GeminiChunksOptions = {},
  ) {
    this.mic = new MicCapture(callbacks.onLevel);
    this.maxRetries = Math.max(0, options.maxRetries ?? DEFAULT_MAX_RETRIES);
    this.baseDelayMs = Math.max(1, options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS);
    this.maxDelayMs = Math.max(
      this.baseDelayMs,
      options.maxDelayMs ?? DEFAULT_MAX_DELAY_MS,
    );
    this.jitterRatio = options.jitterRatio ?? DEFAULT_JITTER_RATIO;
    this.maxQueuedChunks = Math.max(
      2,
      options.maxQueuedChunks ?? DEFAULT_MAX_QUEUED_CHUNKS,
    );
    this.maxQueuedBytes = Math.max(
      64 * 1024,
      options.maxQueuedBytes ?? DEFAULT_MAX_QUEUED_BYTES,
    );
    this.resumeLowWaterChunks = Math.max(
      0,
      Math.min(
        this.maxQueuedChunks - 1,
        options.resumeLowWaterChunks ?? Math.floor(this.maxQueuedChunks / 2),
      ),
    );
    this.resumeLowWaterBytes = Math.max(
      0,
      Math.min(
        this.maxQueuedBytes - 1,
        options.resumeLowWaterBytes ?? Math.floor(this.maxQueuedBytes / 2),
      ),
    );
    const overlapMs = Math.max(0, Math.min(2000, options.overlapMs ?? DEFAULT_OVERLAP_MS));
    const rawOverlapBytes = Math.round((BYTES_PER_SECOND * overlapMs) / 1000);
    this.overlapBytes = rawOverlapBytes - (rawOverlapBytes % 2);
    this.sleepFn = options.sleep ?? defaultSleep;
    this.randomFn = options.random;
  }

  get queuedCount(): number {
    return this.jobs.length;
  }

  get isBackpressurePaused(): boolean {
    return this.backpressurePaused;
  }

  private micCallbacks() {
    return {
      onEnded: () => {
        this.callbacks.onError("麦克风已断开。");
        void this.stop();
      },
      onFrame: (chunk: Uint8Array, level: number, rawLevel: number) => {
        this.handleFrame(chunk, level, rawLevel, Date.now());
      },
    };
  }

  private handleFrame(
    chunk: Uint8Array,
    level: number,
    rawLevel: number,
    now: number,
  ) {
    if (!this.active) return;
    this.callbacks.onLevel(level);
    if (this.backpressurePaused) return;
    this.chunks.push(chunk);
    this.size += chunk.length;
    if (rawLevel > 0.004) {
      if (!this.speech)
        this.speechAt = now - Math.round((this.size / BYTES_PER_SECOND) * 1000);
      this.speech = true;
      this.silence = 0;
    } else this.silence += chunk.length;
    if (!this.speech && this.chunks.length > 3) {
      this.size -= this.chunks.shift()!.length;
    }
    if (this.speech) {
      if (this.size >= BYTES_PER_SECOND * 6) {
        this.flush({ keepOverlap: true });
      } else if (
        this.silence >= BYTES_PER_SECOND * 0.7 &&
        this.size >= BYTES_PER_SECOND
      ) {
        this.flush({ keepOverlap: false });
      }
    }
  }

  async start(deviceId = "") {
    this.callbacks.onState("connecting");
    this.active = true;
    this.detached = false;
    this.aborted = false;
    this.abortController = new AbortController();
    try {
      const started = await this.mic.start(deviceId, this.micCallbacks());
      if (!started || !this.active) {
        if (started) await this.mic.release();
        return;
      }
      this.callbacks.onState("live");
    } catch (e) {
      await this.cleanup();
      throw mapMicError(e);
    }
  }

  startWithMic(mic: MicCapture, bufferedPcm: BufferedPcmFrame[] = []) {
    this.mic = mic;
    this.active = true;
    this.detached = false;
    this.aborted = false;
    this.abortController = new AbortController();
    for (const frame of bufferedPcm) {
      this.handleFrame(
        frame.bytes,
        Math.min(1, frame.rawLevel * 5),
        frame.rawLevel,
        frame.at,
      );
    }
    this.mic.setCallbacks(this.micCallbacks(), this.callbacks.onLevel);
    this.callbacks.onState("live");
  }

  detachMicForHandoff(): { mic: MicCapture; drain: Promise<void> } {
    this.detached = true;
    this.active = false;
    this.backpressurePaused = false;
    this.flush({ keepOverlap: false });
    return {
      mic: this.mic,
      drain: this.processing ?? Promise.resolve(),
    };
  }

  private flush(options: { keepOverlap?: boolean } = {}) {
    const keepOverlap = Boolean(options.keepOverlap);
    let overlap: Uint8Array = new Uint8Array(0);
    if (this.speech && this.size > 0) {
      if (keepOverlap && this.active && this.overlapBytes > 0) {
        overlap = tailPcmBytes(this.chunks, this.overlapBytes);
      }
      const audio = wavBase64(this.chunks, 16000);
      const bytes = audio.length;
      this.jobs.push({
        audio,
        at: this.speechAt || Date.now(),
        bytes,
        hasOverlap: this.nextHasOverlap,
      });
      this.queuedBytes += bytes;
      this.callbacks.onInterim("正在识别这一段课堂语音…");
    }
    if (overlap.length > 0) {
      this.chunks = [overlap];
      this.size = overlap.length;
      this.nextHasOverlap = true;
    } else {
      this.chunks = [];
      this.size = 0;
      this.nextHasOverlap = false;
    }
    this.speech = false;
    this.silence = 0;
    this.speechAt = 0;
    if (
      this.active &&
      !this.backpressurePaused &&
      (this.jobs.length >= this.maxQueuedChunks ||
        this.queuedBytes >= this.maxQueuedBytes)
    ) {
      this.backpressurePaused = true;
      this.chunks = [];
      this.size = 0;
      this.nextHasOverlap = false;
      this.callbacks.onInterim(
        "转写队列已满，暂缓采集新音频，队列消化后将自动恢复…",
      );
      this.callbacks.onError(
        "转写速度暂时落后，已暂缓新音频入队以控制内存占用，队列处理后将自动恢复采集。",
      );
    }
    this.pump();
  }

  private pump() {
    if (this.processing) return;
    const signal = this.abortController.signal;
    this.processing = (async () => {
      while (this.jobs.length && !this.aborted) {
        const job = this.jobs[0];
        let result: string | undefined;
        let error: unknown;
        let authFailed = false;
        for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
          try {
            result = await this.callbacks.transcribe(job.audio);
            break;
          } catch (e) {
            error = e;
            if (this.aborted) return;
            if (isAuthFailure(e)) {
              authFailed = true;
              break;
            }
            if (!isRetryableGeminiError(e) || attempt >= this.maxRetries) {
              break;
            }
            const delay = computeBackoffDelay(attempt, {
              baseDelayMs: this.baseDelayMs,
              maxDelayMs: this.maxDelayMs,
              jitterRatio: this.jitterRatio,
              random: this.randomFn,
            });
            await this.sleepFn(delay, signal);
            if (this.aborted) return;
          }
        }
        if (this.aborted) return;
        if (authFailed) {
          this.aborted = true;
          this.active = false;
          this.jobs = [];
          this.queuedBytes = 0;
          this.backpressurePaused = false;
          if (!this.detached) void this.mic.release();
          this.callbacks.onError(
            error instanceof Error
              ? error.message
              : "Gemini 认证失败，请检查 API Key 权限。",
          );
          break;
        }
        this.jobs.shift();
        this.queuedBytes = Math.max(0, this.queuedBytes - job.bytes);
        if (
          this.backpressurePaused &&
          this.jobs.length <= this.resumeLowWaterChunks &&
          this.queuedBytes <= this.resumeLowWaterBytes
        ) {
          this.backpressurePaused = false;
          this.callbacks.onError("");
        }
        if (result === undefined) {
          this.lastEmittedFinal = "";
          this.callbacks.onError(
            (error instanceof Error ? error.message : "转写失败") +
              " 已跳过该片段，继续处理后续音频。",
          );
          continue;
        }
        let text = result.trim();
        if (text && job.hasOverlap && this.lastEmittedFinal) {
          text = dedupeOverlapTranscript(this.lastEmittedFinal, text);
        }
        if (text) {
          this.lastEmittedFinal = text;
          this.callbacks.onFinal(text, job.at);
        }
      }
    })().finally(() => {
      this.processing = undefined;
      if (!this.detached) {
        this.callbacks.onInterim("");
        if (!this.active) this.callbacks.onState("stopped");
      }
    });
  }

  async stop() {
    if (!this.detached) {
      await this.mic.flush();
      this.active = false;
      await this.mic.release();
    } else {
      this.active = false;
    }
    this.backpressurePaused = false;
    this.flush({ keepOverlap: false });
    await this.processing;
    if (!this.detached) this.callbacks.onState("stopped");
  }

  async cleanup() {
    this.active = false;
    this.aborted = true;
    this.backpressurePaused = false;
    this.abortController.abort();
    this.jobs = [];
    this.queuedBytes = 0;
    this.chunks = [];
    this.size = 0;
    this.nextHasOverlap = false;
    if (!this.detached) {
      await this.mic.release();
      this.callbacks.onState("stopped");
    }
  }
}
