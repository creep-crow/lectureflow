import { MicCapture, bytesToBase64, mapMicError } from "./mic-capture";

type Callbacks = {
  token: () => Promise<{ token: string; model: string; config: unknown }>;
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

export class GeminiLive {
  private mic: MicCapture;
  private socket?: WebSocket;
  private active = false;
  private stopping = false;
  private ready = false;
  private reconnecting = false;
  private reconnectPromise?: Promise<void>;
  private stopPromise?: Promise<void>;
  private pending: string[] = [];
  private timer?: ReturnType<typeof setTimeout>;
  private finalizationTimer?: ReturnType<typeof setTimeout>;
  private resolveFinalization?: () => void;
  private connectingReject?: (e: Error) => void;
  private options: Required<LiveOptions>;
  constructor(private callbacks: Callbacks, options: LiveOptions = {}) {
    this.mic = new MicCapture(callbacks.onLevel);
    this.options = {
      finalizationTimeoutMs: options.finalizationTimeoutMs ?? 1500,
      reconnectFlushTimeoutMs: options.reconnectFlushTimeoutMs ?? 5000,
    };
  }
  async start(deviceId = "") {
    this.active = true;
    this.stopping = false;
    this.callbacks.onState("connecting");
    try {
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
        return;
      }
      await this.connect();
    } catch (e) {
      await this.cleanup();
      throw mapMicError(e);
    }
  }
  private async connect() {
    const session = await this.callbacks.token();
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
        this.connectingReject = undefined;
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
              this.connectingReject = undefined;
              this.ready = true;
              if (!this.stopping) this.callbacks.onState("live");
              for (const packet of this.pending) ws.send(packet);
              this.pending = [];
              resolve();
            }
            const content = message.serverContent;
            if (content?.interimInputTranscription?.text)
              this.callbacks.onInterim(content.interimInputTranscription.text);
            if (content?.inputTranscription?.text) {
              // The dedicated transcribe-live model emits finalized utterances here.
              // Speculative updates belong only in interimInputTranscription.
              this.callbacks.onFinal(content.inputTranscription.text);
              this.callbacks.onInterim("");
            }
            if (content?.turnComplete || content?.inputTranscription?.text) {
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
        if (this.resolveFinalization) {
          void receive.finally(() => this.resolveFinalization?.());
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
          await this.connect();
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
  private waitForFinalization(): Promise<void> {
    return new Promise<void>((resolve) => {
      this.resolveFinalization = () => {
        clearTimeout(this.finalizationTimer);
        this.finalizationTimer = undefined;
        this.resolveFinalization = undefined;
        resolve();
      };
      this.finalizationTimer = setTimeout(
        () => this.resolveFinalization?.(),
        this.options.finalizationTimeoutMs,
      );
    });
  }
  private fail(message: string) {
    this.callbacks.onError(message);
    void this.cleanup();
  }
  async stop() {
    if (this.stopPromise) return this.stopPromise;
    if (!this.active) return;
    this.stopPromise = (async () => {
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
          this.callbacks.onError(
            "重连未能完成，停止前缓存的部分语音未能发送。",
          );
          await this.cleanup();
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
      this.stopPromise = undefined;
    });
    return this.stopPromise;
  }
  async cleanup() {
    this.active = false;
    this.stopping = false;
    this.ready = false;
    clearTimeout(this.timer);
    this.resolveFinalization?.();
    this.connectingReject?.(new Error("连接已取消。"));
    this.connectingReject = undefined;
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
