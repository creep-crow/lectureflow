import { MicCapture, bytesToBase64, mapMicError } from "./mic-capture";

type Callbacks = {
  token: () => Promise<{ token: string; model: string; config: unknown }>;
  onFinal: (text: string, at?: number) => void;
  onInterim: (text: string) => void;
  onState: (s: "connecting" | "live" | "reconnecting" | "stopped") => void;
  onLevel: (n: number) => void;
  onError: (s: string) => void;
};

export type GeminiLiveOptions = {
  ringBufferCapacity?: number;
  connectTimeoutMs?: number;
  reconnectBudgetMs?: number;
  initialBackoffMs?: number;
  maxBackoffMs?: number;
  watchdogIntervalMs?: number;
  stallTimeoutMs?: number;
  bufferedStallTimeoutMs?: number;
  maxBufferedAmountBytes?: number;
  speechLevelThreshold?: number;
  handoffOverlapFrames?: number;
};

type ResolvedOptions = Required<GeminiLiveOptions>;

const DEFAULT_OPTIONS: ResolvedOptions = {
  ringBufferCapacity: 480, // 480 * 128ms = 61.44s (~2.7 MiB peak base64 JSON)
  connectTimeoutMs: 15000,
  reconnectBudgetMs: 60000,
  initialBackoffMs: 500,
  maxBackoffMs: 5000,
  watchdogIntervalMs: 2000,
  stallTimeoutMs: 15000,
  bufferedStallTimeoutMs: 10000,
  maxBufferedAmountBytes: 256 * 1024,
  speechLevelThreshold: 0.02,
  handoffOverlapFrames: 2,
};

const FINAL_DEDUP_WINDOW_MS = 5000;

export class AudioRingBuffer {
  private buffer: (string | undefined)[];
  private head = 0;
  private tail = 0;
  private count = 0;
  private droppedFrames = 0;

  constructor(public readonly capacity: number = DEFAULT_OPTIONS.ringBufferCapacity) {
    this.buffer = new Array<string | undefined>(Math.max(1, capacity));
  }

  get length(): number {
    return this.count;
  }

  get dropped(): number {
    return this.droppedFrames;
  }

  push(packet: string): void {
    this.buffer[this.tail] = packet;
    this.tail = (this.tail + 1) % this.buffer.length;
    if (this.count === this.buffer.length) {
      this.head = (this.head + 1) % this.buffer.length;
      this.droppedFrames++;
    } else {
      this.count++;
    }
  }

  drain(): string[] {
    if (this.count === 0) return [];
    const out = new Array<string>(this.count);
    for (let i = 0; i < this.count; i++) {
      const idx = (this.head + i) % this.buffer.length;
      out[i] = this.buffer[idx] as string;
      this.buffer[idx] = undefined;
    }
    this.head = 0;
    this.tail = 0;
    this.count = 0;
    return out;
  }

  clear(): void {
    this.buffer.fill(undefined);
    this.head = 0;
    this.tail = 0;
    this.count = 0;
    this.droppedFrames = 0;
  }
}

class ResumptionRejectedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ResumptionRejectedError";
  }
}

export class GeminiLive {
  private mic: MicCapture;
  private options: ResolvedOptions;
  private socket?: WebSocket;
  private standbySocket?: WebSocket;
  private active = false;
  private ready = false;
  private reconnecting = false;
  private handoffInProgress = false;
  private ringBuffer: AudioRingBuffer;
  private handoffOverlap: string[] = [];
  private resumeHandle?: string;
  private latestInterim = "";
  private pendingInterim = "";
  private lastFinalText = "";
  private lastFinalAt = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private standbyTimer?: ReturnType<typeof setTimeout>;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private reconnectSleepResolve?: () => void;
  private watchdogTimer?: ReturnType<typeof setInterval>;
  private connectingReject?: (e: Error) => void;
  private standbyReject?: (e: Error) => void;
  private lastServerMessageAt = 0;
  private activeSpeechSince: number | null = null;
  private bufferedStallSince: number | null = null;
  private lastBufferedAmount = 0;

