import { MicCapture, bytesToBase64, mapMicError } from "./mic-capture";

type Callbacks = {
  token: (
    signal?: AbortSignal,
  ) => Promise<{ token: string; model: string; config: unknown }>;
  onFinal: (text: string, at?: number) => void;
  onInterim: (text: string) => void;
  onState: (s: "connecting" | "live" | "reconnecting" | "stopped") => void;
  onLevel: (n: number) => void;
  onError: (s: string) => void;
};
type LiveOptions = {
  finalizationTimeoutMs?: number;
  reconnectFlushTimeoutMs?: number;
};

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
  private connectingReject?: (e: Error) => void;
  private tokenAbort?: AbortController;
  private terminalError?: string;
  private stopPromise?: Promise<void>;
  private cleanupPromise?: Promise<void>;
  private options: Required<LiveOptions>;
  constructor(private callbacks: Callbacks, options: LiveOptions = {}) {
    this.mic = new MicCapture(callbacks.onLevel);
    this.options = {
      finalizationTimeoutMs: options.finalizationTimeoutMs ?? 1500,
      reconnectFlushTimeoutMs: options.reconnectFlushTimeoutMs ?? 5000,
    };
  }
  async start(deviceId = "") {
    this.terminalError = undefined;
    this.pendingTranscription = "";
    this.active = true;
    this.stopping = false;
    this.callbacks.onState("connecting");
    try {
      await this.connect(false);
      if (!this.active) {
        if (this.cleanupPromise) await this.cleanupPromise;
        return;
      }
      const started = await this.mic.start(deviceId, {
        onEnded: () => this.fail("麦克风已断开，请重新选择设备。"),
        onFrame: (bytes, level) => {
          if (!this.active || this.stopping) return;
          const packet = JSON.stringify({
            realtimeInput: {
              audio: {
                data: bytesToBase64(bytes),
                mimeType: "audio/pcm;rate=16000",
              },
            },
          });
          this.callbacks.onLevel(level);
          if (this.ready && this.socket?.readyState === WebSocket.OPEN)
            this.socket.send(packet);
          else {
            this.pending.push(packet);
            if (this.pending.length > 80)
              this.fail(
                "连接中断超过 10 秒，已停止采集。请重试，避免遗漏课堂内容。",
              );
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
        // Leave the first recovery immediate; back off subsequent failures.
        if (i > 0) await new Promise((r) => setTimeout(r, 500 * 2 ** i));
        if (!this.active) return;
        try {
          await this.connect(true);
          return;
        } catch (e) {
          last = e;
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
          this.options.reconnectFlushTimeoutMs,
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
      }, this.options.finalizationTimeoutMs);
    });
  }
  private fail(message: string) {
    if (this.terminalError === undefined) {
      this.terminalError = message;
      this.callbacks.onError(message);
    }
    void this.cleanup(message);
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
    this.callbacks.onState("stopped");
  }
}
