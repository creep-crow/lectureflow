import { sleepUntilAbort } from "./abortable-sleep";
import {
  GeminiChunks,
  type GeminiChunksOptions,
  type PreviousSpeakerTurn,
  type TranscribeChunkResponse,
} from "./gemini-chunks";
import {
  GeminiLive,
  type GeminiLiveOptions,
  type LiveFallbackHandoff,
  type LiveUsageReport,
} from "./gemini-live";
import { isAuthFailure, type CaptureHealthEvent } from "./mic-capture";

export type FailoverProbeState =
  | "idle"
  | "probing"
  | "exhausted"
  | "auth_failed"
  | "manual_retrying";

export type FailoverLifecycleState =
  | "idle"
  | "live"
  | "fallback"
  | "stopping"
  | "stopped"
  | "disposed";

export type FailoverModeState = {
  activeMode: "live" | "chunks";
  fallbackActive: boolean;
  probeState: FailoverProbeState;
  reason?: string;
  probeAttempt?: number;
  maxProbes?: number;
};

export type GeminiFailoverCallbacks = {
  token: (
    signal?: AbortSignal,
  ) => Promise<{ token: string; model: string; config: unknown }>;
  transcribe: (
    audio: string,
    previousTranscript?: string,
    previousSpeakers?: PreviousSpeakerTurn[],
  ) => Promise<TranscribeChunkResponse>;
  onFinal: (text: string, at?: number, speaker?: string) => void;
  onInterim: (text: string) => void;
  onState: (s: "connecting" | "live" | "reconnecting" | "stopped") => void;
  onLevel: (n: number) => void;
  onError: (s: string) => void;
  onModeChange?: (state: FailoverModeState) => void;
  onCaptureHealth?: (event: CaptureHealthEvent) => void;
  onStream?: (stream: MediaStream | null) => void;
  onUsage?: (event: LiveUsageReport) => void | Promise<void>;
};

export type GeminiFailoverOptions = {
  preferredMode: "live" | "chunks";
  probeIntervalsMs?: number[];
  maxProbes?: number;
  liveStabilityWindowMs?: number;
  now?: () => number;
  liveOptions?: GeminiLiveOptions;
  chunkOptions?: GeminiChunksOptions;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
};

const DEFAULT_PROBE_INTERVALS_MS = [15000, 30000, 60000, 120000, 240000];
const DEFAULT_MAX_PROBES = 5;
const DEFAULT_LIVE_STABILITY_WINDOW_MS = 60000;

type BufferedFinal = { text: string; at?: number; speaker?: string };

type DrainBarrier = {
  kind: "chunks";
  instance: GeminiChunks;
  done: Promise<void> | null;
  settled: boolean;
  finals: BufferedFinal[];
};

type LiveBuffer = {
  kind: "live";
  finals: BufferedFinal[];
};

type OrderedStage = DrainBarrier | LiveBuffer;

export class GeminiFailoverController {
  private activeLive: GeminiLive | null = null;
  private activeChunks: GeminiChunks | null = null;
  private stoppingLive: GeminiLive | null = null;
  private stoppingChunks: GeminiChunks | null = null;
  private probingLive: GeminiLive | null = null;
  private manualRetryingLive: GeminiLive | null = null;
  private manualRetryAbort: AbortController | null = null;
  private manualRetryPromise?: Promise<boolean>;
  private activeRebind: {
    target: GeminiLive | GeminiChunks;
    promise: Promise<boolean>;
  } | null = null;
  private outputQueue: OrderedStage[] = [];
  private probeAbort: AbortController | null = null;
  private state: FailoverLifecycleState = "idle";
  private fallbackCaptureReady = false;
  private probeState: FailoverProbeState = "idle";
  private fallbackReason?: string;
  private consumedProbeAttempts = 0;
  private livePromotedAt: number | null = null;
  private lastDeviceId = "";
  private stopPromise?: Promise<void>;
  private cleanupPromise?: Promise<void>;

  private readonly preferredMode: "live" | "chunks";
  private readonly probeIntervalsMs: number[];
  private readonly maxProbes: number;
  private readonly liveStabilityWindowMs: number;
  private readonly nowFn: () => number;
  private readonly liveOptions?: GeminiLiveOptions;
  private readonly chunkOptions?: GeminiChunksOptions;
  private readonly sleepFn: (ms: number, signal: AbortSignal) => Promise<void>;

