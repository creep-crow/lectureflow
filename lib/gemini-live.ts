import {
  MicCapture,
  bytesToBase64,
  isAuthFailure,
  isMicHardwareError,
  mapMicError,
  type BufferedPcmFrame,
} from "./mic-capture";

export type LiveFallbackHandoff = {
  mic: MicCapture;
  bufferedPcm: BufferedPcmFrame[];
  reason: string;
  error?: unknown;
};

type Callbacks = {
  token: () => Promise<{ token: string; model: string; config: unknown }>;
  onFinal: (text: string, at?: number) => void;
  onInterim: (text: string) => void;
  onState: (s: "connecting" | "live" | "reconnecting" | "stopped") => void;
  onLevel: (n: number) => void;
  onError: (s: string) => void;
  onFallback?: (handoff: LiveFallbackHandoff) => void;
};

export class GeminiLive {
  private mic: MicCapture;
  private socket?: WebSocket;
  private active = false;
  private ready = false;
  private detached = false;
  private reconnecting = false;
  private pending: string[] = [];
  private pendingPcm: BufferedPcmFrame[] = [];
  private timer?: ReturnType<typeof setTimeout>;
  private connectingReject?: (e: Error) => void;

  constructor(private callbacks: Callbacks) {
    this.mic = new MicCapture(callbacks.onLevel);
  }

  private micCallbacks() {
    return {
      onEnded: () => this.fail("麦克风已断开，请重新选择设备。"),
      onFrame: (bytes: Uint8Array, level: number, rawLevel: number) => {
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
        if (this.ready && this.socket?.readyState === WebSocket.OPEN)
          this.socket.send(packet);
        else {
          this.pending.push(packet);
          this.pendingPcm.push({
            bytes: new Uint8Array(bytes),
            rawLevel,
            at: Date.now(),
          });
          if (this.pending.length > 80) {
            if (
              !this.tryFallback(
                "实时连接中断超过 10 秒，已自动切换至分段转写。",
              )
            ) {
              this.fail(
                "连接中断超过 10 秒，已停止采集。请重试，避免遗漏课堂内容。",
              );
            }
          }
        }
      },
    };
  }

  private tryFallback(reason: string, error?: unknown): boolean {
    if (!this.callbacks.onFallback || this.detached || !this.active) {
      return false;
    }
    if (
      (error !== undefined &&
        (isAuthFailure(error) || isMicHardwareError(error))) ||
      isAuthFailure(reason) ||
      isMicHardwareError(reason)
    ) {
      return false;
    }
    this.detached = true;
    this.active = false;
    this.ready = false;
    clearTimeout(this.timer);
    this.connectingReject = undefined;
    if (this.socket) {
      this.socket.onclose = null;
      this.socket.close();
      this.socket = undefined;
    }
    const bufferedPcm = this.pendingPcm;
    this.pending = [];
    this.pendingPcm = [];
    this.callbacks.onFallback({
      mic: this.mic,
      bufferedPcm,
      reason,
      error,
    });
    return true;
  }

  async start(deviceId = "") {
    this.active = true;
    this.detached = false;
    this.callbacks.onState("connecting");
    try {
      const started = await this.mic.start(deviceId, this.micCallbacks());
      if (!started || !this.active) {
        if (started) await this.mic.release();
        return;
      }
      await this.connect();
    } catch (e) {
      const mapped = mapMicError(e);
      if (
        this.mic.isRunning() &&
        this.tryFallback(mapped.message || "实时连接失败。", e)
      ) {
        return;
      }
      await this.cleanup();
      throw mapped;
    }
  }

  async connectOnly() {
    this.active = true;
    this.detached = false;
    await this.connect();
  }

  attachMic(mic: MicCapture) {
    this.mic = mic;
    this.mic.setCallbacks(this.micCallbacks(), this.callbacks.onLevel);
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
              else if (!this.tryFallback(error.message, error))
                this.fail(error.message);
              return;
            }
            if (message.setupComplete) {
              settled = true;
              clearTimeout(this.timer);
              this.connectingReject = undefined;
              this.ready = true;
              this.callbacks.onState("live");
              for (const packet of this.pending) ws.send(packet);
              this.pending = [];
              this.pendingPcm = [];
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
            if (message.goAway && this.active) {
              this.callbacks.onState("reconnecting");
            }
          })
          .catch(() => {
            const msg = "Gemini 返回了无法解析的数据，已停止采集。";
            if (!this.tryFallback(msg)) this.fail(msg);
          });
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
        if (this.active) void this.reconnect();
      };
    });
  }

  private async reconnect() {
    if (this.reconnecting || !this.active) return;
    this.reconnecting = true;
    this.ready = false;
    this.callbacks.onState("reconnecting");
    try {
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
          if (isAuthFailure(e)) break;
        }
      }
      if (this.active) {
        const message =
          last instanceof Error ? last.message : "实时连接已断开。";
        if (!this.tryFallback(message, last)) {
          this.fail(message);
        }
      }
    } finally {
      this.reconnecting = false;
    }
  }

  private fail(message: string) {
    this.callbacks.onError(message);
    void this.cleanup();
  }

  async stop() {
    if (!this.active) return;
    await this.mic.flush();
    this.mic.stopTracks();
    this.active = false;
    if (this.ready && this.socket?.readyState === WebSocket.OPEN) {
      this.socket.send(
        JSON.stringify({ realtimeInput: { audioStreamEnd: true } }),
      );
      await new Promise((r) => setTimeout(r, 1500));
    }
    await this.cleanup();
  }

  async cleanup() {
    this.active = false;
    this.ready = false;
    clearTimeout(this.timer);
    this.connectingReject?.(new Error("连接已取消。"));
    this.connectingReject = undefined;
    if (this.socket) {
      this.socket.onclose = null;
      this.socket.close();
      this.socket = undefined;
    }
    this.pending = [];
    this.pendingPcm = [];
    if (!this.detached) {
      await this.mic.release();
      this.callbacks.onState("stopped");
    }
  }
}