  constructor(private callbacks: Callbacks, options?: GeminiLiveOptions) {
    this.options = { ...DEFAULT_OPTIONS, ...options };
    this.ringBuffer = new AudioRingBuffer(this.options.ringBufferCapacity);
    this.mic = new MicCapture(callbacks.onLevel);
  }

  async start(deviceId = "") {
    this.active = true;
    this.callbacks.onState("connecting");
    try {
      const started = await this.mic.start(deviceId, {
        onEnded: () => this.fail("麦克风已断开，请重新选择设备。"),
        onFrame: (bytes, level) => {
          if (!this.active) return;
          const packet = JSON.stringify({
            realtimeInput: {
              audio: {
                data: bytesToBase64(bytes),
                mimeType: "audio/pcm;rate=16000",
              },
            },
          });
          this.callbacks.onLevel(level);
          if (this.ready && this.socket?.readyState === WebSocket.OPEN) {
            if (this.sendPacket(this.socket, packet)) {
              if (level >= this.options.speechLevelThreshold && this.activeSpeechSince === null) {
                this.activeSpeechSince = Date.now();
              }
              if (this.handoffInProgress && this.options.handoffOverlapFrames > 0) {
                this.handoffOverlap.push(packet);
                if (this.handoffOverlap.length > this.options.handoffOverlapFrames) {
                  this.handoffOverlap.shift();
                }
              }
            } else {
              this.ringBuffer.push(packet);
            }
          } else {
            this.ringBuffer.push(packet);
          }
        },
      });
      if (!started || !this.active) {
        if (started) await this.mic.release();
        return;
      }
      await this.connect();
    } catch (e) {
      await this.cleanup();
      throw mapMicError(e);
    }
  }

  private sendPacket(ws: WebSocket, packet: string): boolean {
    if (ws.readyState !== WebSocket.OPEN) return false;
    try {
      ws.send(packet);
      return true;
    } catch {
      return false;
    }
  }

  private flushPackets(ws: WebSocket, packets: string[]): void {
    for (let i = 0; i < packets.length; i++) {
      if (!this.sendPacket(ws, packets[i])) {
        for (let j = i; j < packets.length; j++) {
          this.ringBuffer.push(packets[j]);
        }
        return;
      }
    }
  }

  private buildSetupPayload(model: string, handle?: string): string {
    return JSON.stringify({
      setup: {
        model: "models/" + model,
        generationConfig: { responseModalities: ["TEXT"] },
        inputAudioTranscription: { languageCodes: ["en-US"] },
        sessionResumption: handle ? { handle } : {},
      },
    });
  }

  private emitFinalText(text: string): void {
    const trimmed = text.trim();
    if (!trimmed) return;
    const now = Date.now();
    if (
      trimmed === this.lastFinalText &&
      now - this.lastFinalAt < FINAL_DEDUP_WINDOW_MS
    ) {
      this.latestInterim = "";
      this.pendingInterim = "";
      this.callbacks.onInterim("");
      return;
    }
    this.lastFinalText = trimmed;
    this.lastFinalAt = now;
    this.latestInterim = "";
    this.pendingInterim = "";
    this.callbacks.onFinal(text);
    this.callbacks.onInterim("");
  }

  private commitPendingInterim(): void {
    const text = (this.latestInterim || this.pendingInterim).trim();
    this.latestInterim = "";
    this.pendingInterim = "";
    if (text) {
      this.emitFinalText(text);
    } else {
      this.callbacks.onInterim("");
    }
  }

  private handleDisconnectInterim(canResume: boolean): void {
    if (!canResume) {
      this.commitPendingInterim();
      return;
    }
    if (this.latestInterim.trim()) {
      this.pendingInterim = this.latestInterim;
    }
    this.latestInterim = "";
    this.callbacks.onInterim("");
  }

  private resetWatchdogState(): void {
    this.lastServerMessageAt = Date.now();
    this.activeSpeechSince = null;
    this.bufferedStallSince = null;
    this.lastBufferedAmount = 0;
  }

