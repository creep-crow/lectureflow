import {
  MicCapture,
  bytesToBase64,
  mapMicError,
  type CaptureHealthEvent,
} from "./mic-capture";

type Callbacks = {
  transcribe: (audio: string) => Promise<string>;
  /** `at` is the Date.now() wall-clock time when speech in this chunk began. */
  onFinal: (text: string, at?: number) => void;
  onInterim: (text: string) => void;
  onState: (s: "connecting" | "live" | "stopped") => void;
  onLevel: (n: number) => void;
  onError: (s: string) => void;
  onCaptureHealth?: (event: CaptureHealthEvent) => void;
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
  constructor(private callbacks: Callbacks) {
    this.mic = new MicCapture(callbacks.onLevel);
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
        onHealth: (event) => {
          if (!this.active) return;
          this.callbacks.onCaptureHealth?.(event);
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
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            result = await this.callbacks.transcribe(job.audio);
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
        this.jobs.shift();
        if (result.trim()) this.callbacks.onFinal(result.trim(), job.at);
      }
    })().finally(() => {
      this.processing = undefined;
      this.callbacks.onInterim("");
      if (!this.active) this.callbacks.onState("stopped");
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
    if (!this.active) return false;
    try {
      return await this.mic.rebind(deviceId);
    } catch (e) {
      throw mapMicError(e);
    }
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
