import { MicCapture, bytesToBase64, mapMicError } from "./mic-capture";

type Callbacks = {
  transcribe: (audio: string) => Promise<string>;
  /** `at` is the Date.now() wall-clock time when speech in this chunk began. */
  onFinal: (text: string, at?: number) => void;
  onInterim: (text: string) => void;
  onState: (s: "connecting" | "live" | "stopped") => void;
  onLevel: (n: number) => void;
  onError: (s: string) => void;
};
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
export type GeminiChunksOptions = {
  maxAttempts?: number;
  retryBaseDelayMs?: number;
  retryMaxDelayMs?: number;
  retryAfterMaxMs?: number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  now?: () => number;
};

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

function parseRetryAfterMs(error: unknown, now: number): number | undefined {
  if (!error || typeof error !== "object") return undefined;
  const record = error as {
    retryAfterMs?: unknown;
    retryAfter?: unknown;
    headers?: Headers | Record<string, string | undefined>;
  };
  if (
    typeof record.retryAfterMs === "number" &&
    Number.isFinite(record.retryAfterMs) &&
    record.retryAfterMs >= 0
  )
    return record.retryAfterMs;
  let raw: unknown = record.retryAfter;
  if (raw === undefined && record.headers) {
    if (typeof (record.headers as Headers).get === "function") {
      raw = (record.headers as Headers).get("retry-after") ?? undefined;
    } else {
      for (const [k, v] of Object.entries(record.headers)) {
        if (k.toLowerCase() === "retry-after") {
          raw = v;
          break;
        }
      }
    }
  }
  if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0)
    return Math.round(raw * 1000);
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    if (/^\d+(\.\d+)?$/.test(trimmed))
      return Math.round(Number(trimmed) * 1000);
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed)) return Math.max(0, parsed - now);
  }
  return undefined;
}

export class GeminiChunks {
  private mic: MicCapture;
  private active = false;
  private chunks: Uint8Array[] = [];
  private size = 0;
  private speech = false;
  private silence = 0;
  private speechAt = 0;
  private jobs: { audio: string; at: number }[] = [];
  private processing?: Promise<void>;
  private failed = false;
  private readonly maxAttempts: number;
  private readonly retryBaseDelayMs: number;
  private readonly retryMaxDelayMs: number;
  private readonly retryAfterMaxMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly random: () => number;
  private readonly now: () => number;
  constructor(
    private callbacks: Callbacks,
    options: GeminiChunksOptions = {},
  ) {
    this.mic = new MicCapture(callbacks.onLevel);
    this.maxAttempts = Math.max(1, options.maxAttempts ?? 3);
    this.retryBaseDelayMs = Math.max(0, options.retryBaseDelayMs ?? 250);
    this.retryMaxDelayMs = Math.max(
      this.retryBaseDelayMs,
      options.retryMaxDelayMs ?? 2_000,
    );
    this.retryAfterMaxMs = Math.max(
      this.retryMaxDelayMs,
      options.retryAfterMaxMs ?? 5_000,
    );
    this.sleep =
      options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.random = options.random ?? (() => Math.random());
    this.now = options.now ?? (() => Date.now());
  }
  async start(deviceId = "") {
    this.callbacks.onState("connecting");
    this.active = true;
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
          const bytesPerSecond = 16000 * 2;
          if (rawLevel > 0.004) {
            if (!this.speech)
              this.speechAt =
                Date.now() - Math.round((this.size / bytesPerSecond) * 1000);
            this.speech = true;
            this.silence = 0;
          } else this.silence += chunk.length;
          if (!this.speech && this.chunks.length > 3) {
            this.size -= this.chunks.shift()!.length;
          }
          if (
            this.speech &&
            (this.size >= bytesPerSecond * 6 ||
              (this.silence >= bytesPerSecond * 0.7 &&
                this.size >= bytesPerSecond))
          )
            this.flush();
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
  private flush() {
    if (this.speech && this.size > 0) {
      this.jobs.push({
        audio: wavBase64(this.chunks, 16000),
        at: this.speechAt || Date.now(),
      });
      this.callbacks.onInterim("正在识别这一段课堂语音…");
    }
    this.chunks = [];
    this.size = 0;
    this.speech = false;
    this.silence = 0;
    this.speechAt = 0;
    if (this.active && this.jobs.length > 5) {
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
        const job = this.jobs[0];
        let result: string | undefined;
        let error: unknown;
        for (let attempt = 0; attempt < this.maxAttempts; attempt++) {
          try {
            result = await this.callbacks.transcribe(job.audio);
            break;
          } catch (e) {
            error = e;
            if (!isRetryableChunkError(e)) break;
            if (attempt + 1 < this.maxAttempts && !this.failed) {
              const base = Math.min(
                this.retryMaxDelayMs,
                this.retryBaseDelayMs * 2 ** attempt,
              );
              const jittered = Math.round(base * (0.5 + 0.5 * this.random()));
              const status = (e as { status?: number } | null | undefined)
                ?.status;
              const retryAfterMs =
                status === 429 ? parseRetryAfterMs(e, this.now()) : undefined;
              const delay =
                retryAfterMs !== undefined
                  ? Math.max(
                      jittered,
                      Math.min(this.retryAfterMaxMs, retryAfterMs),
                    )
                  : jittered;
              if (delay > 0) await this.sleep(delay);
              if (this.failed) return;
            }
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
        this.jobs.shift();
        if (result.trim()) this.callbacks.onFinal(result.trim(), job.at);
      }
    })().finally(() => {
      this.processing = undefined;
      this.callbacks.onInterim("");
      if (!this.active) this.callbacks.onState("stopped");
    });
  }
  async stop() {
    await this.mic.flush();
    this.active = false;
    await this.mic.release();
    this.flush();
    await this.processing;
    this.callbacks.onState("stopped");
  }
  async cleanup() {
    this.active = false;
    this.failed = true;
    this.jobs = [];
    this.chunks = [];
    await this.mic.release();
    this.callbacks.onState("stopped");
  }
}