  private startWatchdog(): void {
    this.stopWatchdog();
    this.resetWatchdogState();
    this.watchdogTimer = setInterval(() => {
      if (!this.active || !this.ready || !this.socket) return;
      if (this.socket.readyState !== WebSocket.OPEN) return;
      const now = Date.now();

      // 1. Check inbound server activity during active speech.
      if (
        this.activeSpeechSince !== null &&
        now - this.activeSpeechSince >= this.options.stallTimeoutMs &&
        now - this.lastServerMessageAt >= this.options.stallTimeoutMs
      ) {
        this.handleStalledSocket();
        return;
      }

      // 2. Check outbound socket backpressure (bufferedAmount not draining).
      const buffered =
        typeof this.socket.bufferedAmount === "number"
          ? this.socket.bufferedAmount
          : 0;
      if (
        buffered > 0 &&
        (buffered >= this.options.maxBufferedAmountBytes ||
          buffered >= this.lastBufferedAmount)
      ) {
        if (this.bufferedStallSince === null) {
          this.bufferedStallSince = now;
        } else if (
          now - this.bufferedStallSince >= this.options.bufferedStallTimeoutMs
        ) {
          this.handleStalledSocket();
          return;
        }
      } else {
        this.bufferedStallSince = null;
      }
      this.lastBufferedAmount = buffered;
    }, this.options.watchdogIntervalMs);
  }

