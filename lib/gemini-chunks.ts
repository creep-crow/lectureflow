import {
  MicCapture,
  bytesToBase64,
  computeBackoffDelay,
  isAuthFailure,
  isRetryableGeminiError,
  mapMicError,
  type BufferedPcmFrame,
  type CaptureHealthEvent,
} from "./mic-capture";
import { sleepUntilAbort } from "./abortable-sleep";
import { SPEAKER_ID_RE } from "./classroom-types";
import { parseRetryAfterMs } from "./retry-after";

export type ChunkTranscriptTurn = {
  speaker?: string;
  text: string;
};

export type PreviousSpeakerTurn = {
  speaker: string;
  text: string;
};

export type TranscribeChunkResponse =
  | string
  | {
      text: string;
      turns?: ChunkTranscriptTurn[];
    };

type Callbacks = {
  transcribe: (
    audio: string,
    previousTranscript?: string,
    previousSpeakers?: PreviousSpeakerTurn[],
  ) => Promise<TranscribeChunkResponse>;
  /** `at` is the performance.now() monotonic time when speech in this chunk began. */
  onFinal: (text: string, at?: number, speaker?: string) => void;
  onInterim: (text: string) => void;
  onState: (s: "connecting" | "live" | "stopped") => void;
  onLevel: (n: number) => void;
  onError: (s: string) => void;
  onCaptureHealth?: (event: CaptureHealthEvent) => void;
  onStream?: (stream: MediaStream | null) => void;
};

export type GeminiChunksOptions = {
  maxRetries?: number;
  maxAttempts?: number;
  baseDelayMs?: number;
  retryBaseDelayMs?: number;
  maxDelayMs?: number;
  retryMaxDelayMs?: number;
  retryAfterMaxMs?: number;
  jitterRatio?: number;
  maxQueuedChunks?: number;
  maxQueuedBytes?: number;
  resumeLowWaterChunks?: number;
  resumeLowWaterBytes?: number;
  overlapMs?: number;
  coalesce?: boolean;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  random?: () => number;
  now?: () => number;
};

const BYTES_PER_SECOND = 16000 * 2;
export const OVERLAP_FRAMES = 6;
/** Max raw PCM bytes whose 44-byte WAV + base64 encoding stays <= 800,000 bytes. */
export const MAX_JOB_PCM_BYTES = Math.floor(800000 / 4) * 3 - 44;
/** High safety ceiling (seconds) before pausing capture under prolonged backpressure. */
export const MAX_BUFFERED_SECONDS = 180;
const MAX_BUFFERED_BYTES = BYTES_PER_SECOND * MAX_BUFFERED_SECONDS;
const MAX_CONTEXT_CHARS = 500;
export const MAX_PREVIOUS_SPEAKERS = 6;
const MAX_PREVIOUS_SPEAKER_TEXT = 180;
const MIN_OVERLAP_WORDS = 2;
const MAX_OVERLAP_WORDS = 12;

const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_BASE_DELAY_MS = 500;
const DEFAULT_MAX_DELAY_MS = 8000;
const DEFAULT_JITTER_RATIO = 0.25;
const DEFAULT_MAX_QUEUED_CHUNKS = 12;
const DEFAULT_MAX_QUEUED_BYTES = 4 * 1024 * 1024;

type PendingJob = {
  chunks: Uint8Array[];
  size: number;
  at: number;
  hasOverlap: boolean;
};

type StartupFrame = {
  chunk: Uint8Array;
  level: number;
  rawLevel: number;
  now: number;
};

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

function normalizeWord(token: string): string {
  if (/^[-\u2013\u2014]+$/.test(token)) return "-";
  return token
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
}

export function trimOverlap(
  previous: string,
  current: string,
  options?: { minOverlapWords?: number },
): string {
  const prevTokens = previous.trim().split(/\s+/).filter(Boolean);
  const currTokens = current.trim().split(/\s+/).filter(Boolean);
  if (!prevTokens.length || !currTokens.length) return current.trim();
  const minLen = Math.max(1, options?.minOverlapWords ?? MIN_OVERLAP_WORDS);
  const maxLen = Math.min(
    prevTokens.length,
    currTokens.length,
    MAX_OVERLAP_WORDS,
  );
  if (maxLen < minLen) return current.trim();
  for (let k = maxLen; k >= minLen; k--) {
    let match = true;
    let hasWordToken = false;
    for (let i = 0; i < k; i++) {
      const a = normalizeWord(prevTokens[prevTokens.length - k + i]);
      const b = normalizeWord(currTokens[i]);
      if (!a || a !== b) {
        match = false;
        break;
      }
      if (/[\p{L}\p{N}]/u.test(a)) {
        hasWordToken = true;
      }
    }
    if (match && hasWordToken) {
      return currTokens.slice(k).join(" ");
    }
  }
  return current.trim();
}

