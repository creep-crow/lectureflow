import { MicCapture, bytesToBase64, mapMicError } from "./mic-capture";

export type LiveUsageReport = {
  endpoint: "gemini_live";
  provider: "gemini";
  model: string;
  promptTokens: number | null;
  completionTokens: number | null;
  totalTokens: number | null;
  reasoningTokens: number | null;
  audioTokens: number | null;
  latencyMs: number | null;
};

type Callbacks = {
  token: () => Promise<{ token: string; model: string; config: unknown }>;
  onFinal: (text: string, at?: number) => void;
  onInterim: (text: string) => void;
  onState: (s: "connecting" | "live" | "reconnecting" | "stopped") => void;
  onLevel: (n: number) => void;
  onError: (s: string) => void;
  onUsage?: (event: LiveUsageReport) => void | Promise<void>;
};

function toLiveTokenInt(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0)
    return null;
  return Math.round(value);
}

function addLiveToken(a: number | null, b: number | null): number | null {
  if (a === null && b === null) return null;
  return (a ?? 0) + (b ?? 0);
}

function sumAudioTokens(details: unknown): number | null {
  if (!Array.isArray(details)) return null;
  let sum = 0;
  let found = false;
  for (const item of details) {
    if (!item || typeof item !== "object") continue;
    const entry = item as Record<string, unknown>;
    if (
      typeof entry.modality === "string" &&
      entry.modality.toUpperCase() === "AUDIO"
    ) {
      const count = toLiveTokenInt(entry.tokenCount);
      if (count !== null) {
        sum += count;
        found = true;
      }
    }
  }
  return found ? sum : null;
}

export class GeminiLive {
  private mic: MicCapture;
  private socket?: WebSocket;
  private active = false;
  private ready = false;
  private reconnecting = false;
  private pending: string[] = [];
  private timer?: ReturnType<typeof setTimeout>;
  private usageTimer?: ReturnType<typeof setInterval>;
  private connectingReject?: (e: Error) => void;
  private model = "";
  private usageWindowStart = 0;
  private usageFrames = 0;
  private usageTotals: {
    promptTokens: number | null;
    completionTokens: number | null;
    totalTokens: number | null;
    reasoningTokens: number | null;
    audioTokens: number | null;
  } = {
    promptTokens: null,
    completionTokens: null,
    totalTokens: null,
    reasoningTokens: null,
    audioTokens: null,
  };
  constructor(private callbacks: Callbacks) {
    this.mic = new MicCapture(callbacks.onLevel);
  }
  private recordUsageMetadata(raw: unknown) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
    const meta = raw as Record<string, unknown>;
    const promptTokens = toLiveTokenInt(meta.promptTokenCount);
    const completionTokens =
      toLiveTokenInt(meta.candidatesTokenCount) ??
      toLiveTokenInt(meta.responseTokenCount);
    const totalTokens = toLiveTokenInt(meta.totalTokenCount);
    const reasoningTokens = toLiveTokenInt(meta.thoughtsTokenCount);
    const audioTokens = addLiveToken(
      sumAudioTokens(meta.promptTokensDetails),
      sumAudioTokens(meta.candidatesTokensDetails) ??
        sumAudioTokens(meta.responseTokensDetails),
    );
    if (
      promptTokens === null &&
      completionTokens === null &&
      totalTokens === null &&
      reasoningTokens === null &&
      audioTokens === null
    )
      return;
    if (!this.usageWindowStart) this.usageWindowStart = Date.now();
    this.usageFrames++;
    this.usageTotals = {
      promptTokens: addLiveToken(this.usageTotals.promptTokens, promptTokens),
      completionTokens: addLiveToken(
        this.usageTotals.completionTokens,
        completionTokens,
      ),
      totalTokens: addLiveToken(this.usageTotals.totalTokens, totalTokens),
      reasoningTokens: addLiveToken(
        this.usageTotals.reasoningTokens,
        reasoningTokens,
      ),
      audioTokens: addLiveToken(this.usageTotals.audioTokens, audioTokens),
    };
  }
  private flushUsage() {
    if (!this.usageFrames || !this.model || !this.callbacks.onUsage) {
      this.resetUsageAccumulator();
      return;
    }
    const report: LiveUsageReport = {
      endpoint: "gemini_live",
      provider: "gemini",
      model: this.model,
      ...this.usageTotals,
      latencyMs: this.usageWindowStart
        ? Math.max(0, Date.now() - this.usageWindowStart)
        : null,
    };
    this.resetUsageAccumulator();
    try {
      void Promise.resolve(this.callbacks.onUsage(report)).catch(() => {});
    } catch {
      // Telemetry failures must never disrupt live transcription.
    }
  }
  private resetUsageAccumulator() {
    this.usageFrames = 0;
    this.usageWindowStart = 0;
    this.usageTotals = {
      promptTokens: null,
      completionTokens: null,
      totalTokens: null,
      reasoningTokens: null,
      audioTokens: null,
    };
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
    this.model = session.model;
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
              if (!this.usageTimer && this.callbacks.onUsage) {
                this.usageTimer = setInterval(() => this.flushUsage(), 30000);
              }
              this.callbacks.onState("live");
              for (const packet of this.pending) ws.send(packet);
              this.pending = [];
              resolve();
            }
            if (message.usageMetadata) {
              this.recordUsageMetadata(message.usageMetadata);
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
              this.flushUsage();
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
        if (this.active) void this.reconnect();
      };
    });
  }
  private async reconnect() {
    if (this.reconnecting || !this.active) return;
    this.flushUsage();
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
        }
      }
      if (this.active)
        this.fail(last instanceof Error ? last.message : "实时连接已断开。");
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
    if (this.usageTimer) {
      clearInterval(this.usageTimer);
      this.usageTimer = undefined;
    }
    this.flushUsage();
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