  constructor(
    private callbacks: GeminiFailoverCallbacks,
    options: GeminiFailoverOptions,
  ) {
    this.preferredMode = options.preferredMode;
    this.probeIntervalsMs =
      options.probeIntervalsMs && options.probeIntervalsMs.length > 0
        ? options.probeIntervalsMs
        : DEFAULT_PROBE_INTERVALS_MS;
    this.maxProbes = Math.max(0, options.maxProbes ?? DEFAULT_MAX_PROBES);
    this.liveStabilityWindowMs = Math.max(
      0,
      options.liveStabilityWindowMs !== undefined &&
        Number.isFinite(options.liveStabilityWindowMs)
        ? options.liveStabilityWindowMs
        : DEFAULT_LIVE_STABILITY_WINDOW_MS,
    );
    this.nowFn =
      options.now ??
      (() =>
        typeof performance !== "undefined" &&
        typeof performance.now === "function"
          ? performance.now()
          : Date.now());
    this.liveOptions = options.liveOptions;
    this.chunkOptions = options.chunkOptions;
    this.sleepFn = options.sleep ?? sleepUntilAbort;
  }

  get lifecycleState(): FailoverLifecycleState {
    return this.state;
  }

  get isFallbackActive(): boolean {
    return this.state === "fallback";
  }

  get currentProbeState(): FailoverProbeState {
    return this.probeState;
  }

  private emitModeChange(state: FailoverModeState) {
    this.probeState = state.probeState;
    this.callbacks.onModeChange?.(state);
  }

  private rejectFallbackHandoff(
    handoff: LiveFallbackHandoff,
  ): void | Promise<void> {
    if (handoff.bufferedPcm.length > 0 && this.state !== "disposed") {
      this.callbacks.onError("重连未能完成，停止前缓存的部分语音未能发送。");
    }
    if (handoff.mic) {
      return handoff.mic.release();
    }
  }

  private isChunksCaptureActive(chunks: GeminiChunks | null): boolean {
    if (!chunks) return false;
    return typeof chunks.isCaptureActive === "function"
      ? chunks.isCaptureActive()
      : true;
  }

  private isChunksMicRebinding(chunks: GeminiChunks | null): boolean {
    if (!chunks) return false;
    return typeof chunks.isMicRebinding === "function"
      ? chunks.isMicRebinding()
      : false;
  }

