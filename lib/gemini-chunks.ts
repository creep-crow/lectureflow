import { MicCapture, bytesToBase64, mapMicError } from "./mic-capture";

type Callbacks = {
  transcribe: (audio: string, previousTranscript?: string) => Promise<string>;
  /** `at` is the performance.now() monotonic time when speech in this chunk began. */
  onFinal: (text: string, at?: number) => void;
  onInterim: (text: string) => void;
  onState: (s: "connecting" | "live" | "stopped") => void;
  onLevel: (n: number) => void;
  onError: (s: string) => void;
};

const BYTES_PER_SECOND = 16000 * 2;
export const OVERLAP_FRAMES = 6;
/** Max raw PCM bytes whose 44-byte WAV + base64 encoding stays <= 800,000 bytes. */
export const MAX_JOB_PCM_BYTES = Math.floor(800000 / 4) * 3 - 44;
/** High safety ceiling (seconds) before pausing capture under prolonged backpressure. */
export const MAX_BUFFERED_SECONDS = 180;
const MAX_BUFFERED_BYTES = BYTES_PER_SECOND * MAX_BUFFERED_SECONDS;
const MAX_CONTEXT_CHARS = 500;
const MAX_OVERLAP_WORDS = 12;

type PendingJob = {
  chunks: Uint8Array[];
  size: number;
  at: number;
  hasOverlap: boolean;
};

function normalizeWord(token: string): string {
  return token.toLowerCase().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
}

export function trimOverlap(previous: string, current: string): string {
  const prevTokens = previous.trim().split(/\s+/).filter(Boolean);
  const currTokens = current.trim().split(/\s+/).filter(Boolean);
  if (!prevTokens.length || !currTokens.length) return current.trim();
  const maxLen = Math.min(
    prevTokens.length,
    currTokens.length,
    MAX_OVERLAP_WORDS,
  );
  for (let k = maxLen; k >= 1; k--) {
    let match = true;
    for (let i = 0; i < k; i++) {
      const a = normalizeWord(prevTokens[prevTokens.length - k + i]);
      const b = normalizeWord(currTokens[i]);
      if (!a || a !== b) {
        match = false;
        break;
      }
    }
    if (match) return currTokens.slice(k).join(" ");
  }
  return current.trim();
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
export class GeminiChunks {
  private mic: MicCapture;
  private active = false;
  private stopped = true;
  private stopPromise?: Promise<void>;
  private chunks: Uint8Array[] = [];
  private size = 0;
  private speech = false;
  private silence = 0;
  private speechAt: number | null = null;
  private overlapFrames = 0;
  private lastTranscript = "";
  private jobs: PendingJob[] = [];
  private processing?: Promise<void>;
  private failed = false;
  constructor(private callbacks: Callbacks) {
    this.mic = new MicCapture(callbacks.onLevel);
  }
  private emitStopped() {
    if (this.stopped) return;
    this.stopped = true;
    this.callbacks.onState("stopped");
  }
  async start(deviceId = "") {
    this.stopped = false;
    this.failed = false;
    this.callbacks.onState("connecting");
    this.active = true;
    this.overlapFrames = 0;
    this.lastTranscript = "";
    try {
      const started = await this.mic.start(deviceId, {
        onEnded: () => {
          this.callbacks.onError("麦克风已断开。");
          void this.stop();
        },
        onFrame: (chunk, level, rawLevel) => {
          if (!this.active) return;
          this.chunks.push(chunk);
          this.size += chunk.length;
          this.callbacks.onLevel(level);
          if (rawLevel > 0.004) {
            if (!this.speech)
              this.speechAt =
                performance.now() -
                Math.round((this.size / BYTES_PER_SECOND) * 1000);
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
            this.flush(forced);
          }
        },
      });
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
  private flush(carryOverlap = false) {
    if (this.speech && this.size > 0) {
      const chunksToSend = this.chunks.slice();
      const sizeToSend = this.size;
      const at = this.speechAt ?? performance.now();
      const overlapCount = this.overlapFrames;
      const hasOverlap = overlapCount > 0;
      const tail = this.jobs.at(-1);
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
    if (carryOverlap && this.active && this.chunks.length > 0) {
      const overlap = this.chunks.slice(-OVERLAP_FRAMES);
      this.chunks = overlap;
      this.size = overlap.reduce((n, c) => n + c.length, 0);
      this.overlapFrames = overlap.length;
    } else {
      this.chunks = [];
      this.size = 0;
      this.overlapFrames = 0;
    }
    this.speech = false;
    this.silence = 0;
    this.speechAt = null;
    const queuedBytes = this.jobs.reduce((n, j) => n + j.size, 0);
    if (this.active && queuedBytes > MAX_BUFFERED_BYTES) {
      this.callbacks.onError(
        "转写速度落后于录音，已暂停采集并处理剩余音频。处理完成后可继续听讲。",
      );
      this.active = false;
      void this.mic.release();
    }
    this.pump();
  }
  private pump() {
    if (this.processing) return;
    this.processing = (async () => {
      while (this.jobs.length && !this.failed) {
        const job = this.jobs.shift()!;
        const audio = wavBase64(job.chunks, 16000);
        const previousTranscript = this.lastTranscript
          ? formatPreviousTranscript(this.lastTranscript)
          : undefined;
        let result: string | undefined;
        let error: unknown;
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            result = await this.callbacks.transcribe(audio, previousTranscript);
            break;
          } catch (e) {
            error = e;
          }
        }
        if (this.failed) return;
        if (result === undefined) {
          this.failed = true;
          this.active = false;
          void this.mic.release();
          this.callbacks.onError(
            (error instanceof Error ? error.message : "转写失败") +
              " 采集已停止，本次未完成的音频未保存。",
          );
          this.jobs = [];
          break;
        }
        const raw = result.trim();
        if (raw) {
          const emitted =
            job.hasOverlap && this.lastTranscript
              ? trimOverlap(this.lastTranscript, raw)
              : raw;
          if (emitted) {
            this.lastTranscript = raw;
            this.callbacks.onFinal(emitted, job.at);
          }
        }
      }
    })().finally(() => {
      this.processing = undefined;
      this.callbacks.onInterim("");
      if (!this.active) this.emitStopped();
    });
  }
  async stop() {
    if (this.stopPromise) return this.stopPromise;
    if (this.stopped) return;
    this.stopPromise = (async () => {
      if (this.active) {
        await this.mic.flush();
        this.active = false;
        await this.mic.release();
        this.flush(false);
      }
      await this.processing;
      this.emitStopped();
    })().finally(() => {
      this.stopPromise = undefined;
    });
    return this.stopPromise;
  }
  async cleanup() {
    this.active = false;
    this.failed = true;
    this.jobs = [];
    this.chunks = [];
    this.size = 0;
    this.speech = false;
    this.silence = 0;
    this.speechAt = null;
    this.overlapFrames = 0;
    this.lastTranscript = "";
    await this.mic.release();
    this.emitStopped();
  }
}