  private stopWatchdog(): void {
    if (this.watchdogTimer !== undefined) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = undefined;
    }
    this.activeSpeechSince = null;
    this.bufferedStallSince = null;
    this.lastBufferedAmount = 0;
  }

  private handleStalledSocket(): void {
    if (!this.active) return;
    this.stopWatchdog();
    this.ready = false;
    const stalled = this.socket;
    this.socket = undefined;
    if (stalled) {
      stalled.onclose = null;
      stalled.onmessage = null;
      stalled.onerror = null;
      stalled.close();
    }
    this.handleDisconnectInterim(Boolean(this.resumeHandle));
    if (!this.handoffInProgress) {
      void this.reconnect();
    } else {
      this.callbacks.onState("reconnecting");
    }
  }

  private handleServerMessage(message: Record<string, unknown>): void {
    this.lastServerMessageAt = Date.now();
    this.activeSpeechSince = null;

    const resumption = message.sessionResumptionUpdate as
      | { newHandle?: string; resumable?: boolean }
      | undefined;
    if (
      resumption?.resumable &&
      typeof resumption.newHandle === "string" &&
      resumption.newHandle
    ) {
      this.resumeHandle = resumption.newHandle;
    }

    const content = message.serverContent as
      | {
          interimInputTranscription?: { text?: string };
          inputTranscription?: { text?: string };
        }
      | undefined;

    if (content?.interimInputTranscription?.text) {
      this.latestInterim = content.interimInputTranscription.text;
      this.pendingInterim = "";
      this.callbacks.onInterim(this.latestInterim);
    }
    if (content?.inputTranscription?.text) {
      // The dedicated transcribe-live model emits finalized utterances here.
      // Speculative updates belong only in interimInputTranscription.
      this.emitFinalText(content.inputTranscription.text);
    }
    if (message.goAway && this.active) {
      void this.startProactiveHandoff();
    }
  }

  private async connect() {
    const session = await this.callbacks.token();
    if (!this.active) return;
    const usedHandle = this.resumeHandle;
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(
        "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1alpha.GenerativeService.BidiGenerateContentConstrained?access_token=" +
          encodeURIComponent(session.token),
      );
      this.socket = ws;
      let settled = false;
      const failConnect = (error: Error, rejectedResumption = false) => {
        if (settled) return;
        settled = true;
        clearTimeout(this.timer);
        this.connectingReject = undefined;
        if (this.socket === ws) this.socket = undefined;
        ws.onclose = null;
        ws.onmessage = null;
        ws.onerror = null;
        ws.close();
        if (usedHandle && rejectedResumption) {
          this.resumeHandle = undefined;
          reject(new ResumptionRejectedError(error.message));
          return;
        }
        reject(error);
      };
      this.connectingReject = (err) => failConnect(err);
      this.timer = setTimeout(
        () =>
          failConnect(
            new Error("Gemini 连接超时，请检查网络和模型权限。"),
          ),
        this.options.connectTimeoutMs,
      );
      ws.onopen = () => {
        if (this.socket !== ws || !this.active) return;
        ws.send(this.buildSetupPayload(session.model, usedHandle));
      };
      let receive = Promise.resolve();
      ws.onmessage = (event) => {
        receive = receive
          .then(async () => {
            const raw =
              typeof event.data === "string"
                ? event.data
                : await (event.data as Blob).text();
            if (this.socket !== ws) return;
            const message = JSON.parse(raw) as Record<string, unknown>;
            if (message.error) {
              const error = new Error(
                "Gemini 拒绝了实时会话，请检查模型名称、密钥权限及额度。",
              );
              if (!settled) failConnect(error, Boolean(usedHandle));
              else this.fail(error.message);
              return;
            }
            if (message.setupComplete) {
              settled = true;
              clearTimeout(this.timer);
              this.connectingReject = undefined;
              this.ready = true;
              this.startWatchdog();
              this.callbacks.onState("live");
              this.flushPackets(ws, this.ringBuffer.drain());
              resolve();
            }
            this.handleServerMessage(message);
          })
          .catch(() => this.fail("Gemini 返回了无法解析的数据，已停止采集。"));
      };
      ws.onerror = () => {
        if (!settled)
          failConnect(
            new Error("无法连接 Gemini，请检查网络能否访问 Google AI Studio。"),
          );
      };
      ws.onclose = (event?: CloseEvent) => {
        if (this.socket !== ws) return;
        const code = event?.code;
        this.ready = false;
        this.stopWatchdog();
        if (!settled) {
          failConnect(
            new Error("Gemini 会话未能建立，请检查模型权限。"),
            Boolean(usedHandle) && code === 1008,
          );
          return;
        }
        this.socket = undefined;
        if (code === 1008) {
          this.resumeHandle = undefined;
        }
        if (this.active) {
          this.handleDisconnectInterim(Boolean(this.resumeHandle));
          if (this.handoffInProgress) {
            this.callbacks.onState("reconnecting");
          } else {
            void this.reconnect();
          }
        }
      };
    });
  }

  private abortStandby(): void {
    clearTimeout(this.standbyTimer);
    this.standbyTimer = undefined;
    this.standbyReject?.(new Error("备用连接已取消。"));
    this.standbyReject = undefined;
    if (this.standbySocket) {
      this.standbySocket.onclose = null;
      this.standbySocket.onmessage = null;
      this.standbySocket.onerror = null;
      this.standbySocket.close();
      this.standbySocket = undefined;
    }
    this.handoffInProgress = false;
    this.handoffOverlap = [];
  }

  private async openStandbySocket(usedHandle?: string): Promise<void> {
    const session = await this.callbacks.token();
    if (!this.active || !this.handoffInProgress) return;
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(
        "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1alpha.GenerativeService.BidiGenerateContentConstrained?access_token=" +
          encodeURIComponent(session.token),
      );
      this.standbySocket = ws;
      let settled = false;
      const failStandby = (error: Error, rejectedResumption = false) => {
        if (settled) return;
        settled = true;
        clearTimeout(this.standbyTimer);
        this.standbyTimer = undefined;
        this.standbyReject = undefined;
        if (this.standbySocket === ws) this.standbySocket = undefined;
        ws.onclose = null;
        ws.onmessage = null;
        ws.onerror = null;
        ws.close();
        if (usedHandle && rejectedResumption) {
          this.resumeHandle = undefined;
          reject(new ResumptionRejectedError(error.message));
          return;
        }
        reject(error);
      };
      this.standbyReject = (err) => failStandby(err);
      this.standbyTimer = setTimeout(
        () =>
          failStandby(
            new Error("Gemini 备用连接超时，请检查网络和模型权限。"),
          ),
        this.options.connectTimeoutMs,
      );
      ws.onopen = () => {
        if (this.standbySocket !== ws || !this.active || !this.handoffInProgress)
          return;
        ws.send(this.buildSetupPayload(session.model, usedHandle));
      };
      let receive = Promise.resolve();
      ws.onmessage = (event) => {
        receive = receive
          .then(async () => {
            const raw =
              typeof event.data === "string"
                ? event.data
                : await (event.data as Blob).text();
            if (this.standbySocket !== ws && this.socket !== ws) return;
            const message = JSON.parse(raw) as Record<string, unknown>;
            if (message.error) {
              const error = new Error(
                "Gemini 拒绝了实时会话，请检查模型名称、密钥权限及额度。",
              );
              if (!settled) failStandby(error, Boolean(usedHandle));
              else if (this.socket === ws) this.fail(error.message);
              return;
            }
            if (!settled && message.setupComplete) {
              if (!this.active || this.standbySocket !== ws) {
                ws.onclose = null;
                ws.onmessage = null;
                ws.onerror = null;
                ws.close();
                resolve();
                return;
              }
              settled = true;
              clearTimeout(this.standbyTimer);
              this.standbyTimer = undefined;
              this.standbyReject = undefined;

              // Close draining primary socket cleanly BEFORE promoting standby
              // so it cannot emit duplicate transcripts or trigger reconnect().
              const draining = this.socket;
              if (draining && draining !== ws) {
                draining.onclose = null;
                draining.onmessage = null;
                draining.onerror = null;
                draining.close();
              }

              // If we fell back to a fresh (non-resumed) standby session, commit
              // any unfinalized interim text from the draining session first.
              if (!usedHandle && (this.latestInterim.trim() || this.pendingInterim.trim())) {
                this.commitPendingInterim();
              }

              this.socket = ws;
              this.standbySocket = undefined;
              this.handoffInProgress = false;
              this.ready = true;
              this.startWatchdog();
              this.callbacks.onState("live");

              const buffered = this.ringBuffer.drain();
              const overlap = this.handoffOverlap;
              this.handoffOverlap = [];
              if (buffered.length > 0) {
                this.flushPackets(ws, buffered);
              } else if (overlap.length > 0) {
                this.flushPackets(ws, overlap);
              }

              resolve();
            }
            if (this.socket === ws) {
              this.handleServerMessage(message);
            }
          })
          .catch(() => {
            if (this.socket === ws) {
              this.fail("Gemini 返回了无法解析的数据，已停止采集。");
            }
          });
      };
      ws.onerror = () => {
        if (!settled)
          failStandby(
            new Error("无法连接 Gemini，请检查网络能否访问 Google AI Studio。"),
          );
      };
      ws.onclose = (event?: CloseEvent) => {
        const code = event?.code;
        if (!settled) {
          failStandby(
            new Error("Gemini 备用会话未能建立，请检查模型权限。"),
            Boolean(usedHandle) && code === 1008,
          );
          return;
        }
        if (this.socket !== ws) return;
        this.ready = false;
        this.stopWatchdog();
        this.socket = undefined;
        if (code === 1008) {
          this.resumeHandle = undefined;
        }
        if (this.active) {
          this.handleDisconnectInterim(Boolean(this.resumeHandle));
          if (this.handoffInProgress) {
            this.callbacks.onState("reconnecting");
          } else {
            void this.reconnect();
          }
        }
      };
    });
  }

  private async startProactiveHandoff(): Promise<void> {
    if (!this.active || this.handoffInProgress || this.reconnecting) return;
    this.handoffInProgress = true;
    this.handoffOverlap = [];
    try {
      const handle = this.resumeHandle;
      try {
        await this.openStandbySocket(handle);
        return;
      } catch (err) {
        if (!this.active || !this.handoffInProgress) return;
        if (handle && err instanceof ResumptionRejectedError) {
          // Resumed standby rejected: fall back immediately to a fresh standby session.
          this.resumeHandle = undefined;
          await this.openStandbySocket(undefined);
          return;
        }
        throw err;
      }
    } catch {
      this.handoffInProgress = false;
      this.handoffOverlap = [];
      // If the primary socket already closed during the failed handoff, enter reconnect.
      if (this.active && !this.ready && !this.socket) {
        void this.reconnect();
      }
    }
  }

  private sleepReconnect(ms: number): Promise<void> {
    if (ms <= 0 || !this.active) return Promise.resolve();
    return new Promise((resolve) => {
      this.reconnectSleepResolve = resolve;
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = undefined;
        this.reconnectSleepResolve = undefined;
        resolve();
      }, ms);
    });
  }

  private cancelReconnectSleep(): void {
    if (this.reconnectTimer !== undefined) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    this.reconnectSleepResolve?.();
    this.reconnectSleepResolve = undefined;
  }

  private async reconnect() {
    if (this.reconnecting || !this.active) return;
    this.reconnecting = true;
    this.ready = false;
    this.stopWatchdog();
    this.callbacks.onState("reconnecting");
    const deadline = Date.now() + this.options.reconnectBudgetMs;
    try {
      let last: unknown;
      let attempt = 0;
      let immediateFreshRetry = false;
      while (this.active) {
        if (attempt > 0 && !immediateFreshRetry) {
          const remaining = deadline - Date.now();
          if (remaining <= 0) break;
          const base = Math.min(
            this.options.maxBackoffMs,
            this.options.initialBackoffMs * 2 ** (attempt - 1),
          );
          const jittered = Math.round(base * (0.75 + Math.random() * 0.5));
          const delay = Math.min(jittered, remaining);
          await this.sleepReconnect(delay);
          if (!this.active) return;
        }
        immediateFreshRetry = false;
        attempt++;
        const hadHandle = Boolean(this.resumeHandle);
        try {
          await this.connect();
          return;
        } catch (e) {
          last = e;
          if (hadHandle && e instanceof ResumptionRejectedError) {
            // Clear rejected handle, commit any pending interim before discarding
            // the old session, and immediately retry with a fresh session.
            this.resumeHandle = undefined;
            this.commitPendingInterim();
            immediateFreshRetry = true;
            continue;
          }
          if (Date.now() >= deadline) break;
        }
      }
      if (this.active) {
        this.fail(last instanceof Error ? last.message : "实时连接已断开。");
      }
    } finally {
      this.reconnecting = false;
    }
  }

  private fail(message: string) {
    this.commitPendingInterim();
    this.callbacks.onError(message);
    void this.cleanup();
  }

  async stop() {
    if (!this.active) return;
    this.abortStandby();
    this.cancelReconnectSleep();
    await this.mic.flush();
    this.mic.stopTracks();
    this.active = false;
    this.stopWatchdog();
    if (this.ready && this.socket?.readyState === WebSocket.OPEN) {
      this.sendPacket(
        this.socket,
        JSON.stringify({ realtimeInput: { audioStreamEnd: true } }),
      );
      await new Promise((r) => setTimeout(r, 1500));
    }
    if (this.latestInterim.trim() || this.pendingInterim.trim()) {
      this.commitPendingInterim();
    }
    await this.cleanup();
  }

  async cleanup() {
    this.active = false;
    this.ready = false;
    this.stopWatchdog();
    this.abortStandby();
    this.cancelReconnectSleep();
    clearTimeout(this.timer);
    this.timer = undefined;
    this.connectingReject?.(new Error("连接已取消。"));
    this.connectingReject = undefined;
    if (this.socket) {
      this.socket.onclose = null;
      this.socket.onmessage = null;
      this.socket.onerror = null;
      this.socket.close();
      this.socket = undefined;
    }
    await this.mic.release();
    this.ringBuffer.clear();
    this.resumeHandle = undefined;
    this.latestInterim = "";
    this.pendingInterim = "";
    this.callbacks.onInterim("");
    this.callbacks.onState("stopped");
  }
}
