import {
  MicCapture,
  bytesToBase64,
  mapMicError,
  type CaptureHealthEvent,
  type MicCaptureOptions,
} from "./mic-capture";

type Callbacks = {
  token: (
    signal?: AbortSignal,
  ) => Promise<{ token: string; model: string; config: unknown }>;
  onFinal: (text: string, at?: number) => void;
  onInterim: (text: string) => void;
  onState: (s: "connecting" | "live" | "reconnecting" | "stopped") => void;
  onLevel: (n: number) => void;
  onError: (s: string) => void;
  onCaptureHealth?: (event: CaptureHealthEvent) => void;
};
export type GeminiLiveOptions = {
  silenceThreshold?: number;
  hangoverMs?: number;
  preRollFrames?: number;
  maxSessionReconnects?: number;
  reconnectWindowMs?: number;
  maxReconnectsPerWindow?: number;
  reconnectBaseDelayMs?: number;
  reconnectMaxDelayMs?: number;
  finalizationTimeoutMs?: number;
  reconnectFlushTimeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  random?: () => number;
  mic?: MicCaptureOptions;
};

const PCM_BYTES_PER_SECOND = 16000 * 2;

function appendTranscription(existing: string, chunk: string): string {
  if (!chunk) return existing;
  if (!existing) return chunk;
  if (
    /\s$/.test(existing) ||
    /^\s/.test(chunk) ||
    /^[.,!?;:)\]}'"，。！？；：）】》]/.test(chunk)
  ) {
    return existing + chunk;
  }
  return `${existing} ${chunk}`;
}

function isPermanentClientError(error: unknown): boolean {
  const record = error as
    | { status?: number; upstreamCategory?: string }
    | null
    | undefined;
  if (record?.upstreamCategory === "permanent") return true;
  const status = record?.status;
  return (
    status === 400 || status === 401 || status === 403 || status === 404
  );
}

export class GeminiLive {
  private mic: MicCapture;
  private socket?: WebSocket;
  private active = false;
  private stopping = false;
  private ready = false;
  private reconnecting = false;
  private reconnectPromise?: Promise<void>;
  private pending: string[] = [];
  private pendingTranscription = "";
  private timer?: ReturnType<typeof setTimeout>;
  private finalizationTimer?: ReturnType<typeof setTimeout>;
  private resolveFinalization?: () => void;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private reconnectWake?: () => void;
  private connectingReject?: (e: Error) => void;
  private speaking = false;
  private silenceBytes = 0;
  private preRoll: Uint8Array[] = [];
  private sessionReconnects = 0;
  private reconnectTimestamps: number[] = [];
  private tokenAbort?: AbortController;
  private terminalError?: string;
  private stopPromise?: Promise<void>;
  private cleanupPromise?: Promise<void>;
  private readonly silenceThreshold: number;
  private readonly hangoverBytes: number;
  private readonly preRollFrames: number;
  private readonly maxSessionReconnects: number;
  private readonly reconnectWindowMs: number;
  private readonly maxReconnectsPerWindow: number;
  private readonly reconnectBaseDelayMs: number;
  private readonly reconnectMaxDelayMs: number;
  private readonly finalizationTimeoutMs: number;
  private readonly reconnectFlushTimeoutMs: number;
  private readonly customSleep?: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly random: () => number;

  constructor(
    private callbacks: Callbacks,
    options: GeminiLiveOptions = {},
  ) {
    this.mic = new MicCapture(callbacks.onLevel, options.mic);
    this.silenceThreshold = options.silenceThreshold ?? 0.004;
    const hangoverMs = options.hangoverMs ?? 800;
    this.hangoverBytes = Math.max(
      0,
      Math.round((PCM_BYTES_PER_SECOND * hangoverMs) / 1000),
    );
    this.preRollFrames = Math.max(0, options.preRollFrames ?? 3);
    this.maxSessionReconnects = Math.max(
      0,
      options.maxSessionReconnects ?? 10,
    );
    this.reconnectWindowMs = Math.max(1, options.reconnectWindowMs ?? 60_000);
    this.maxReconnectsPerWindow = Math.max(
      0,
      options.maxReconnectsPerWindow ?? 4,
    );
    this.reconnectBaseDelayMs = Math.max(
      0,
      options.reconnectBaseDelayMs ?? 500,
    );
    this.reconnectMaxDelayMs = Math.max(
      this.reconnectBaseDelayMs,
      options.reconnectMaxDelayMs ?? 4_000,
    );
    this.finalizationTimeoutMs = options.finalizationTimeoutMs ?? 1500;
    this.reconnectFlushTimeoutMs = options.reconnectFlushTimeoutMs ?? 5000;
    this.customSleep = options.sleep;
    this.now = options.now ?? (() => Date.now());
    this.random = options.random ?? (() => Math.random());
  }

