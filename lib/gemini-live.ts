import {
  MicCapture,
  bytesToBase64,
  isAuthFailure,
  isMicHardwareError,
  mapMicError,
  type BufferedPcmFrame,
  type CaptureHealthEvent,
  type MicCaptureOptions,
} from "./mic-capture";

export type LiveFallbackHandoff = {
  mic?: MicCapture;
  bufferedPcm: BufferedPcmFrame[];
  reason: string;
  error?: unknown;
};

const SPEECH_LEVEL_THRESHOLD = 0.004;
const PCM_BYTES_PER_SECOND = 16000 * 2;
const RECONNECT_DEDUPE_WINDOW_MS = 8000;
const STOP_DRAIN_MS = 1500;
const HANDOFF_DRAIN_MS = 1500;
const CONNECT_TIMEOUT_MS = 15000;

type WordToken = { norm: string; start: number };

function tokenizeWords(text: string): WordToken[] {
  const tokens: WordToken[] = [];
  const re = /\S+/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    const norm = match[0]
      .toLowerCase()
      .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
    if (norm) tokens.push({ norm, start: match.index });
  }
  return tokens;
}

function mergeIncremental(prev: string, next: string): string {
  if (!prev) return next;
  if (!next) return prev;
  if (next.startsWith(prev)) return next;
  if (prev.startsWith(next)) return prev;
  if (
    /\s$/.test(prev) ||
    /^\s/.test(next) ||
    /^[,.;:!?'"\])]/.test(next)
  ) {
    return prev + next;
  }
  return `${prev} ${next}`;
}

type SocketTranscriptState = {
  latestInterim: string;
  pendingInput: string;
  speechAt: number | null;
};

type Callbacks = {
  token: (
    signal?: AbortSignal,
  ) => Promise<{ token: string; model: string; config: unknown }>;
  onFinal: (text: string, at?: number) => void;
  onInterim: (text: string) => void;
  onState: (s: "connecting" | "live" | "reconnecting" | "stopped") => void;
  onLevel: (n: number) => void;
  onError: (s: string) => void;
  onFallback?: (handoff: LiveFallbackHandoff) => void | Promise<void>;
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
  private nextSocket?: WebSocket;
  private draining = new Map<WebSocket, ReturnType<typeof setTimeout>>();
  private active = false;
  private stopping = false;
  private ready = false;
  private detached = false;
  private reconnecting = false;
  private reconnectPromise?: Promise<void>;
  private handoffInProgress = false;
  private pending: string[] = [];
  private pendingPcm: BufferedPcmFrame[] = [];
  private timer?: ReturnType<typeof setTimeout>;
  private handoffTimer?: ReturnType<typeof setTimeout>;
  private finalizationTimer?: ReturnType<typeof setTimeout>;
  private resolveFinalization?: () => void;
  private stopSocketFinalized = false;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private reconnectWake?: () => void;
  private connectingReject?: (e: Error) => void;
  private handoffReject?: (e: Error) => void;
  private socketState = new Map<WebSocket, SocketTranscriptState>();
  private deferredFinals: { text: string; at: number }[] = [];
  private pendingSpeechAt: number | null = null;
  private lastFinalText = "";
  private dedupeUntil = 0;
  private speaking = false;
  private silenceBytes = 0;
  private preRoll: { bytes: Uint8Array; rawLevel: number }[] = [];
  private sessionReconnects = 0;
  private reconnectTimestamps: number[] = [];
  private tokenAbort?: AbortController;
  private handoffTokenAbort?: AbortController;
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
    this.silenceThreshold = options.silenceThreshold ?? SPEECH_LEVEL_THRESHOLD;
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
    this.finalizationTimeoutMs = options.finalizationTimeoutMs ?? STOP_DRAIN_MS;
    this.reconnectFlushTimeoutMs = options.reconnectFlushTimeoutMs ?? 5000;
    this.customSleep = options.sleep;
    this.now = options.now ?? (() => performance.now());
    this.random = options.random ?? (() => Math.random());
  }
  private getSocketState(ws: WebSocket): SocketTranscriptState {
    let state = this.socketState.get(ws);
    if (!state) {
      state = { latestInterim: "", pendingInput: "", speechAt: null };
      this.socketState.set(ws, state);
    }
    return state;
  }

  private resetSilenceGate() {
    this.speaking = false;
    this.silenceBytes = 0;
    this.preRoll = [];
  }

  private sendAudioFrame(
    bytes: Uint8Array,
    rawLevel: number,
    isSpeech = false,
  ) {
    if (!this.active || this.stopping) return;
    const packet = JSON.stringify({
      realtimeInput: {
        audio: {
          data: bytesToBase64(bytes),
          mimeType: "audio/pcm;rate=16000",
        },
      },
    });
    if (this.ready && this.socket?.readyState === WebSocket.OPEN) {
      if (isSpeech) {
        const state = this.getSocketState(this.socket);
        if (state.speechAt === null) {
          const frameMs = Math.round(
            (bytes.length / PCM_BYTES_PER_SECOND) * 1000,
          );
          state.speechAt = Math.max(0, this.now() - frameMs);
        }
      }
      this.socket.send(packet);
    } else {
      if (isSpeech && this.pendingSpeechAt === null) {
        const frameMs = Math.round(
          (bytes.length / PCM_BYTES_PER_SECOND) * 1000,
        );
        this.pendingSpeechAt = Math.max(0, this.now() - frameMs);
      }
      this.pending.push(packet);
      this.pendingPcm.push({
        bytes: new Uint8Array(bytes),
        rawLevel,
        at: this.now(),
      });
      if (this.pending.length > 80) {
        if (
          !this.tryFallback(
            "实时连接中断超过 10 秒，已自动切换至分段转写。",
          ).triggered
        ) {
          this.fail(
            "连接中断超过 10 秒，已停止采集。请重试，避免遗漏课堂内容。",
          );
        }
      }
    }
  }

  private micCallbacks() {
    return {
      onEnded: () => this.fail("麦克风已断开，请重新选择设备。"),
      onHealth: (event: CaptureHealthEvent) => {
        if (!this.active || this.stopping) return;
        if (event.state === "stalled") {
          this.resetSilenceGate();
        }
        this.callbacks.onCaptureHealth?.(event);
      },
      onFrame: (bytes: Uint8Array, level: number, rawLevel: number) => {
        if (!this.active || this.stopping) return;
        this.callbacks.onLevel(level);
        if (rawLevel > this.silenceThreshold) {
          if (!this.speaking) {
            this.speaking = true;
            const buffered = this.preRoll;
            this.preRoll = [];
            for (const frame of buffered) {
              this.sendAudioFrame(frame.bytes, frame.rawLevel, false);
              if (!this.active || this.stopping) return;
            }
          }
          this.silenceBytes = 0;
          this.sendAudioFrame(bytes, rawLevel, true);
          return;
        }
        if (this.speaking) {
          if (this.hangoverBytes <= 0) {
            this.speaking = false;
            this.silenceBytes = 0;
          } else {
            this.sendAudioFrame(bytes, rawLevel, false);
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
          this.preRoll.push({ bytes, rawLevel });
          if (this.preRoll.length > this.preRollFrames) this.preRoll.shift();
        }
      },
    };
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

  private tryFallback(
    reason: string,
    error?: unknown,
  ): { triggered: boolean; done?: Promise<void> } {
    if (
      !this.callbacks.onFallback ||
      this.detached ||
      !this.active ||
      this.stopping
    ) {
      return { triggered: false };
    }
    if (
      (error !== undefined &&
        (isAuthFailure(error) || isMicHardwareError(error))) ||
      isAuthFailure(reason) ||
      isMicHardwareError(reason)
    ) {
      return { triggered: false };
    }
    this.promoteAllUnfinalized();
    this.detached = true;
    this.active = false;
    this.ready = false;
    this.handoffInProgress = false;
    clearTimeout(this.timer);
    this.timer = undefined;
    clearTimeout(this.handoffTimer);
    this.handoffTimer = undefined;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    const wake = this.reconnectWake;
    this.reconnectWake = undefined;
    wake?.();
    const fallbackError = new Error(reason);
    const tokenAbort = this.tokenAbort;
    this.tokenAbort = undefined;
    tokenAbort?.abort(fallbackError);
    const handoffTokenAbort = this.handoffTokenAbort;
    this.handoffTokenAbort = undefined;
    handoffTokenAbort?.abort(fallbackError);
    const rejectConnecting = this.connectingReject;
    this.connectingReject = undefined;
    rejectConnecting?.(fallbackError);
    const rejectHandoff = this.handoffReject;
    this.handoffReject = undefined;
    rejectHandoff?.(fallbackError);
    if (this.nextSocket) {
      this.nextSocket.onclose = null;
      this.nextSocket.close();
      this.nextSocket = undefined;
    }
    for (const [ws, t] of this.draining) {
      clearTimeout(t);
      ws.onclose = null;
      ws.close();
    }
    this.draining.clear();
    if (this.socket) {
      this.socket.onclose = null;
      this.socket.close();
      this.socket = undefined;
    }
    this.socketState.clear();
    this.deferredFinals = [];
    this.pendingSpeechAt = null;
    this.lastFinalText = "";
    this.dedupeUntil = 0;
    const bufferedPcm = this.pendingPcm;
    this.pending = [];
    this.pendingPcm = [];
    this.resetSilenceGate();
    const result = this.callbacks.onFallback({
      mic: this.mic.isRunning() ? this.mic : undefined,
      bufferedPcm,
      reason,
      error,
    });
    return {
      triggered: true,
      done: result ? Promise.resolve(result) : undefined,
    };
  }

  async start(deviceId = "") {
    this.terminalError = undefined;
    this.active = true;
    this.detached = false;
    this.stopping = false;
    this.stopSocketFinalized = false;
    this.socketState.clear();
    this.deferredFinals = [];
    this.pendingSpeechAt = null;
    this.lastFinalText = "";
    this.dedupeUntil = 0;
    this.handoffInProgress = false;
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
      const started = await this.mic.start(deviceId, this.micCallbacks());
      if (!started || !this.active) {
        if (started) await this.mic.release();
        if (this.cleanupPromise) await this.cleanupPromise;
        else if (this.socket) await this.cleanup(this.terminalError);
        return;
      }
      if (
        this.ready &&
        !this.reconnecting &&
        !this.handoffInProgress &&
        !this.stopping
      ) {
        this.callbacks.onState("live");
      }
    } catch (e) {
      const mapped = mapMicError(e);
      const fallback = this.tryFallback(mapped.message || "实时连接失败。", e);
      if (fallback.triggered) {
        await fallback.done;
        return;
      }
      await this.cleanup(this.terminalError);
      throw mapped;
    }
  }
  async connectOnly() {
    this.terminalError = undefined;
    this.active = true;
    this.detached = false;
    this.stopping = false;
    this.stopSocketFinalized = false;
    this.socketState.clear();
    this.deferredFinals = [];
    this.pendingSpeechAt = null;
    this.lastFinalText = "";
    this.dedupeUntil = 0;
    this.handoffInProgress = false;
    this.resetSilenceGate();
    this.sessionReconnects = 0;
    this.reconnectTimestamps = [];
    await this.connect(false);
  }

  attachMic(mic: MicCapture) {
    this.mic = mic;
    this.resetSilenceGate();
    this.mic.setCallbacks(this.micCallbacks(), this.callbacks.onLevel);
  }

  private deduplicateFinal(text: string): string {
    const trimmed = text.trim();
    if (!trimmed) return "";
    if (!this.lastFinalText || this.now() > this.dedupeUntil) return trimmed;
    const prevTokens = tokenizeWords(this.lastFinalText);
    const nextTokens = tokenizeWords(trimmed);
    if (nextTokens.length === 0) {
      return trimmed.toLowerCase() === this.lastFinalText.toLowerCase()
        ? ""
        : trimmed;
    }
    const maxOverlap = Math.min(prevTokens.length, nextTokens.length);
    for (let overlap = maxOverlap; overlap >= 1; overlap--) {
      let matched = true;
      for (let j = 0; j < overlap; j++) {
        if (
          prevTokens[prevTokens.length - overlap + j].norm !==
          nextTokens[j].norm
        ) {
          matched = false;
          break;
        }
      }
      if (matched) {
        if (overlap === nextTokens.length) return "";
        return trimmed.slice(nextTokens[overlap].start).trim();
      }
    }
    return trimmed;
  }
  private hasDrainingUnfinalized(): boolean {
    for (const ws of this.draining.keys()) {
      const state = this.socketState.get(ws);
      if (
        state &&
        (state.pendingInput.trim() ||
          state.latestInterim.trim() ||
          state.speechAt !== null)
      ) {
        return true;
      }
    }
    return false;
  }
  private commitFinal(trimmed: string, at: number) {
    const emitted = this.deduplicateFinal(trimmed);
    if (!emitted) return;
    this.lastFinalText = trimmed;
    this.callbacks.onFinal(emitted, at);
  }
  private flushDeferredFinals() {
    if (this.deferredFinals.length === 0) return;
    const pending = this.deferredFinals;
    this.deferredFinals = [];
    for (const item of pending) {
      this.commitFinal(item.text, item.at);
    }
  }
  private emitFinal(ws: WebSocket, rawText: string, isDraining: boolean) {
    const state = this.getSocketState(ws);
    const hadInterim = Boolean(state.latestInterim || state.pendingInput);
    const trimmed = rawText.trim();
    const at = state.speechAt ?? this.now();
    state.latestInterim = "";
    state.pendingInput = "";
    state.speechAt = null;
    if (!isDraining && this.socket === ws) {
      this.callbacks.onInterim("");
    } else if (
      isDraining &&
      hadInterim &&
      (!this.socket || !this.socketState.get(this.socket)?.latestInterim)
    ) {
      this.callbacks.onInterim("");
    }
    if (!trimmed) {
      if (isDraining && !this.hasDrainingUnfinalized()) {
        this.flushDeferredFinals();
      }
      return;
    }
    if (!isDraining && this.hasDrainingUnfinalized()) {
      this.deferredFinals.push({ text: trimmed, at });
      return;
    }
    this.commitFinal(trimmed, at);
    if (isDraining && !this.hasDrainingUnfinalized()) {
      this.flushDeferredFinals();
    }
  }
  private promoteUnfinalized(ws: WebSocket, isDraining: boolean) {
    const state = this.socketState.get(ws);
    if (!state) return;
    const candidate = (state.pendingInput || state.latestInterim).trim();
    if (!candidate) return;
    this.emitFinal(ws, candidate, isDraining);
  }
  private promoteAllUnfinalized() {
    for (const ws of this.draining.keys()) {
      this.promoteUnfinalized(ws, true);
      const state = this.socketState.get(ws);
      if (state) state.speechAt = null;
    }
    this.flushDeferredFinals();
    if (this.socket) {
      this.promoteUnfinalized(this.socket, false);
    }
    this.flushDeferredFinals();
  }
  private handleServerContent(
    ws: WebSocket,
    content: {
      interimInputTranscription?: { text?: string };
      inputTranscription?: { text?: string; finished?: boolean };
      turnComplete?: boolean;
    },
    isDraining: boolean,
  ) {
    const state = this.getSocketState(ws);
    if (content.interimInputTranscription?.text) {
      const interimText = content.interimInputTranscription.text;
      if (interimText.trim()) {
        if (state.speechAt === null) state.speechAt = this.now();
        state.latestInterim = interimText;
      }
      if (!isDraining) {
        this.callbacks.onInterim(interimText);
      }
    }
    if (content.inputTranscription) {
      const { text = "", finished } = content.inputTranscription;
      if (finished === false) {
        if (text) {
          state.pendingInput = mergeIncremental(state.pendingInput, text);
          if (state.pendingInput.trim()) {
            if (state.speechAt === null) state.speechAt = this.now();
            state.latestInterim = state.pendingInput;
          }
          if (!isDraining) {
            this.callbacks.onInterim(state.pendingInput);
          }
        }
      } else {
        const merged = mergeIncremental(state.pendingInput, text);
        if (merged.trim()) this.emitFinal(ws, merged, isDraining);
        else if (state.pendingInput.trim())
          this.emitFinal(ws, state.pendingInput, isDraining);
      }
    } else if (content.turnComplete && state.pendingInput.trim()) {
      this.emitFinal(ws, state.pendingInput, isDraining);
    }
  }
  private finishDrainingSocket(ws: WebSocket, closeSocket: boolean) {
    const t = this.draining.get(ws);
    if (t !== undefined) clearTimeout(t);
    this.draining.delete(ws);
    ws.onclose = null;
    this.promoteUnfinalized(ws, true);
    this.socketState.delete(ws);
    if (!this.hasDrainingUnfinalized()) {
      this.flushDeferredFinals();
    }
    if (closeSocket && ws.readyState === WebSocket.OPEN) ws.close();
    this.maybeResolveFinalization();
  }
  private drainSocket(ws: WebSocket) {
    if (this.draining.has(ws)) return;
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ realtimeInput: { audioStreamEnd: true } }));
      const timer = setTimeout(
        () => this.finishDrainingSocket(ws, true),
        HANDOFF_DRAIN_MS,
      );
      this.draining.set(ws, timer);
    } else {
      this.finishDrainingSocket(ws, false);
    }
  }
  private fetchToken(isHandoff: boolean): Promise<{
    token: string;
    model: string;
    config: unknown;
  }> {
    const controller = new AbortController();
    if (isHandoff) this.handoffTokenAbort = controller;
    else this.tokenAbort = controller;
    return new Promise((resolve, reject) => {
      let settled = false;
      const onAbort = (error: Error) => {
        controller.abort(error);
        finish(() => reject(error));
      };
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        if (isHandoff) {
          if (this.handoffTokenAbort === controller)
            this.handoffTokenAbort = undefined;
          if (this.handoffReject === onAbort) this.handoffReject = undefined;
        } else {
          if (this.tokenAbort === controller) this.tokenAbort = undefined;
          if (this.connectingReject === onAbort)
            this.connectingReject = undefined;
        }
        fn();
      };
      if (isHandoff) this.handoffReject = onAbort;
      else this.connectingReject = onAbort;
      Promise.resolve()
        .then(() => this.callbacks.token(controller.signal))
        .then(
          (session) => finish(() => resolve(session)),
          (error) => finish(() => reject(error)),
        );
    });
  }
  private async openSocket(isHandoff: boolean, emitLive = true) {
    const session = await this.fetchToken(isHandoff);
    if (!this.active) return;
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(
        "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1alpha.GenerativeService.BidiGenerateContentConstrained?access_token=" +
          encodeURIComponent(session.token),
      );
      if (isHandoff) this.nextSocket = ws;
      else this.socket = ws;
      let settled = false;
      const clearConnectTimer = () => {
        if (isHandoff) {
          clearTimeout(this.handoffTimer);
          this.handoffTimer = undefined;
          if (this.handoffReject === fail) this.handoffReject = undefined;
        } else {
          clearTimeout(this.timer);
          this.timer = undefined;
          if (this.connectingReject === fail) this.connectingReject = undefined;
        }
      };
      const fail = (error: Error) => {
        if (settled) return;
        settled = true;
        clearConnectTimer();
        if (isHandoff && this.nextSocket === ws) this.nextSocket = undefined;
        this.socketState.delete(ws);
        ws.onclose = null;
        ws.close();
        reject(error);
      };
      if (isHandoff) {
        this.handoffReject = fail;
        this.handoffTimer = setTimeout(
          () => fail(new Error("Gemini 连接超时，请检查网络和模型权限。")),
          CONNECT_TIMEOUT_MS,
        );
      } else {
        this.connectingReject = fail;
        this.timer = setTimeout(
          () => fail(new Error("Gemini 连接超时，请检查网络和模型权限。")),
          CONNECT_TIMEOUT_MS,
        );
      }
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
            const isCurrent = this.socket === ws;
            const isNext = this.nextSocket === ws;
            const isDraining = this.draining.has(ws);
            if (!isCurrent && !isNext && !isDraining) return;
            const message = JSON.parse(raw);
            if (message.error) {
              if (isDraining) return;
              const error = new Error(
                "Gemini 拒绝了实时会话，请检查模型名称、密钥权限及额度。",
              );
              if (!settled) fail(error);
              else if (isCurrent) {
                if (!this.tryFallback(error.message, error).triggered) {
                  this.fail(error.message);
                }
              }
              return;
            }
            if (message.setupComplete && !settled) {
              settled = true;
              clearConnectTimer();
              if (this.pendingSpeechAt !== null) {
                const state = this.getSocketState(ws);
                if (state.speechAt === null)
                  state.speechAt = this.pendingSpeechAt;
                this.pendingSpeechAt = null;
              }
              if (isNext) {
                const oldWs = this.socket;
                this.socket = ws;
                this.nextSocket = undefined;
                this.ready = true;
                this.dedupeUntil = this.now() + RECONNECT_DEDUPE_WINDOW_MS;
                for (const packet of this.pending) ws.send(packet);
                this.pending = [];
                this.pendingPcm = [];
                if (emitLive && !this.stopping) this.callbacks.onState("live");
                if (oldWs && oldWs !== ws) this.drainSocket(oldWs);
              } else {
                this.ready = true;
                if (emitLive && !this.stopping) this.callbacks.onState("live");
                for (const packet of this.pending) ws.send(packet);
                this.pending = [];
                this.pendingPcm = [];
              }
              resolve();
            }
            const nowCurrent = this.socket === ws;
            const nowDraining = this.draining.has(ws);
            const content = message.serverContent;
            if (content && (nowCurrent || nowDraining)) {
              this.handleServerContent(ws, content, nowDraining);
              const finalizedEvent = Boolean(
                content.turnComplete ||
                  (content.inputTranscription &&
                    content.inputTranscription.finished !== false &&
                    (content.inputTranscription.finished === true ||
                      Boolean(content.inputTranscription.text?.trim()))),
              );
              if (finalizedEvent) {
                if (nowCurrent) {
                  this.stopSocketFinalized = true;
                } else if (nowDraining && content.turnComplete) {
                  const state = this.socketState.get(ws);
                  if (
                    state &&
                    !state.pendingInput.trim() &&
                    !state.latestInterim.trim()
                  ) {
                    state.speechAt = null;
                    if (!this.hasDrainingUnfinalized()) {
                      this.flushDeferredFinals();
                    }
                  }
                }
                this.maybeResolveFinalization();
              }
            }
            if (message.goAway && this.active && !this.stopping && nowCurrent) {
              void this.handoff();
            }
          })
          .catch(() => {
            const isCurrent = this.socket === ws;
            const isNext = this.nextSocket === ws;
            if (this.draining.has(ws) || (!isCurrent && !isNext)) return;
            const msg = "Gemini 返回了无法解析的数据，已停止采集。";
            if (!settled && (isHandoff || this.callbacks.onFallback)) {
              fail(new Error(msg));
            } else if (isCurrent) {
              if (!this.tryFallback(msg).triggered) this.fail(msg);
            }
          });
      };
      ws.onerror = () => {
        if (!settled)
          fail(
            new Error("无法连接 Gemini，请检查网络能否访问 Google AI Studio。"),
          );
      };
      ws.onclose = () => {
        if (this.draining.has(ws)) {
          void receive.finally(() => {
            if (this.draining.has(ws)) this.finishDrainingSocket(ws, false);
          });
          return;
        }
        if (!settled) {
          this.socketState.delete(ws);
          fail(new Error("Gemini 会话未能建立，请检查模型权限。"));
          return;
        }
        void receive.finally(() => {
          if (this.socket !== ws) {
            this.socketState.delete(ws);
            return;
          }
          this.ready = false;
          this.promoteUnfinalized(ws, false);
          this.socketState.delete(ws);
          this.dedupeUntil = this.now() + RECONNECT_DEDUPE_WINDOW_MS;
          this.stopSocketFinalized = true;
          this.maybeResolveFinalization();
          if (this.active && !this.stopping && !this.handoffInProgress)
            void this.reconnect();
        });
      };
    });
  }
  private async connect(emitLive = true) {
    await this.openSocket(false, emitLive);
  }
  private async handoff() {
    if (this.handoffInProgress || !this.active || this.stopping) return;
    this.handoffInProgress = true;
    this.dedupeUntil = this.now() + RECONNECT_DEDUPE_WINDOW_MS;
    this.callbacks.onState("reconnecting");
    try {
      await this.openSocket(true, true);
    } catch {
      this.handoffInProgress = false;
      if (!this.active || this.stopping) return;
      if (!this.ready || this.socket?.readyState !== WebSocket.OPEN) {
        void this.reconnect();
        return;
      }
      if (!this.reconnecting) {
        this.callbacks.onState("live");
      }
    } finally {
      this.handoffInProgress = false;
    }
  }
  private reconnect() {
    if (this.reconnecting || !this.active) return;
    this.reconnecting = true;
    this.ready = false;
    this.dedupeUntil = this.now() + RECONNECT_DEDUPE_WINDOW_MS;
    this.callbacks.onState("reconnecting");
    const task = (async () => {
      let last: unknown;
      for (let i = 0; i < 3 && this.active; i++) {
        if (this.sessionReconnects >= this.maxSessionReconnects) {
          if (
            !this.stopping &&
            !this.tryFallback(
              "实时连接频繁断开，已自动切换至分段转写。",
            ).triggered
          ) {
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
          if (
            !this.stopping &&
            !this.tryFallback(
              "实时连接在短时间内多次断开，已自动切换至分段转写。",
            ).triggered
          ) {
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
          this.dedupeUntil = this.now() + RECONNECT_DEDUPE_WINDOW_MS;
          return;
        } catch (e) {
          last = e;
          if (isAuthFailure(e) || isPermanentClientError(e)) break;
        }
      }
      if (this.active && !this.stopping) {
        const message =
          last instanceof Error ? last.message : "实时连接已断开。";
        if (!this.tryFallback(message, last).triggered) {
          this.fail(message);
        }
      }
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
  private maybeResolveFinalization() {
    if (!this.resolveFinalization) return;
    if (this.stopSocketFinalized && !this.hasDrainingUnfinalized()) {
      this.resolveFinalization();
    }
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
        this.resolveFinalization?.();
      }, this.finalizationTimeoutMs);
    });
  }
  private fail(message: string) {
    this.promoteAllUnfinalized();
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
          this.promoteAllUnfinalized();
          if (this.terminalError === undefined) {
            this.terminalError = message;
            this.callbacks.onError(message);
          }
          await this.cleanup(message);
          return;
        }
      }
      this.active = false;
      const hasOpenSocket =
        this.ready && this.socket?.readyState === WebSocket.OPEN;
      const hasDraining = this.hasDrainingUnfinalized();
      if (hasOpenSocket || hasDraining) {
        this.stopSocketFinalized = !hasOpenSocket;
        const finalized = this.waitForFinalization();
        if (hasOpenSocket) {
          this.socket!.send(
            JSON.stringify({ realtimeInput: { audioStreamEnd: true } }),
          );
        }
        await finalized;
      }
      this.promoteAllUnfinalized();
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
    this.stopSocketFinalized = false;
    this.ready = false;
    this.handoffInProgress = false;
    clearTimeout(this.timer);
    this.timer = undefined;
    clearTimeout(this.handoffTimer);
    this.handoffTimer = undefined;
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
    const handoffTokenAbort = this.handoffTokenAbort;
    this.handoffTokenAbort = undefined;
    handoffTokenAbort?.abort(rejectError);
    const rejectConnecting = this.connectingReject;
    this.connectingReject = undefined;
    rejectConnecting?.(rejectError);
    const rejectHandoff = this.handoffReject;
    this.handoffReject = undefined;
    rejectHandoff?.(rejectError);
    if (this.nextSocket) {
      this.nextSocket.onclose = null;
      this.nextSocket.close();
      this.nextSocket = undefined;
    }
    for (const [ws, t] of this.draining) {
      clearTimeout(t);
      ws.onclose = null;
      ws.close();
    }
    this.draining.clear();
    if (this.socket) {
      this.socket.onclose = null;
      this.socket.close();
      this.socket = undefined;
    }
    this.socketState.clear();
    this.deferredFinals = [];
    this.pendingSpeechAt = null;
    this.lastFinalText = "";
    this.dedupeUntil = 0;
    if (!this.detached) {
      await this.mic.release();
    }
    this.pending = [];
    this.pendingPcm = [];
    this.resetSilenceGate();
    if (!this.detached) {
      this.callbacks.onState("stopped");
    }
  }
}