function speakersCompatible(a?: string, b?: string): boolean {
  return !a || !b || a === b;
}

export function trimTurnOverlap(
  previousTurns: readonly ChunkTranscriptTurn[],
  currentTurns: readonly ChunkTranscriptTurn[],
  previousTranscript = "",
): ChunkTranscriptTurn[] {
  const normalizedCurrent = currentTurns
    .map((turn) => ({
      ...(typeof turn.speaker === "string" && turn.speaker.trim()
        ? { speaker: turn.speaker.trim() }
        : {}),
      text: typeof turn.text === "string" ? turn.text.trim() : "",
    }))
    .filter((turn) => turn.text.length > 0);
  if (normalizedCurrent.length === 0) return [];

  const normalizedPrevious = previousTurns
    .map((turn) => ({
      ...(typeof turn.speaker === "string" && turn.speaker.trim()
        ? { speaker: turn.speaker.trim() }
        : {}),
      text: typeof turn.text === "string" ? turn.text.trim() : "",
    }))
    .filter((turn) => turn.text.length > 0);

  const firstTurn = normalizedCurrent[0];
  let matchedPrevIdx = -1;
  let firstTrimmed = firstTurn.text;
  for (let i = normalizedPrevious.length - 1; i >= 0; i--) {
    const prevTurn = normalizedPrevious[i];
    if (!speakersCompatible(prevTurn.speaker, firstTurn.speaker)) continue;
    const candidate = trimOverlap(prevTurn.text, firstTurn.text);
    if (candidate !== firstTurn.text) {
      matchedPrevIdx = i;
      firstTrimmed = candidate;
      break;
    }
  }

  if (matchedPrevIdx !== -1) {
    if (firstTrimmed) {
      return [
        {
          ...(firstTurn.speaker ? { speaker: firstTurn.speaker } : {}),
          text: firstTrimmed,
        },
        ...normalizedCurrent.slice(1),
      ];
    }
    let prevIdx = matchedPrevIdx + 1;
    let currIdx = 1;
    while (
      prevIdx < normalizedPrevious.length &&
      currIdx < normalizedCurrent.length
    ) {
      const prevTurn = normalizedPrevious[prevIdx];
      const currTurn = normalizedCurrent[currIdx];
      if (!speakersCompatible(prevTurn.speaker, currTurn.speaker)) {
        break;
      }
      const trimmed = trimOverlap(prevTurn.text, currTurn.text);
      if (trimmed === currTurn.text) {
        break;
      }
      if (trimmed) {
        return [
          {
            ...(currTurn.speaker ? { speaker: currTurn.speaker } : {}),
            text: trimmed,
          },
          ...normalizedCurrent.slice(currIdx + 1),
        ];
      }
      prevIdx++;
      currIdx++;
    }
    return normalizedCurrent.slice(currIdx);
  }

  if (previousTranscript.trim()) {
    const trimmed = trimOverlap(previousTranscript, firstTurn.text);
    if (!trimmed) {
      return normalizedCurrent.slice(1);
    }
    if (trimmed !== firstTurn.text) {
      return [
        {
          ...(firstTurn.speaker ? { speaker: firstTurn.speaker } : {}),
          text: trimmed,
        },
        ...normalizedCurrent.slice(1),
      ];
    }
  }

  return normalizedCurrent;
}