  private resetSilenceGate() {
    this.speaking = false;
    this.silenceBytes = 0;
    this.preRoll = [];
  }

  private sendAudioFrame(bytes: Uint8Array) {
    if (!this.active || this.stopping) return;
    const packet = JSON.stringify({
      realtimeInput: {
        audio: {
          data: bytesToBase64(bytes),
          mimeType: "audio/pcm;rate=16000",
        },
      },
    });
    if (this.ready && this.socket?.readyState === WebSocket.OPEN)
      this.socket.send(packet);
    else {
      this.pending.push(packet);
      if (this.pending.length > 80)
        this.fail(
          "连接中断超过 10 秒，已停止采集。请重试，避免遗漏课堂内容。",
        );
    }
  }

  private waitReconnect(ms: number): Promise<void> {
    if (this.customSleep) return this.customSleep(ms);
    if (ms <= 0) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        if (this.reconnectTimer) {
          clearTimeout(this.reconnectTimer);
          this.reconnectTimer = undefined;
        }
        if (this.reconnectWake === done) this.reconnectWake = undefined;
        resolve();
      };
      this.reconnectWake = done;
      this.reconnectTimer = setTimeout(done, ms);
    });
  }

  async start(deviceId = "") {
    this.terminalError = undefined;
    this.pendingTranscription = "";
    this.active = true;
    this.stopping = false;
    this.resetSilenceGate();
    this.sessionReconnects = 0;
    this.reconnectTimestamps = [];
    this.callbacks.onState("connecting");
    try {
      await this.connect(false);
      if (!this.active) {
        if (this.cleanupPromise) await this.cleanupPromise;
        return;
      }
      const started = await this.mic.start(deviceId, {
        onEnded: () => this.fail("麦克风已断开，请重新选择设备。"),
        onHealth: (event) => {
          if (!this.active || this.stopping) return;
          if (event.state === "stalled") {
            this.resetSilenceGate();
          }
          this.callbacks.onCaptureHealth?.(event);
        },
        onFrame: (bytes, level, rawLevel) => {
          if (!this.active || this.stopping) return;
          this.callbacks.onLevel(level);
          if (rawLevel > this.silenceThreshold) {
            if (!this.speaking) {
              this.speaking = true;
              const buffered = this.preRoll;
              this.preRoll = [];
              for (const frame of buffered) {
                this.sendAudioFrame(frame);
                if (!this.active || this.stopping) return;
              }
            }
            this.silenceBytes = 0;
            this.sendAudioFrame(bytes);
            return;
          }
          if (this.speaking) {
            if (this.hangoverBytes <= 0) {
              this.speaking = false;
              this.silenceBytes = 0;
            } else {
              this.sendAudioFrame(bytes);
              this.silenceBytes += bytes.length;
              if (this.silenceBytes >= this.hangoverBytes) {
                this.speaking = false;
                this.silenceBytes = 0;
                this.preRoll = [];
              }
              return;
            }
          }
          if (this.preRollFrames > 0) {
            this.preRoll.push(bytes);
            if (this.preRoll.length > this.preRollFrames) this.preRoll.shift();
          }
        },
      });
      if (!started || !this.active) {
        if (started) await this.mic.release();
        if (this.cleanupPromise) await this.cleanupPromise;
        else if (this.socket) await this.cleanup(this.terminalError);
        return;
      }
      if (this.ready && !this.reconnecting && !this.stopping) {
        this.callbacks.onState("live");
      }
    } catch (e) {
      await this.cleanup(this.terminalError);
      throw mapMicError(e);
    }
  }
  private fetchToken(): Promise<{
    token: string;
    model: string;
    config: unknown;
  }> {
    const controller = new AbortController();
    this.tokenAbort = controller;
    return new Promise((resolve, reject) => {
      let settled = false;
      const onAbort = (error: Error) => {
        controller.abort(error);
        finish(() => reject(error));
      };
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        if (this.tokenAbort === controller) this.tokenAbort = undefined;
        if (this.connectingReject === onAbort)
          this.connectingReject = undefined;
        fn();
      };
      this.connectingReject = onAbort;
      Promise.resolve()
        .then(() => this.callbacks.token(controller.signal))
        .then(
          (session) => finish(() => resolve(session)),
          (error) => finish(() => reject(error)),
        );
    });
  }
  private async connect(emitLive = true) {
    const session = await this.fetchToken();
    if (!this.active) return;
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(
        "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1alpha.GenerativeService.BidiGenerateContentConstrained?access_token=" +
          encodeURIComponent(session.token),
      );
      this.socket = ws;
      let settled = false;
      const fail = (error: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(this.timer);
        this.timer = undefined;
        if (this.connectingReject === fail) this.connectingReject = undefined;
        ws.onclose = null;
        ws.close();
        reject(error);
      };
      this.connectingReject = fail;
      this.timer = setTimeout(
        () => fail(new Error("Gemini 连接超时，请检查网络和模型权限。")),
        15000,
      );
      ws.onopen = () =>
        ws.send(
          JSON.stringify({
            setup: {
              model: "models/" + session.model,
              generationConfig: { responseModalities: ["TEXT"] },
              inputAudioTranscription: { languageCodes: ["en-US"] },
            },
          }),
        );
      let receive = Promise.resolve();
      ws.onmessage = (event) => {
        receive = receive
          .then(async () => {
            const raw =
              typeof event.data === "string"
                ? event.data
                : await (event.data as Blob).text();
            if (this.socket !== ws) return;
            const message = JSON.parse(raw);
            if (message.error) {
              const error = new Error(
                "Gemini 拒绝了实时会话，请检查模型名称、密钥权限及额度。",
              );
              if (!settled) fail(error);
              else this.fail(error.message);
              return;
            }
            if (message.setupComplete) {
              settled = true;
              clearTimeout(this.timer);
              this.timer = undefined;
              if (this.connectingReject === fail)
                this.connectingReject = undefined;
              this.ready = true;
              if (emitLive && !this.stopping) this.callbacks.onState("live");
              for (const packet of this.pending) ws.send(packet);
              this.pending = [];
              resolve();
            }
            const content = message.serverContent;
            if (content?.interimInputTranscription?.text)
              this.callbacks.onInterim(content.interimInputTranscription.text);
            const transcription = content?.inputTranscription;
            if (transcription) {
              if (transcription.text) {
                this.pendingTranscription = appendTranscription(
                  this.pendingTranscription,
                  transcription.text,
                );
              }
              if (transcription.finished === false) {
                if (this.pendingTranscription) {
                  this.callbacks.onInterim(this.pendingTranscription);
                }
              } else if (
                transcription.finished === true ||
                transcription.text
              ) {
                this.flushPendingTranscription();
              }
            }
            if (content?.turnComplete) {
              this.flushPendingTranscription();
            }
            if (content?.turnComplete || transcription?.finished === true) {
              this.resolveFinalization?.();
            }
            if (message.goAway && this.active && !this.stopping) {
              this.callbacks.onState("reconnecting");
            }
          })
          .catch(() => this.fail("Gemini 返回了无法解析的数据，已停止采集。"));
      };
      ws.onerror = () => {
        if (!settled)
          fail(
            new Error("无法连接 Gemini，请检查网络能否访问 Google AI Studio。"),
          );
      };
      ws.onclose = () => {
        this.ready = false;
        if (!settled) {
          fail(new Error("Gemini 会话未能建立，请检查模型权限。"));
          return;
        }
        if (this.resolveFinalization || this.pendingTranscription) {
          void receive.finally(() => {
            if (this.socket === ws) this.flushPendingTranscription();
            this.resolveFinalization?.();
          });
        }
        if (this.active && !this.stopping) void this.reconnect();
      };
    });
  }
  private reconnect() {
    if (this.reconnecting || !this.active) return;
    this.reconnecting = true;
    this.ready = false;
    this.callbacks.onState("reconnecting");
    const task = (async () => {
      let last: unknown;
      for (let i = 0; i < 3 && this.active; i++) {
        if (this.sessionReconnects >= this.maxSessionReconnects) {
          if (!this.stopping) {
            this.fail(
              "实时连接频繁断开，已达到本次会话重连上限，请检查网络或密钥后重试。",
            );
          }
          return;
        }
        const currentTime = this.now();
        this.reconnectTimestamps = this.reconnectTimestamps.filter(
          (t) => currentTime - t < this.reconnectWindowMs,
        );
        if (this.reconnectTimestamps.length >= this.maxReconnectsPerWindow) {
          if (!this.stopping) {
            this.fail(
              "实时连接在短时间内多次断开，已停止自动重连，请稍后重试。",
            );
          }
          return;
        }
        const recentCount = this.reconnectTimestamps.length;
        // Leave an isolated first recovery immediate; back off subsequent or repeated disconnects.
        if (i > 0 || recentCount > 0) {
          const step = Math.max(i, recentCount) - 1;
          const base = Math.min(
            this.reconnectMaxDelayMs,
            this.reconnectBaseDelayMs * 2 ** step,
          );
          const delay = Math.round(base * (0.5 + 0.5 * this.random()));
          if (delay > 0) await this.waitReconnect(delay);
        }
        if (!this.active) return;
        this.sessionReconnects++;
        this.reconnectTimestamps.push(this.now());
        try {
          await this.connect(true);
          return;
        } catch (e) {
          last = e;
          if (isPermanentClientError(e)) break;
        }
      }
      if (this.active && !this.stopping)
        this.fail(last instanceof Error ? last.message : "实时连接已断开。");
    })().finally(() => {
      this.reconnecting = false;
      if (this.reconnectPromise === task) this.reconnectPromise = undefined;
    });
    this.reconnectPromise = task;
    return task;
  }
  private async waitForReconnectFlush(): Promise<boolean> {
    const pending = this.reconnectPromise;
    if (!pending)
      return (
        this.ready &&
        this.socket?.readyState === WebSocket.OPEN &&
        this.pending.length === 0
      );
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = await Promise.race([
      pending.then(() => false),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(
          () => resolve(true),
          this.reconnectFlushTimeoutMs,
        );
      }),
    ]);
    clearTimeout(timer);
    if (timedOut) return false;
    return (
      this.ready &&
      this.socket?.readyState === WebSocket.OPEN &&
      this.pending.length === 0
    );
  }
  private flushPendingTranscription() {
    const text = this.pendingTranscription.trim();
    this.pendingTranscription = "";
    if (!text) return;
    this.callbacks.onFinal(text);
    this.callbacks.onInterim("");
  }
  private waitForFinalization(): Promise<void> {
    return new Promise<void>((resolve) => {
      this.resolveFinalization = () => {
        clearTimeout(this.finalizationTimer);
        this.finalizationTimer = undefined;
        this.resolveFinalization = undefined;
        resolve();
      };
      this.finalizationTimer = setTimeout(() => {
        this.flushPendingTranscription();
        this.resolveFinalization?.();
      }, this.finalizationTimeoutMs);
    });
  }
  private fail(message: string) {
    if (this.terminalError === undefined) {
      this.terminalError = message;
      this.callbacks.onError(message);
    }
    void this.cleanup(message);
  }
  getActiveDeviceId(): string {
    return this.mic.getActiveDeviceId();
  }
  async resumeCapture(): Promise<boolean> {
    if (!this.active || this.stopping) return false;
    return this.mic.resume();
  }
  async rebindMic(deviceId = ""): Promise<boolean> {
    if (!this.active || this.stopping) return false;
    this.resetSilenceGate();
    try {
      return await this.mic.rebind(deviceId);
    } catch (e) {
      throw mapMicError(e);
    }
  }
  stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    if (this.cleanupPromise) return this.cleanupPromise;
    if (!this.active) return Promise.resolve();
    const run = (async () => {
      await this.mic.flush();
      this.mic.stopTracks();
      if (!this.active) return;
      this.stopping = true;
      if (
        this.reconnecting &&
        this.pending.length > 0 &&
        this.reconnectPromise
      ) {
        const flushed = await this.waitForReconnectFlush();
        if (!flushed) {
          if (!this.active) {
            if (this.cleanupPromise) await this.cleanupPromise;
            return;
          }
          const message = "重连未能完成，停止前缓存的部分语音未能发送。";
          if (this.terminalError === undefined) {
            this.terminalError = message;
            this.callbacks.onError(message);
          }
          await this.cleanup(message);
          return;
        }
      }
      this.active = false;
      if (this.ready && this.socket?.readyState === WebSocket.OPEN) {
        const finalized = this.waitForFinalization();
        this.socket.send(
          JSON.stringify({ realtimeInput: { audioStreamEnd: true } }),
        );
        await finalized;
      }
      await this.cleanup();
    })().finally(() => {
      if (this.stopPromise === run) this.stopPromise = undefined;
    });
    this.stopPromise = run;
    return run;
  }
  cleanup(reason?: string): Promise<void> {
    if (this.cleanupPromise) return this.cleanupPromise;
    const run = this.performCleanup(reason).finally(() => {
      if (this.cleanupPromise === run) this.cleanupPromise = undefined;
    });
    this.cleanupPromise = run;
    return run;
  }
  private async performCleanup(reason?: string) {
    this.active = false;
    this.stopping = false;
    this.ready = false;
    this.pendingTranscription = "";
    clearTimeout(this.timer);
    this.timer = undefined;
    this.resolveFinalization?.();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    const wake = this.reconnectWake;
    this.reconnectWake = undefined;
    wake?.();
    const rejectError = new Error(
      reason ?? this.terminalError ?? "连接已取消。",
    );
    const tokenAbort = this.tokenAbort;
    this.tokenAbort = undefined;
    tokenAbort?.abort(rejectError);
    const rejectConnecting = this.connectingReject;
    this.connectingReject = undefined;
    rejectConnecting?.(rejectError);
    if (this.socket) {
      this.socket.onclose = null;
      this.socket.close();
      this.socket = undefined;
    }
    await this.mic.release();
    this.pending = [];
    this.resetSilenceGate();
    this.callbacks.onState("stopped");
  }
}
