import { MicCapture, bytesToBase64, mapMicError } from "./mic-capture";

const SPEECH_LEVEL_THRESHOLD = 0.004;
const BYTES_PER_SECOND = 16000 * 2;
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
  speechAt: number;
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
};
export class GeminiLive {
  private mic: MicCapture;
  private socket?: WebSocket;
  private nextSocket?: WebSocket;
  private draining = new Map<WebSocket, ReturnType<typeof setTimeout>>();
  private active = false;
  private ready = false;
  private reconnecting = false;
  private handoffInProgress = false;
  private pending: string[] = [];
  private timer?: ReturnType<typeof setTimeout>;
  private handoffTimer?: ReturnType<typeof setTimeout>;
  private connectingReject?: (e: Error) => void;
  private handoffReject?: (e: Error) => void;
  private stopResolve?: () => void;
  private socketState = new Map<WebSocket, SocketTranscriptState>();
  private deferredFinals: { text: string; at: number }[] = [];
  private pendingSpeechAt = 0;
  private lastFinalText = "";
  private dedupeUntil = 0;
  private tokenAbort?: AbortController;
  private handoffTokenAbort?: AbortController;
  private terminalError?: string;
  private stopPromise?: Promise<void>;
  private cleanupPromise?: Promise<void>;
  constructor(private callbacks: Callbacks) {
    this.mic = new MicCapture(callbacks.onLevel);
  }
  private getSocketState(ws: WebSocket): SocketTranscriptState {
    let state = this.socketState.get(ws);
    if (!state) {
      state = { latestInterim: "", pendingInput: "", speechAt: 0 };
      this.socketState.set(ws, state);
    }
    return state;
  }
  async start(deviceId = "") {
    this.terminalError = undefined;
    this.active = true;
    this.socketState.clear();
    this.deferredFinals = [];
    this.pendingSpeechAt = 0;
    this.lastFinalText = "";
    this.dedupeUntil = 0;
    this.handoffInProgress = false;
    this.callbacks.onState("connecting");
    try {
      await this.connect(false);
      if (!this.active) {
        if (this.cleanupPromise) await this.cleanupPromise;
        return;
      }
      const started = await this.mic.start(deviceId, {
        onEnded: () => this.fail("麦克风已断开，请重新选择设备。"),
        onFrame: (bytes, level, rawLevel) => {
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
            if (rawLevel > SPEECH_LEVEL_THRESHOLD) {
              const state = this.getSocketState(this.socket);
              if (state.speechAt === 0) {
                const frameMs = Math.round(
                  (bytes.length / BYTES_PER_SECOND) * 1000,
                );
                state.speechAt = Math.max(0, Date.now() - frameMs);
              }
            }
            this.socket.send(packet);
          } else {
            if (
              rawLevel > SPEECH_LEVEL_THRESHOLD &&
              this.pendingSpeechAt === 0
            ) {
              const frameMs = Math.round(
                (bytes.length / BYTES_PER_SECOND) * 1000,
              );
              this.pendingSpeechAt = Math.max(0, Date.now() - frameMs);
            }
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
      if (this.ready && !this.reconnecting && !this.handoffInProgress) {
        this.callbacks.onState("live");
      }
    } catch (e) {
      await this.cleanup(this.terminalError);
      throw mapMicError(e);
    }
  }
  private deduplicateFinal(text: string): string {
    const trimmed = text.trim();
    if (!trimmed) return "";
    if (!this.lastFinalText || Date.now() > this.dedupeUntil) return trimmed;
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
          state.speechAt > 0)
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
    const at = state.speechAt || Date.now();
    state.latestInterim = "";
    state.pendingInput = "";
    state.speechAt = 0;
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
      if (state) state.speechAt = 0;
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
        if (state.speechAt === 0) state.speechAt = Date.now();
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
            if (state.speechAt === 0) state.speechAt = Date.now();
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
  }
  private drainSocket(ws: WebSocket) {
    if (this.draining.has(ws)) return;
    ws.onclose = () => {
      this.finishDrainingSocket(ws, false);
    };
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
              else if (isCurrent) this.fail(error.message);
              return;
            }
            if (message.setupComplete && !settled) {
              settled = true;
              clearConnectTimer();
              if (this.pendingSpeechAt > 0) {
                const state = this.getSocketState(ws);
                if (state.speechAt === 0) state.speechAt = this.pendingSpeechAt;
                this.pendingSpeechAt = 0;
              }
              if (isNext) {
                const oldWs = this.socket;
                this.socket = ws;
                this.nextSocket = undefined;
                this.ready = true;
                this.dedupeUntil = Date.now() + RECONNECT_DEDUPE_WINDOW_MS;
                for (const packet of this.pending) ws.send(packet);
                this.pending = [];
                if (emitLive) this.callbacks.onState("live");
                if (oldWs && oldWs !== ws) this.drainSocket(oldWs);
              } else {
                this.ready = true;
                if (emitLive) this.callbacks.onState("live");
                for (const packet of this.pending) ws.send(packet);
                this.pending = [];
              }
              resolve();
            }
            const nowCurrent = this.socket === ws;
            const nowDraining = this.draining.has(ws);
            const content = message.serverContent;
            if (content && (nowCurrent || nowDraining)) {
              this.handleServerContent(ws, content, nowDraining);
            }
            if (message.goAway && this.active && nowCurrent) {
              void this.handoff();
            }
          })
          .catch(() => {
            if (this.draining.has(ws)) return;
            if (isHandoff && !settled)
              fail(new Error("Gemini 返回了无法解析的数据，已停止采集。"));
            else if (this.socket === ws)
              this.fail("Gemini 返回了无法解析的数据，已停止采集。");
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
          this.finishDrainingSocket(ws, false);
          return;
        }
        if (!settled) {
          this.socketState.delete(ws);
          fail(new Error("Gemini 会话未能建立，请检查模型权限。"));
          return;
        }
        if (this.socket !== ws) {
          this.socketState.delete(ws);
          return;
        }
        this.ready = false;
        this.promoteUnfinalized(ws, false);
        this.socketState.delete(ws);
        this.dedupeUntil = Date.now() + RECONNECT_DEDUPE_WINDOW_MS;
        this.stopResolve?.();
        if (this.active && !this.handoffInProgress) void this.reconnect();
      };
    });
  }
  private async connect(emitLive = true) {
    await this.openSocket(false, emitLive);
  }
  private async handoff() {
    if (this.handoffInProgress || !this.active) return;
    this.handoffInProgress = true;
    this.dedupeUntil = Date.now() + RECONNECT_DEDUPE_WINDOW_MS;
    this.callbacks.onState("reconnecting");
    try {
      await this.openSocket(true, true);
    } catch {
      this.handoffInProgress = false;
      if (!this.active) return;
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
  private async reconnect() {
    if (this.reconnecting || !this.active) return;
    this.reconnecting = true;
    this.ready = false;
    this.dedupeUntil = Date.now() + RECONNECT_DEDUPE_WINDOW_MS;
    this.callbacks.onState("reconnecting");
    try {
      let last: unknown;
      for (let i = 0; i < 3 && this.active; i++) {
        // Leave the first recovery immediate; back off subsequent failures.
        if (i > 0) await new Promise((r) => setTimeout(r, 500 * 2 ** i));
        if (!this.active) return;
        try {
          await this.connect(true);
          this.dedupeUntil = Date.now() + RECONNECT_DEDUPE_WINDOW_MS;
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
    this.promoteAllUnfinalized();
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
      this.active = false;
      if (this.ready && this.socket?.readyState === WebSocket.OPEN) {
        this.socket.send(
          JSON.stringify({ realtimeInput: { audioStreamEnd: true } }),
        );
        await new Promise<void>((resolve) => {
          const done = () => {
            clearTimeout(timeout);
            if (this.stopResolve === done) this.stopResolve = undefined;
            resolve();
          };
          const timeout = setTimeout(done, STOP_DRAIN_MS);
          this.stopResolve = done;
        });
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
    this.ready = false;
    this.handoffInProgress = false;
    clearTimeout(this.timer);
    this.timer = undefined;
    clearTimeout(this.handoffTimer);
    this.handoffTimer = undefined;
    const resolveStop = this.stopResolve;
    this.stopResolve = undefined;
    resolveStop?.();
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
    this.pendingSpeechAt = 0;
    this.lastFinalText = "";
    this.dedupeUntil = 0;
    await this.mic.release();
    this.pending = [];
    this.callbacks.onState("stopped");
  }
}