export function formatPreviousTranscript(
  text: string,
  maxChars = MAX_CONTEXT_CHARS,
): string {
  const cleaned = text.trim().replace(/\s+/g, " ");
  if (!cleaned || cleaned.length <= maxChars) return cleaned;
  const sentences = cleaned.split(/(?<=[.!?])\s+/).filter(Boolean);
  let tail = "";
  for (let i = sentences.length - 1; i >= 0; i--) {
    const candidate = tail ? sentences[i] + " " + tail : sentences[i];
    if (candidate.length <= maxChars) tail = candidate;
    else break;
  }
  if (tail) return tail;
  const sliced = cleaned.slice(-maxChars);
  const firstSpace = sliced.indexOf(" ");
  return firstSpace > 0 && firstSpace < 50
    ? sliced.slice(firstSpace + 1).trim()
    : sliced.trim();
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
function isRetryableChunkError(error: unknown): boolean {
  const record = error as
    | { status?: number; upstreamCategory?: string }
    | null
    | undefined;
  if (record?.upstreamCategory === "permanent") return false;
  if (
    record?.upstreamCategory === "rate_limit" ||
    record?.upstreamCategory === "transient"
  )
    return true;
  const status = record?.status;
  if (status === undefined || status === 0) return true;
  if (status === 400 || status === 401 || status === 403 || status === 404)
    return false;
  return status === 408 || status === 429 || status >= 500;
}

export class GeminiChunks {
  private mic: MicCapture;
  private active = false;
  private stopping = false;
  private detached = false;
  private aborted = false;
  private stopped = true;
  private abortController = new AbortController();
  private chunks: Uint8Array[] = [];
  private size = 0;
  private speech = false;
  private silence = 0;
  private speechAt: number | null = null;
  private overlapFrames = 0;
  private lastTranscript = "";
  private overlapAnchor = "";
  private lastTurns: ChunkTranscriptTurn[] = [];
  private recentSpeakers: PreviousSpeakerTurn[] = [];
  private jobs: PendingJob[] = [];
  private inFlightJob: PendingJob | null = null;
  private backpressurePaused = false;
  private processing?: Promise<void>;
  private stopPromise?: Promise<void>;
  private pendingBufferedPcm: BufferedPcmFrame[] = [];
  private startupFrames: StartupFrame[] | null = null;

  private readonly maxAttempts: number;
  private readonly useCustomBackoff: boolean;
  private readonly baseDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly retryBaseDelayMs: number;
  private readonly retryMaxDelayMs: number;
  private readonly retryAfterMaxMs: number;
  private readonly jitterRatio: number;
  private readonly hasSoftBackpressure: boolean;
  private readonly maxQueuedChunks: number;
  private readonly maxQueuedBytes: number;
  private readonly resumeLowWaterChunks: number;
  private readonly resumeLowWaterBytes: number;
  private readonly overlapBytes: number | undefined;
  private readonly coalesce: boolean;
  private readonly sleepFn: (ms: number, signal: AbortSignal) => Promise<void>;
  private readonly randomFn: () => number;
  private readonly nowFn: () => number;

  constructor(
    private callbacks: Callbacks,
    options: GeminiChunksOptions = {},
  ) {
    this.mic = new MicCapture(callbacks.onLevel);
    this.maxAttempts =
      options.maxAttempts !== undefined
        ? Math.max(1, options.maxAttempts)
        : Math.max(0, options.maxRetries ?? DEFAULT_MAX_RETRIES) + 1;
    this.useCustomBackoff =
      options.baseDelayMs !== undefined || options.jitterRatio !== undefined;
    this.baseDelayMs = Math.max(
      1,
      options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS,
    );
    this.maxDelayMs = Math.max(
      this.baseDelayMs,
      options.maxDelayMs ?? DEFAULT_MAX_DELAY_MS,
    );
    this.retryBaseDelayMs = Math.max(
      0,
      options.retryBaseDelayMs ?? DEFAULT_BASE_DELAY_MS,
    );
    this.retryMaxDelayMs = Math.max(
      this.retryBaseDelayMs,
      options.retryMaxDelayMs ?? DEFAULT_MAX_DELAY_MS,
    );
    this.retryAfterMaxMs = Math.max(
      this.retryMaxDelayMs,
      options.retryAfterMaxMs ?? 5_000,
    );
    this.jitterRatio = options.jitterRatio ?? DEFAULT_JITTER_RATIO;
    this.hasSoftBackpressure =
      options.maxQueuedChunks !== undefined ||
      options.maxQueuedBytes !== undefined;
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
    if (options.overlapMs !== undefined) {
      const overlapMs = Math.max(0, Math.min(2000, options.overlapMs));
      const rawOverlapBytes = Math.round((BYTES_PER_SECOND * overlapMs) / 1000);
      this.overlapBytes = rawOverlapBytes - (rawOverlapBytes % 2);
    }
    this.coalesce = options.coalesce ?? true;
    this.sleepFn = options.sleep ?? sleepUntilAbort;
    this.randomFn = options.random ?? (() => Math.random());
    this.nowFn = options.now ?? (() => Date.now());
  }
  get queuedCount(): number {
    return this.jobs.length + (this.inFlightJob ? 1 : 0);
  }

  get isBackpressurePaused(): boolean {
    return this.backpressurePaused;
  }

  isMicRebinding(): boolean {
    return (
      this.active &&
      !this.stopping &&
      !this.detached &&
      !this.stopped &&
      this.mic.isRebinding()
    );
  }

  isCaptureActive(): boolean {
    return (
      this.active &&
      !this.stopping &&
      !this.detached &&
      !this.stopped &&
      this.mic.isCaptureActive()
    );
  }

  private get waitingBytes(): number {
    return this.jobs.reduce((n, j) => n + j.size, 0);
  }

  private get totalQueuedBytes(): number {
    return this.waitingBytes + (this.inFlightJob?.size ?? 0);
  }

  private emitStopped() {
    if (this.stopped) return;
    this.stopped = true;
    this.callbacks.onState("stopped");
  }

  private micCallbacks() {
    return {
      onEnded: () => {
        const stopTask = this.stop();
        this.callbacks.onError("麦克风已断开。");
        void stopTask;
      },
      onHealth: (event: CaptureHealthEvent) => {
        if (!this.active) return;
        this.callbacks.onCaptureHealth?.(event);
      },
      onStream: (stream: MediaStream | null) => {
        if (!this.active && stream !== null) return;
        this.callbacks.onStream?.(stream);
      },
      onFrame: (chunk: Uint8Array, level: number, rawLevel: number) => {
        const now = performance.now();
        if (this.startupFrames) {
          if (!this.active || this.stopping) return;
          this.startupFrames.push({ chunk, level, rawLevel, now });
          return;
        }
        this.handleFrame(chunk, level, rawLevel, now);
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
      if (this.overlapFrames > 0) this.overlapFrames--;
    }
    if (
      this.speech &&
      (this.size >= BYTES_PER_SECOND * 6 ||
        (this.silence >= BYTES_PER_SECOND * 0.7 &&
          this.size >= BYTES_PER_SECOND))
    ) {
      const forced =
        this.size >= BYTES_PER_SECOND * 6 &&
        this.silence < BYTES_PER_SECOND * 0.7;
      this.flush({ keepOverlap: forced });
    }
  }

  private drainPendingStartupPcm(
    expectedStartupFrames?: StartupFrame[],
    options: { stopOnStopping?: boolean } = {},
  ) {
    const stopOnStopping = Boolean(options.stopOnStopping);
    const pendingBuffered = this.pendingBufferedPcm;
    this.pendingBufferedPcm = [];
    for (const frame of pendingBuffered) {
      if (!this.active || this.aborted || (stopOnStopping && this.stopping)) {
        return;
      }
      this.handleFrame(
        frame.bytes,
        Math.min(1, frame.rawLevel * 5),
        frame.rawLevel,
        frame.at,
      );
    }
    const startupFrames = expectedStartupFrames ?? this.startupFrames;
    if (!startupFrames) return;
    while (
      this.active &&
      !this.aborted &&
      (!stopOnStopping || !this.stopping) &&
      this.startupFrames === startupFrames &&
      startupFrames.length > 0
    ) {
      const frame = startupFrames.shift()!;
      this.handleFrame(frame.chunk, frame.level, frame.rawLevel, frame.now);
    }
    if (this.startupFrames === startupFrames) {
      this.startupFrames = null;
      startupFrames.length = 0;
    }
  }

  async start(deviceId = "", bufferedPcm: BufferedPcmFrame[] = []) {
    this.stopped = false;
    this.stopping = false;
    this.callbacks.onState("connecting");
    this.active = true;
    this.detached = false;
    this.aborted = false;
    this.backpressurePaused = false;
    this.overlapFrames = 0;
    this.lastTranscript = "";
    this.overlapAnchor = "";
    this.lastTurns = [];
    this.abortController = new AbortController();
    this.pendingBufferedPcm = bufferedPcm.slice();
    const startupFrames: StartupFrame[] = [];
    this.startupFrames = startupFrames;
    try {
      const started = await this.mic.start(deviceId, this.micCallbacks());
      if (!started || !this.active || this.stopping) {
        if (!this.stopping) {
          this.pendingBufferedPcm = [];
        }
        if (started) await this.mic.release();
        return;
      }
      this.drainPendingStartupPcm(startupFrames, { stopOnStopping: true });
      if (!this.active || this.stopping) return;
      if (this.startupFrames === startupFrames) {
        this.startupFrames = null;
      }
      this.callbacks.onState("live");
    } catch (e) {
      if (!this.stopping) {
        await this.cleanup();
      }
      throw mapMicError(e);
    } finally {
      if (this.startupFrames === startupFrames && !this.stopping) {
        this.startupFrames = null;
        startupFrames.length = 0;
      }
    }
  }

  startWithMic(mic: MicCapture, bufferedPcm: BufferedPcmFrame[] = []) {
    this.mic = mic;
    this.stopped = false;
    this.stopping = false;
    this.active = true;
    this.detached = false;
    this.aborted = false;
    this.backpressurePaused = false;
    this.pendingBufferedPcm = [];
    this.startupFrames = null;
    this.overlapFrames = 0;
    this.lastTranscript = "";
    this.overlapAnchor = "";
    this.lastTurns = [];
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
    this.pendingBufferedPcm = [];
    if (this.startupFrames) {
      this.startupFrames.length = 0;
      this.startupFrames = null;
    }
    this.backpressurePaused = false;
    this.flush({ keepOverlap: false });
    return {
      mic: this.mic,
      drain: this.processing ?? Promise.resolve(),
    };
  }

  private flush(options: { keepOverlap?: boolean } = {}) {
    const keepOverlap = Boolean(options.keepOverlap);
    if (this.speech && this.size > 0) {
      const chunksToSend = this.chunks.slice();
      const sizeToSend = this.size;
      const at = this.speechAt ?? performance.now();
      const overlapCount = this.overlapFrames;
      const hasOverlap = overlapCount > 0;
      const tail = this.coalesce ? this.jobs.at(-1) : undefined;
      if (tail) {
        const appendChunks =
          overlapCount > 0 ? chunksToSend.slice(overlapCount) : chunksToSend;
        const appendSize = appendChunks.reduce((n, c) => n + c.length, 0);
        if (tail.size + appendSize <= MAX_JOB_PCM_BYTES) {
          tail.chunks.push(...appendChunks);
          tail.size += appendSize;
        } else {
          this.jobs.push({
            chunks: chunksToSend,
            size: sizeToSend,
            at,
            hasOverlap,
          });
        }
      } else {
        this.jobs.push({
          chunks: chunksToSend,
          size: sizeToSend,
          at,
          hasOverlap,
        });
      }
      this.callbacks.onInterim("正在识别这一段课堂语音…");
    }
    if (keepOverlap && this.active && this.chunks.length > 0) {
      if (this.overlapBytes !== undefined) {
        const overlap =
          this.overlapBytes > 0
            ? tailPcmBytes(this.chunks, this.overlapBytes)
            : new Uint8Array(0);
        if (overlap.length > 0) {
          this.chunks = [overlap];
          this.size = overlap.length;
          this.overlapFrames = 1;
        } else {
          this.chunks = [];
          this.size = 0;
          this.overlapFrames = 0;
        }
      } else {
        const overlap = this.chunks.slice(-OVERLAP_FRAMES);
        this.chunks = overlap;
        this.size = overlap.reduce((n, c) => n + c.length, 0);
        this.overlapFrames = overlap.length;
      }
    } else {
      this.chunks = [];
      this.size = 0;
      this.overlapFrames = 0;
    }
    this.speech = false;
    this.silence = 0;
    this.speechAt = null;

    if (this.hasSoftBackpressure) {
      if (
        this.active &&
        !this.backpressurePaused &&
        (this.queuedCount >= this.maxQueuedChunks ||
          this.totalQueuedBytes >= this.maxQueuedBytes)
      ) {
        this.backpressurePaused = true;
        this.chunks = [];
        this.size = 0;
        this.overlapFrames = 0;
        this.callbacks.onInterim(
          "转写队列已满，暂缓采集新音频，队列消化后将自动恢复…",
        );
        this.callbacks.onError(
          "转写速度暂时落后，已暂缓新音频入队以控制内存占用，队列处理后将自动恢复采集。",
        );
      }
    } else if (this.active && this.waitingBytes > MAX_BUFFERED_BYTES) {
      this.active = false;
      void this.mic.release();
      this.callbacks.onError(
        "转写速度落后于录音，已暂停采集并处理剩余音频。处理完成后可继续听讲。",
      );
    }
    this.pump();
  }

  private pump() {
    if (this.processing) return;
    const signal = this.abortController.signal;
    this.processing = (async () => {
      while (this.jobs.length && !this.aborted) {
        const job = this.jobs.shift()!;
        this.inFlightJob = job;
        const audio = wavBase64(job.chunks, 16000);
        const previousTranscript = this.lastTranscript
          ? formatPreviousTranscript(this.lastTranscript)
          : undefined;
        const validRecentSpeakers = this.recentSpeakers.filter((item) =>
          SPEAKER_ID_RE.test(item.speaker),
        );
        const previousSpeakers =
          validRecentSpeakers.length > 0
            ? validRecentSpeakers.slice(-MAX_PREVIOUS_SPEAKERS)
            : undefined;
        let result: TranscribeChunkResponse | undefined;
        let error: unknown;
        let authFailed = false;
        for (let attempt = 0; attempt < this.maxAttempts; attempt++) {
          try {
            result = await this.callbacks.transcribe(
              audio,
              previousTranscript,
              previousSpeakers,
            );
            break;
          } catch (e) {
            error = e;
            if (this.aborted) {
              this.inFlightJob = null;
              return;
            }
            if (isAuthFailure(e)) {
              authFailed = true;
              break;
            }
            if (
              !isRetryableChunkError(e) ||
              !isRetryableGeminiError(e) ||
              attempt + 1 >= this.maxAttempts
            ) {
              break;
            }
            const jittered = this.useCustomBackoff
              ? computeBackoffDelay(attempt, {
                  baseDelayMs: this.baseDelayMs,
                  maxDelayMs: this.maxDelayMs,
                  jitterRatio: this.jitterRatio,
                  random: this.randomFn,
                })
              : Math.round(
                  Math.min(
                    this.retryMaxDelayMs,
                    this.retryBaseDelayMs * 2 ** attempt,
                  ) *
                    (0.5 + 0.5 * this.randomFn()),
                );
            const status = (e as { status?: number } | null | undefined)
              ?.status;
            const retryAfterMs =
              status === 429 ? parseRetryAfterMs(e, this.nowFn()) : undefined;
            const delay =
              retryAfterMs !== undefined
                ? Math.max(
                    jittered,
                    Math.min(this.retryAfterMaxMs, retryAfterMs),
                  )
                : jittered;
            if (delay > 0) await this.sleepFn(delay, signal);
            if (this.aborted) {
              this.inFlightJob = null;
              return;
            }
          }
        }
        if (this.aborted) {
          this.inFlightJob = null;
          return;
        }
        if (authFailed) {
          this.inFlightJob = null;
          this.aborted = true;
          this.active = false;
          this.jobs = [];
          this.backpressurePaused = false;
          if (!this.detached) void this.mic.release();
          this.callbacks.onError(
            error instanceof Error
              ? error.message
              : "Gemini 认证失败，请检查 API Key 权限。",
          );
          break;
        }
        this.inFlightJob = null;
        if (
          this.backpressurePaused &&
          this.queuedCount <= this.resumeLowWaterChunks &&
          this.totalQueuedBytes <= this.resumeLowWaterBytes
        ) {
          this.backpressurePaused = false;
          this.callbacks.onError("");
        }
        if (result === undefined) {
          this.lastTranscript = "";
          this.overlapAnchor = "";
          this.lastTurns = [];
          this.recentSpeakers = [];
          this.callbacks.onError(
            (error instanceof Error ? error.message : "转写失败") +
              " 已跳过该片段，继续处理后续音频。",
          );
          continue;
        }
        const rawText = (
          typeof result === "string" ? result : (result.text ?? "")
        ).trim();
        const rawTurns =
          typeof result === "string" || !Array.isArray(result.turns)
            ? undefined
            : result.turns
                .map((turn) => ({
                  ...(typeof turn.speaker === "string" && turn.speaker.trim()
                    ? { speaker: turn.speaker.trim() }
                    : {}),
                  text: typeof turn.text === "string" ? turn.text.trim() : "",
                }))
                .filter((turn) => turn.text.length > 0);
        if (rawTurns && rawTurns.length > 0) {
          const emittedTurns =
            job.hasOverlap && (this.lastTurns.length > 0 || this.overlapAnchor)
              ? trimTurnOverlap(this.lastTurns, rawTurns, this.overlapAnchor)
              : rawTurns;
          if (emittedTurns.length > 0) {
            const fullRaw = rawText || rawTurns.map((t) => t.text).join(" ");
            this.lastTranscript = fullRaw;
            this.overlapAnchor = fullRaw;
            this.lastTurns = rawTurns.slice(-MAX_PREVIOUS_SPEAKERS);
            for (const turn of emittedTurns) {
              if (turn.speaker && SPEAKER_ID_RE.test(turn.speaker)) {
                this.recentSpeakers.push({
                  speaker: turn.speaker,
                  text: turn.text.slice(0, MAX_PREVIOUS_SPEAKER_TEXT),
                });
              }
            }
            if (this.recentSpeakers.length > MAX_PREVIOUS_SPEAKERS) {
              this.recentSpeakers = this.recentSpeakers.slice(
                -MAX_PREVIOUS_SPEAKERS,
              );
            }
            for (let idx = 0; idx < emittedTurns.length; idx++) {
              const turn = emittedTurns[idx];
              this.callbacks.onFinal(turn.text, job.at + idx, turn.speaker);
            }
          } else {
            this.overlapAnchor = "";
            this.lastTurns = [];
          }
        } else if (rawText) {
          const emitted =
            job.hasOverlap && this.overlapAnchor
              ? trimOverlap(this.overlapAnchor, rawText)
              : rawText;
          this.lastTurns = [];
          if (emitted) {
            this.lastTranscript = rawText;
            this.overlapAnchor = rawText;
            this.callbacks.onFinal(emitted, job.at);
          } else {
            this.overlapAnchor = "";
          }
        } else {
          this.overlapAnchor = "";
          this.lastTurns = [];
        }
      }
    })().finally(() => {
      this.inFlightJob = null;
      this.processing = undefined;
      if (!this.detached) {
        this.callbacks.onInterim("");
        if (!this.active) this.emitStopped();
      }
    });
  }
  getActiveDeviceId(): string {
    return this.mic.getActiveDeviceId();
  }

  async resumeCapture(): Promise<boolean> {
    if (!this.active) return false;
    return this.mic.resume();
  }

  async rebindMic(deviceId = ""): Promise<boolean> {
    if (!this.active || this.stopping || this.detached) return false;
    try {
      const rebound = await this.mic.rebind(deviceId);
      if (!this.active || this.stopping || this.detached) {
        await this.mic.release();
        return false;
      }
      return rebound;
    } catch (e) {
      if (!this.active || this.stopping || this.detached) {
        await this.mic.release();
        return false;
      }
      throw mapMicError(e);
    }
  }
  stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    if (this.stopped) return Promise.resolve();
    this.stopping = true;
    const run = (async () => {
      if (!this.detached) {
        if (this.active) {
          await this.mic.flush();
          if (this.active && !this.aborted) {
            this.drainPendingStartupPcm();
          }
          this.active = false;
          this.pendingBufferedPcm = [];
          if (this.startupFrames) {
            this.startupFrames.length = 0;
            this.startupFrames = null;
          }
          await this.mic.release();
          this.backpressurePaused = false;
          this.flush({ keepOverlap: false });
        }
      } else {
        this.active = false;
        this.pendingBufferedPcm = [];
        if (this.startupFrames) {
          this.startupFrames.length = 0;
          this.startupFrames = null;
        }
        this.backpressurePaused = false;
        this.flush({ keepOverlap: false });
      }
      await this.processing;
      if (!this.detached) this.emitStopped();
    })().finally(() => {
      if (this.stopPromise === run) this.stopPromise = undefined;
    });
    this.stopPromise = run;
    return run;
  }

  async cleanup() {
    this.active = false;
    this.stopping = true;
    this.aborted = true;
    this.pendingBufferedPcm = [];
    if (this.startupFrames) {
      this.startupFrames.length = 0;
      this.startupFrames = null;
    }
    this.backpressurePaused = false;
    this.abortController.abort();
    this.jobs = [];
    this.inFlightJob = null;
    this.chunks = [];
    this.size = 0;
    this.speech = false;
    this.silence = 0;
    this.speechAt = null;
    this.overlapFrames = 0;
    this.lastTranscript = "";
    this.overlapAnchor = "";
    this.lastTurns = [];
    this.recentSpeakers = [];
    if (!this.detached) {
      await this.mic.release();
      this.emitStopped();
    }
  }
}