  private async waitForActiveRebind(signal?: AbortSignal): Promise<void> {
    while (
      this.activeRebind &&
      this.activeChunks &&
      this.activeRebind.target === this.activeChunks
    ) {
      if (signal?.aborted) return;
      const pending = this.activeRebind.promise;
      await new Promise<void>((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          signal?.removeEventListener("abort", finish);
          resolve();
        };
        if (signal) {
          if (signal.aborted) {
            finish();
            return;
          }
          signal.addEventListener("abort", finish, { once: true });
        }
        void pending.then(finish, finish);
      });
      if (signal?.aborted) return;
    }
  }

  private resetProbeBudget() {
    this.consumedProbeAttempts = 0;
    this.livePromotedAt = null;
  }

  private cancelManualRetry() {
    this.manualRetryAbort?.abort();
    this.manualRetryAbort = null;
    const manualRetry = this.manualRetryingLive;
    this.manualRetryingLive = null;
    if (manualRetry) void manualRetry.cleanup();
  }

  async start(deviceId = "") {
    this.state = "live";
    this.fallbackCaptureReady = false;
    this.fallbackReason = undefined;
    this.resetProbeBudget();
    this.outputQueue = [];
    this.lastDeviceId = deviceId;

    if (this.preferredMode === "chunks") {
      this.emitModeChange({
        activeMode: "chunks",
        fallbackActive: false,
        probeState: "idle",
      });
      const chunks = this.createChunksInstance();
      this.activeChunks = chunks;
      try {
        await chunks.start(deviceId);
      } catch (e) {
        if (this.activeChunks === chunks) {
          this.activeChunks = null;
          if (this.state === "live") this.state = "stopped";
        }
        throw e;
      }
      return;
    }

    this.emitModeChange({
      activeMode: "live",
      fallbackActive: false,
      probeState: "idle",
    });
    const live = this.createLiveInstance();
    this.activeLive = live;
    try {
      await live.start(deviceId);
    } catch (e) {
      if (this.activeLive === live) {
        this.activeLive = null;
        if (this.state === "live") this.state = "stopped";
      }
      throw e;
    }
  }

  private hasDrainingChunks(chunks: GeminiChunks): boolean {
    return this.outputQueue.some(
      (entry) => entry.kind === "chunks" && entry.instance === chunks,
    );
  }

  private enqueueLiveFinal(text: string, at?: number) {
    if (this.outputQueue.length === 0) {
      this.callbacks.onFinal(text, at);
      return;
    }
    const tail = this.outputQueue.at(-1);
    if (tail && tail.kind === "live") {
      tail.finals.push({ text, at });
    } else {
      this.outputQueue.push({ kind: "live", finals: [{ text, at }] });
    }
    this.flushOutputQueue();
  }

  private enqueueChunksFinal(
    chunks: GeminiChunks,
    text: string,
    at?: number,
    speaker?: string,
  ) {
    if (this.outputQueue.length === 0) {
      this.callbacks.onFinal(text, at, speaker);
      return;
    }
    const stage = this.outputQueue.find(
      (entry): entry is DrainBarrier =>
        entry.kind === "chunks" && entry.instance === chunks,
    );
    if (!stage) return;
    stage.finals.push({ text, at, speaker });
    this.flushOutputQueue();
  }

  private settleChunksBarrier(chunks: GeminiChunks) {
    const stage = this.outputQueue.find(
      (entry): entry is DrainBarrier =>
        entry.kind === "chunks" && entry.instance === chunks,
    );
    if (!stage) return;
    stage.settled = true;
    this.flushOutputQueue();
  }

  private isDisposed(): boolean {
    return this.state === "disposed";
  }

  private getPendingDrainPromises(): Promise<void>[] {
    return this.outputQueue
      .filter(
        (entry): entry is DrainBarrier =>
          entry.kind === "chunks" && !entry.settled && entry.done !== null,
      )
      .map((entry) => entry.done!);
  }

  private finishStop(emitModeReset: boolean) {
    for (const entry of this.outputQueue) {
      if (entry.kind === "chunks") entry.settled = true;
    }
    this.flushOutputQueue();
    this.outputQueue = [];
    if (this.state === "disposed" || this.state === "stopped") {
      return;
    }
    this.state = "stopped";
    this.callbacks.onInterim("");
    if (emitModeReset) {
      this.emitModeChange({
        activeMode: this.preferredMode,
        fallbackActive: false,
        probeState: "idle",
      });
    }
    this.callbacks.onState("stopped");
  }

  private handleInternalStop(emitModeReset: boolean) {
    this.activeLive = null;
    this.activeChunks = null;
    this.activeRebind = null;
    this.fallbackCaptureReady = false;
    this.fallbackReason = undefined;
    this.probeState = "idle";
    this.resetProbeBudget();
    this.cancelProbes();
    this.cancelManualRetry();

    if (this.getPendingDrainPromises().length === 0) {
      this.finishStop(emitModeReset);
      return;
    }

    if (this.stopPromise || this.cleanupPromise) {
      return;
    }
    const run = this.performStop().finally(() => {
      if (this.stopPromise === run) this.stopPromise = undefined;
    });
    this.stopPromise = run;
  }

  private flushOutputQueue() {
    if (this.isDisposed()) {
      this.outputQueue = [];
      return;
    }
    while (this.outputQueue.length > 0) {
      const head = this.outputQueue[0];
      if (head.kind === "live") {
        const finals = head.finals;
        head.finals = [];
        for (const item of finals) {
          this.callbacks.onFinal(item.text, item.at);
          if (this.isDisposed()) {
            this.outputQueue = [];
            return;
          }
        }
        this.outputQueue.shift();
        continue;
      }

      if (head.finals.length > 0) {
        const finals = head.finals;
        head.finals = [];
        for (const item of finals) {
          this.callbacks.onFinal(item.text, item.at, item.speaker);
          if (this.isDisposed()) {
            this.outputQueue = [];
            return;
          }
        }
      }
      if (head.settled) {
        this.outputQueue.shift();
        continue;
      }
      if (head.done === null && this.outputQueue.length === 1) {
        this.outputQueue.shift();
        continue;
      }
      break;
    }
  }

  private createLiveInstance(): GeminiLive {
    const live = new GeminiLive(
      {
        token: this.callbacks.token,
        onFinal: (text, at) => {
          if (
            this.state === "disposed" ||
            (this.activeLive !== live && this.stoppingLive !== live)
          ) {
            return;
          }
          this.enqueueLiveFinal(text, at);
        },
        onInterim: (text) => {
          if (
            this.state === "disposed" ||
            (this.activeLive !== live && this.stoppingLive !== live)
          ) {
            return;
          }
          this.callbacks.onInterim(text);
        },
        onState: (state) => {
          if (
            this.state === "disposed" ||
            this.state === "stopping" ||
            this.state === "stopped" ||
            this.activeLive !== live
          ) {
            return;
          }
          if (state === "stopped") {
            this.handleInternalStop(false);
            return;
          }
          this.callbacks.onState(state);
        },
        onLevel: (level) => {
          if (
            this.state === "disposed" ||
            this.state === "stopping" ||
            this.state === "stopped" ||
            this.activeLive !== live
          ) {
            return;
          }
          this.callbacks.onLevel(level);
        },
        onError: (msg) => {
          if (
            this.state === "disposed" ||
            (this.activeLive !== live && this.stoppingLive !== live)
          ) {
            return;
          }
          this.callbacks.onError(msg);
        },
        onCaptureHealth: (event) => {
          if (
            this.state === "disposed" ||
            this.state === "stopping" ||
            this.state === "stopped" ||
            this.activeLive !== live
          ) {
            return;
          }
          this.callbacks.onCaptureHealth?.(event);
        },
        onStream: (stream) => {
          if (
            this.state === "disposed" ||
            this.state === "stopped" ||
            this.activeLive !== live
          ) {
            return;
          }
          this.callbacks.onStream?.(stream);
        },
        onFallback: (handoff) => {
          if (this.state !== "live" || this.activeLive !== live) {
            return this.rejectFallbackHandoff(handoff);
          }
          return this.enterFallback(handoff);
        },
        onUsage: (usageEvent) => this.callbacks.onUsage?.(usageEvent),
      },
      this.liveOptions,
    );
    return live;
  }

  private createChunksInstance(): GeminiChunks {
    const chunks = new GeminiChunks(
      {
        transcribe: this.callbacks.transcribe,
        onFinal: (text, at, speaker) => {
          if (
            this.state === "disposed" ||
            (this.activeChunks !== chunks &&
              this.stoppingChunks !== chunks &&
              !this.hasDrainingChunks(chunks))
          ) {
            return;
          }
          this.enqueueChunksFinal(chunks, text, at, speaker);
        },
        onInterim: (text) => {
          if (
            this.state === "disposed" ||
            (this.activeChunks !== chunks && this.stoppingChunks !== chunks)
          ) {
            return;
          }
          this.callbacks.onInterim(text);
        },
        onState: (state) => {
          if (
            this.state === "disposed" ||
            this.state === "stopping" ||
            this.state === "stopped" ||
            this.activeChunks !== chunks
          ) {
            return;
          }
          if (state === "live") {
            this.fallbackCaptureReady = true;
          } else {
            this.fallbackCaptureReady = false;
            if (state === "stopped") {
              const wasFallback = this.state === "fallback";
              this.settleChunksBarrier(chunks);
              this.handleInternalStop(wasFallback);
              return;
            }
          }
          this.callbacks.onState(state);
        },
        onLevel: (level) => {
          if (
            this.state === "disposed" ||
            this.state === "stopping" ||
            this.state === "stopped" ||
            this.activeChunks !== chunks
          ) {
            return;
          }
          this.callbacks.onLevel(level);
        },
        onError: (msg) => {
          if (this.state === "disposed") return;
          if (
            this.activeChunks === chunks &&
            !this.isChunksCaptureActive(chunks)
          ) {
            this.fallbackCaptureReady = false;
            this.cancelProbes();
            this.cancelManualRetry();
          }
          if (
            this.activeChunks === chunks ||
            this.stoppingChunks === chunks ||
            this.hasDrainingChunks(chunks)
          ) {
            this.callbacks.onError(msg);
          }
        },
        onCaptureHealth: (event) => {
          if (
            this.state === "disposed" ||
            this.state === "stopped" ||
            this.activeChunks !== chunks
          ) {
            return;
          }
          this.callbacks.onCaptureHealth?.(event);
        },
        onStream: (stream) => {
          if (
            this.state === "disposed" ||
            this.state === "stopped" ||
            this.activeChunks !== chunks
          ) {
            return;
          }
          this.callbacks.onStream?.(stream);
        },
      },
      this.chunkOptions,
    );
    return chunks;
  }

  private enterFallback(handoff: LiveFallbackHandoff): void | Promise<void> {
    if (this.state !== "live") {
      return this.rejectFallbackHandoff(handoff);
    }
    if (
      this.livePromotedAt !== null &&
      this.nowFn() - this.livePromotedAt >= this.liveStabilityWindowMs
    ) {
      this.consumedProbeAttempts = 0;
    }
    this.livePromotedAt = null;
    this.activeLive = null;
    this.activeRebind = null;
    this.state = "fallback";
    this.fallbackCaptureReady = false;
    this.fallbackReason = handoff.reason;
    const willProbe =
      this.preferredMode === "live" &&
      this.consumedProbeAttempts < this.maxProbes;
    this.emitModeChange({
      activeMode: "chunks",
      fallbackActive: true,
      probeState: willProbe ? "probing" : "exhausted",
      reason: handoff.reason,
      probeAttempt: this.consumedProbeAttempts,
      maxProbes: this.maxProbes,
    });
    const chunks = this.createChunksInstance();
    this.activeChunks = chunks;
    if (this.outputQueue.length > 0) {
      this.outputQueue.push({
        kind: "chunks",
        instance: chunks,
        done: null,
        settled: false,
        finals: [],
      });
    }
    if (handoff.mic && handoff.mic.isRunning()) {
      chunks.startWithMic(handoff.mic, handoff.bufferedPcm);
      if (
        willProbe &&
        this.state === "fallback" &&
        this.activeChunks === chunks &&
        this.isChunksCaptureActive(chunks)
      ) {
        this.startProbeLoop();
      }
      return;
    }
    if (handoff.mic) {
      void handoff.mic.release();
    }
    return chunks.start(this.lastDeviceId, handoff.bufferedPcm).then(
      () => {
        if (
          this.state !== "fallback" ||
          this.activeChunks !== chunks ||
          !this.fallbackCaptureReady ||
          !this.isChunksCaptureActive(chunks)
        ) {
          return;
        }
        if (willProbe) this.startProbeLoop();
      },
      (err) => {
        this.settleChunksBarrier(chunks);
        if (this.activeChunks === chunks) {
          this.activeChunks = null;
          if (this.state === "fallback") {
            this.state = "stopped";
          }
        }
        if (this.state !== "disposed" && this.state !== "stopping") {
          const message =
            err instanceof Error && err.message
              ? err.message
              : typeof err === "string" && err
                ? err
                : "无法启动分段转写。";
          this.callbacks.onError(message);
        }
        throw err;
      },
    );
  }

  private completeLiveHandoff(candidate: GeminiLive): boolean {
    const previousChunks = this.activeChunks;
    if (
      this.state !== "fallback" ||
      !previousChunks ||
      !this.fallbackCaptureReady ||
      !this.isChunksCaptureActive(previousChunks) ||
      this.isChunksMicRebinding(previousChunks)
    ) {
      void candidate.cleanup();
      return false;
    }
    const { mic, drain } = previousChunks.detachMicForHandoff();
    if (!mic.isRunning()) {
      void mic.release();
      void candidate.cleanup();
      if (previousChunks.queuedCount > 0) {
        let barrier = this.outputQueue.find(
          (entry): entry is DrainBarrier =>
            entry.kind === "chunks" && entry.instance === previousChunks,
        );
        if (!barrier) {
          barrier = {
            kind: "chunks",
            instance: previousChunks,
            done: drain,
            settled: false,
            finals: [],
          };
          this.outputQueue.push(barrier);
        } else {
          barrier.done = drain;
        }
        const currentBarrier = barrier;
        void drain.finally(() => {
          currentBarrier.settled = true;
          this.flushOutputQueue();
        });
      } else {
        this.settleChunksBarrier(previousChunks);
      }
      this.handleInternalStop(true);
      return false;
    }

    this.activeChunks = null;
    this.state = "live";
    this.fallbackCaptureReady = false;
    this.fallbackReason = undefined;

    let barrier = this.outputQueue.find(
      (entry): entry is DrainBarrier =>
        entry.kind === "chunks" && entry.instance === previousChunks,
    );
    if (!barrier) {
      barrier = {
        kind: "chunks",
        instance: previousChunks,
        done: drain,
        settled: false,
        finals: [],
      };
      this.outputQueue.push(barrier);
    } else {
      barrier.done = drain;
    }
    this.outputQueue.push({ kind: "live", finals: [] });

    this.activeLive = candidate;
    this.livePromotedAt = this.nowFn();
    candidate.attachMic(mic);

    this.emitModeChange({
      activeMode: "live",
      fallbackActive: false,
      probeState: "idle",
    });
    this.callbacks.onState("live");

    const currentBarrier = barrier;
    void drain.finally(() => {
      currentBarrier.settled = true;
      this.flushOutputQueue();
    });
    return true;
  }

  private canPromoteLive(): boolean {
    return (
      this.state === "fallback" &&
      this.fallbackCaptureReady &&
      this.isChunksCaptureActive(this.activeChunks)
    );
  }

  private startProbeLoop() {
    if (
      !this.canPromoteLive() ||
      this.preferredMode !== "live" ||
      this.consumedProbeAttempts >= this.maxProbes
    ) {
      return;
    }
    this.cancelProbes();
    const abort = new AbortController();
    this.probeAbort = abort;
    const signal = abort.signal;

    void (async () => {
      while (this.consumedProbeAttempts < this.maxProbes) {
        const interval =
          this.probeIntervalsMs[
            Math.min(this.consumedProbeAttempts, this.probeIntervalsMs.length - 1)
          ];
        await this.sleepFn(interval, signal);
        if (
          signal.aborted ||
          !this.canPromoteLive() ||
          this.manualRetryPromise
        ) {
          return;
        }

        await this.waitForActiveRebind(signal);
        if (
          signal.aborted ||
          !this.canPromoteLive() ||
          this.manualRetryPromise
        ) {
          return;
        }
        if (this.isChunksMicRebinding(this.activeChunks)) {
          continue;
        }

        this.consumedProbeAttempts += 1;
        const candidate = this.createLiveInstance();
        this.probingLive = candidate;
        try {
          await candidate.connectOnly();
        } catch (e) {
          if (this.probingLive === candidate) this.probingLive = null;
          await candidate.cleanup();
          if (signal.aborted || !this.canPromoteLive()) {
            return;
          }
          if (isAuthFailure(e)) {
            if (this.probeAbort === abort) this.probeAbort = null;
            this.emitModeChange({
              activeMode: "chunks",
              fallbackActive: true,
              probeState: "auth_failed",
              reason: this.fallbackReason,
              probeAttempt: this.consumedProbeAttempts,
              maxProbes: this.maxProbes,
            });
            return;
          }
          continue;
        }

        await this.waitForActiveRebind(signal);
        if (signal.aborted || !this.canPromoteLive()) {
          if (this.probingLive === candidate) this.probingLive = null;
          await candidate.cleanup();
          return;
        }
        if (this.isChunksMicRebinding(this.activeChunks)) {
          if (this.probingLive === candidate) this.probingLive = null;
          await candidate.cleanup();
          this.consumedProbeAttempts = Math.max(
            0,
            this.consumedProbeAttempts - 1,
          );
          continue;
        }

        this.probingLive = null;
        if (this.completeLiveHandoff(candidate)) {
          if (this.probeAbort === abort) this.probeAbort = null;
          return;
        }
        if (
          !signal.aborted &&
          this.canPromoteLive() &&
          this.isChunksMicRebinding(this.activeChunks)
        ) {
          this.consumedProbeAttempts = Math.max(
            0,
            this.consumedProbeAttempts - 1,
          );
          continue;
        }
        if (this.probeAbort === abort) this.probeAbort = null;
        return;
      }

      if (!signal.aborted && this.canPromoteLive()) {
        if (this.probeAbort === abort) this.probeAbort = null;
        this.emitModeChange({
          activeMode: "chunks",
          fallbackActive: true,
          probeState: "exhausted",
          reason: this.fallbackReason,
          probeAttempt: this.consumedProbeAttempts,
          maxProbes: this.maxProbes,
        });
      }
    })();
  }

  retryLiveNow(): Promise<boolean> {
    if (this.manualRetryPromise) return this.manualRetryPromise;
    if (!this.canPromoteLive() || this.probingLive !== null) {
      return Promise.resolve(false);
    }

    this.cancelProbes();
    this.emitModeChange({
      activeMode: "chunks",
      fallbackActive: true,
      probeState: "manual_retrying",
      reason: this.fallbackReason,
      probeAttempt: this.consumedProbeAttempts,
      maxProbes: this.maxProbes,
    });

    const abort = new AbortController();
    this.manualRetryAbort = abort;
    const signal = abort.signal;
    const candidate = this.createLiveInstance();
    this.manualRetryingLive = candidate;
    const run = (async (): Promise<boolean> => {
      try {
        await candidate.connectOnly();
      } catch (e) {
        if (this.manualRetryingLive === candidate) {
          this.manualRetryingLive = null;
        }
        await candidate.cleanup();
        if (signal.aborted || !this.canPromoteLive()) {
          return false;
        }
        this.emitModeChange({
          activeMode: "chunks",
          fallbackActive: true,
          probeState: isAuthFailure(e) ? "auth_failed" : "exhausted",
          reason: this.fallbackReason,
          probeAttempt: this.consumedProbeAttempts,
          maxProbes: this.maxProbes,
        });
        return false;
      }

      await this.waitForActiveRebind(signal);

      if (this.manualRetryingLive === candidate) {
        this.manualRetryingLive = null;
      }
      if (
        signal.aborted ||
        !this.canPromoteLive() ||
        this.isChunksMicRebinding(this.activeChunks)
      ) {
        await candidate.cleanup();
        if (!signal.aborted && this.canPromoteLive()) {
          this.emitModeChange({
            activeMode: "chunks",
            fallbackActive: true,
            probeState: "exhausted",
            reason: this.fallbackReason,
            probeAttempt: this.consumedProbeAttempts,
            maxProbes: this.maxProbes,
          });
        }
        return false;
      }

      return this.completeLiveHandoff(candidate);
    })().finally(() => {
      if (this.manualRetryAbort === abort) {
        this.manualRetryAbort = null;
      }
      if (this.manualRetryPromise === run) {
        this.manualRetryPromise = undefined;
      }
    });

    this.manualRetryPromise = run;
    return run;
  }

  cancelProbes() {
    this.probeAbort?.abort();
    this.probeAbort = null;
    const probe = this.probingLive;
    this.probingLive = null;
    if (probe) void probe.cleanup();
  }

  getActiveDeviceId(): string {
    return (
      this.activeLive?.getActiveDeviceId() ||
      this.activeChunks?.getActiveDeviceId() ||
      ""
    );
  }

  async resumeCapture(): Promise<boolean> {
    if (this.activeLive) return this.activeLive.resumeCapture();
    if (this.activeChunks) return this.activeChunks.resumeCapture();
    return false;
  }

  rebindMic(deviceId = ""): Promise<boolean> {
    this.lastDeviceId = deviceId;
    const target = this.activeLive ?? this.activeChunks;
    if (!target) return Promise.resolve(false);
    const isChunksTarget = target === this.activeChunks;
    const run = target.rebindMic(deviceId).then(
      (rebound) => {
        if (
          rebound &&
          isChunksTarget &&
          this.state === "fallback" &&
          this.activeChunks === target &&
          this.isChunksCaptureActive(target)
        ) {
          this.fallbackCaptureReady = true;
          if (
            this.preferredMode === "live" &&
            this.consumedProbeAttempts < this.maxProbes &&
            !this.probeAbort &&
            !this.manualRetryPromise
          ) {
            this.emitModeChange({
              activeMode: "chunks",
              fallbackActive: true,
              probeState: "probing",
              reason: this.fallbackReason,
              probeAttempt: this.consumedProbeAttempts,
              maxProbes: this.maxProbes,
            });
            this.startProbeLoop();
          }
        }
        return rebound;
      },
      (error) => {
        if (
          isChunksTarget &&
          this.activeChunks === target &&
          !this.isChunksCaptureActive(target)
        ) {
          this.fallbackCaptureReady = false;
          this.cancelProbes();
          this.cancelManualRetry();
          if (
            this.state === "fallback" &&
            (this.probeState === "probing" ||
              this.probeState === "manual_retrying")
          ) {
            this.emitModeChange({
              activeMode: "chunks",
              fallbackActive: true,
              probeState: "idle",
              reason: this.fallbackReason,
              probeAttempt: this.consumedProbeAttempts,
              maxProbes: this.maxProbes,
            });
          }
        }
        throw error;
      },
    );
    const entry = {
      target,
      promise: run.finally(() => {
        if (this.activeRebind === entry) {
          this.activeRebind = null;
        }
      }),
    };
    this.activeRebind = entry;
    return entry.promise;
  }

  stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    if (this.cleanupPromise) return this.cleanupPromise;
    if (this.state === "stopped" || this.state === "disposed") {
      return Promise.resolve();
    }
    const run = this.performStop().finally(() => {
      if (this.stopPromise === run) this.stopPromise = undefined;
    });
    this.stopPromise = run;
    return run;
  }

  private async performStop() {
    this.state = "stopping";
    this.activeRebind = null;
    this.cancelProbes();
    this.manualRetryAbort?.abort();
    this.manualRetryAbort = null;
    const manualRetry = this.manualRetryingLive;
    this.manualRetryingLive = null;
    const live = this.activeLive;
    const chunks = this.activeChunks;
    const drainingPromises = this.getPendingDrainPromises();
    this.activeLive = null;
    this.activeChunks = null;
    this.stoppingLive = live;
    this.stoppingChunks = chunks;
    this.fallbackCaptureReady = false;
    this.fallbackReason = undefined;
    this.probeState = "idle";
    this.resetProbeBudget();

    try {
      await Promise.allSettled([
        live?.stop(),
        chunks?.stop(),
        ...drainingPromises,
        manualRetry?.cleanup(),
      ]);
      if (this.state === "stopping" && this.outputQueue.length > 0) {
        for (const entry of this.outputQueue) {
          if (entry.kind === "chunks") entry.settled = true;
        }
        this.flushOutputQueue();
      }
    } finally {
      this.stoppingLive = null;
      this.stoppingChunks = null;
      this.outputQueue = [];
      if (this.state === "stopping") {
        this.state = "stopped";
        this.callbacks.onInterim("");
        this.emitModeChange({
          activeMode: this.preferredMode,
          fallbackActive: false,
          probeState: "idle",
        });
        this.callbacks.onState("stopped");
      }
    }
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
    this.state = "disposed";
    this.activeRebind = null;
    this.cancelProbes();
    this.manualRetryAbort?.abort();
    this.manualRetryAbort = null;
    const manualRetry = this.manualRetryingLive;
    this.manualRetryingLive = null;
    const liveInstances = new Set<GeminiLive>();
    if (this.activeLive) liveInstances.add(this.activeLive);
    if (this.stoppingLive) liveInstances.add(this.stoppingLive);
    const drainingChunks = new Set<GeminiChunks>(
      this.outputQueue
        .filter((entry): entry is DrainBarrier => entry.kind === "chunks")
        .map((entry) => entry.instance),
    );
    if (this.activeChunks) drainingChunks.add(this.activeChunks);
    if (this.stoppingChunks) drainingChunks.add(this.stoppingChunks);
    this.activeLive = null;
    this.activeChunks = null;
    this.stoppingLive = null;
    this.stoppingChunks = null;
    this.outputQueue = [];
    this.fallbackCaptureReady = false;
    this.fallbackReason = undefined;
    this.probeState = "idle";
    this.resetProbeBudget();
    await Promise.all([
      ...[...liveInstances].map((instance) => instance.cleanup(reason)),
      ...[...drainingChunks].map((instance) => instance.cleanup()),
      manualRetry?.cleanup(),
    ]);
  }
}
