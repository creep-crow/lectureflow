import { GeminiChunks, type GeminiChunksOptions } from "./gemini-chunks";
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
  transcribe: (audio: string, previousTranscript?: string) => Promise<string>;
  onFinal: (text: string, at?: number) => void;
  onInterim: (text: string) => void;
  onState: (s: "connecting" | "live" | "reconnecting" | "stopped") => void;
  onLevel: (n: number) => void;
  onError: (s: string) => void;
  onModeChange?: (state: FailoverModeState) => void;
  onCaptureHealth?: (event: CaptureHealthEvent) => void;
  onUsage?: (event: LiveUsageReport) => void | Promise<void>;
};

export type GeminiFailoverOptions = {
  preferredMode: "live" | "chunks";
  probeIntervalsMs?: number[];
  maxProbes?: number;
  liveOptions?: GeminiLiveOptions;
  chunkOptions?: GeminiChunksOptions;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
};

const DEFAULT_PROBE_INTERVALS_MS = [15000, 30000, 60000, 120000, 240000];
const DEFAULT_MAX_PROBES = 5;

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

type BufferedFinal = { text: string; at?: number };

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
  private manualRetryPromise?: Promise<boolean>;
  private outputQueue: OrderedStage[] = [];
  private probeAbort: AbortController | null = null;
  private fallbackActive = false;
  private fallbackCaptureReady = false;
  private probeState: FailoverProbeState = "idle";
  private fallbackReason?: string;
  private stopping = false;
  private disposed = false;
  private lastDeviceId = "";
  private stopPromise?: Promise<void>;
  private cleanupPromise?: Promise<void>;

  private readonly preferredMode: "live" | "chunks";
  private readonly probeIntervalsMs: number[];
  private readonly maxProbes: number;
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
    this.liveOptions = options.liveOptions;
    this.chunkOptions = options.chunkOptions;
    this.sleepFn = options.sleep ?? defaultSleep;
  }

  get isFallbackActive(): boolean {
    return this.fallbackActive;
  }

  get currentProbeState(): FailoverProbeState {
    return this.probeState;
  }

  private emitModeChange(state: FailoverModeState) {
    this.probeState = state.probeState;
    this.callbacks.onModeChange?.(state);
  }

  async start(deviceId = "") {
    this.disposed = false;
    this.stopping = false;
    this.fallbackActive = false;
    this.fallbackCaptureReady = false;
    this.fallbackReason = undefined;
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
      await chunks.start(deviceId);
      return;
    }

    this.emitModeChange({
      activeMode: "live",
      fallbackActive: false,
      probeState: "idle",
    });
    const live = this.createLiveInstance();
    this.activeLive = live;
    await live.start(deviceId);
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

  private enqueueChunksFinal(chunks: GeminiChunks, text: string, at?: number) {
    if (this.outputQueue.length === 0) {
      this.callbacks.onFinal(text, at);
      return;
    }
    const stage = this.outputQueue.find(
      (entry): entry is DrainBarrier =>
        entry.kind === "chunks" && entry.instance === chunks,
    );
    if (!stage) return;
    stage.finals.push({ text, at });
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

  private flushOutputQueue() {
    if (this.disposed) {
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
          if (this.disposed) {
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
          this.callbacks.onFinal(item.text, item.at);
          if (this.disposed) {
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
            this.disposed ||
            (this.activeLive !== live && this.stoppingLive !== live)
          ) {
            return;
          }
          this.enqueueLiveFinal(text, at);
        },
        onInterim: (text) => {
          if (
            this.disposed ||
            (this.activeLive !== live && this.stoppingLive !== live)
          ) {
            return;
          }
          this.callbacks.onInterim(text);
        },
        onState: (state) => {
          if (this.disposed || this.stopping || this.activeLive !== live) return;
          this.callbacks.onState(state);
        },
        onLevel: (level) => {
          if (this.disposed || this.stopping || this.activeLive !== live) return;
          this.callbacks.onLevel(level);
        },
        onError: (msg) => {
          if (
            this.disposed ||
            (this.activeLive !== live && this.stoppingLive !== live)
          ) {
            return;
          }
          this.callbacks.onError(msg);
        },
        onCaptureHealth: (event) => {
          if (this.disposed || this.stopping || this.activeLive !== live) return;
          this.callbacks.onCaptureHealth?.(event);
        },
        onFallback: (handoff) => {
          if (this.disposed || this.stopping || this.activeLive !== live) return;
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
        onFinal: (text, at) => {
          if (
            this.disposed ||
            (this.activeChunks !== chunks &&
              this.stoppingChunks !== chunks &&
              !this.hasDrainingChunks(chunks))
          ) {
            return;
          }
          this.enqueueChunksFinal(chunks, text, at);
        },
        onInterim: (text) => {
          if (
            this.disposed ||
            (this.activeChunks !== chunks && this.stoppingChunks !== chunks)
          ) {
            return;
          }
          this.callbacks.onInterim(text);
        },
        onState: (state) => {
          if (this.disposed || this.stopping || this.activeChunks !== chunks) {
            return;
          }
          if (state === "live") {
            this.fallbackCaptureReady = true;
          } else {
            this.fallbackCaptureReady = false;
            if (state === "stopped") {
              this.settleChunksBarrier(chunks);
            }
          }
          this.callbacks.onState(state);
        },
        onLevel: (level) => {
          if (this.disposed || this.stopping || this.activeChunks !== chunks) {
            return;
          }
          this.callbacks.onLevel(level);
        },
        onError: (msg) => {
          if (this.disposed) return;
          if (
            this.activeChunks === chunks ||
            this.stoppingChunks === chunks ||
            this.hasDrainingChunks(chunks)
          ) {
            this.callbacks.onError(msg);
          }
        },
        onCaptureHealth: (event) => {
          if (this.disposed || this.activeChunks !== chunks) return;
          this.callbacks.onCaptureHealth?.(event);
        },
      },
      this.chunkOptions,
    );
    return chunks;
  }

  private enterFallback(handoff: LiveFallbackHandoff): void | Promise<void> {
    if (this.disposed || this.stopping || this.fallbackActive) {
      if (handoff.mic) void handoff.mic.release();
      return;
    }
    this.activeLive = null;
    this.fallbackActive = true;
    this.fallbackCaptureReady = false;
    this.fallbackReason = handoff.reason;
    const willProbe = this.preferredMode === "live" && this.maxProbes > 0;
    this.emitModeChange({
      activeMode: "chunks",
      fallbackActive: true,
      probeState: willProbe ? "probing" : "exhausted",
      reason: handoff.reason,
      probeAttempt: 0,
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
      if (willProbe) this.startProbeLoop();
      return;
    }
    return chunks.start(this.lastDeviceId).then(
      () => {
        if (
          this.disposed ||
          this.stopping ||
          this.activeChunks !== chunks ||
          !this.fallbackCaptureReady
        ) {
          return;
        }
        if (willProbe) this.startProbeLoop();
      },
      (err) => {
        this.settleChunksBarrier(chunks);
        throw err;
      },
    );
  }

  private completeLiveHandoff(candidate: GeminiLive) {
    const previousChunks = this.activeChunks;
    if (!previousChunks || !this.fallbackCaptureReady) {
      void candidate.cleanup();
      return;
    }
    this.activeChunks = null;
    this.fallbackActive = false;
    this.fallbackCaptureReady = false;
    this.fallbackReason = undefined;

    const { mic, drain } = previousChunks.detachMicForHandoff();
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
  }

  private startProbeLoop() {
    if (
      this.disposed ||
      this.stopping ||
      !this.fallbackActive ||
      this.preferredMode !== "live" ||
      this.maxProbes <= 0
    ) {
      return;
    }
    this.cancelProbes();
    const abort = new AbortController();
    this.probeAbort = abort;
    const signal = abort.signal;

    void (async () => {
      for (let attempt = 0; attempt < this.maxProbes; attempt++) {
        const interval =
          this.probeIntervalsMs[
            Math.min(attempt, this.probeIntervalsMs.length - 1)
          ];
        await this.sleepFn(interval, signal);
        if (
          signal.aborted ||
          this.disposed ||
          this.stopping ||
          !this.fallbackActive ||
          !this.activeChunks ||
          this.manualRetryPromise
        ) {
          return;
        }

        const candidate = this.createLiveInstance();
        this.probingLive = candidate;
        try {
          await candidate.connectOnly();
        } catch (e) {
          if (this.probingLive === candidate) this.probingLive = null;
          await candidate.cleanup();
          if (
            signal.aborted ||
            this.disposed ||
            this.stopping ||
            !this.fallbackActive ||
            !this.activeChunks
          ) {
            return;
          }
          if (isAuthFailure(e)) {
            if (this.probeAbort === abort) this.probeAbort = null;
            this.emitModeChange({
              activeMode: "chunks",
              fallbackActive: true,
              probeState: "auth_failed",
              reason: this.fallbackReason,
              probeAttempt: attempt + 1,
              maxProbes: this.maxProbes,
            });
            return;
          }
          continue;
        }

        if (
          signal.aborted ||
          this.disposed ||
          this.stopping ||
          !this.fallbackActive ||
          !this.activeChunks
        ) {
          if (this.probingLive === candidate) this.probingLive = null;
          await candidate.cleanup();
          return;
        }

        this.probingLive = null;
        if (this.probeAbort === abort) this.probeAbort = null;
        this.completeLiveHandoff(candidate);
        return;
      }

      if (
        !signal.aborted &&
        !this.disposed &&
        !this.stopping &&
        this.fallbackActive &&
        this.activeChunks
      ) {
        if (this.probeAbort === abort) this.probeAbort = null;
        this.emitModeChange({
          activeMode: "chunks",
          fallbackActive: true,
          probeState: "exhausted",
          reason: this.fallbackReason,
          probeAttempt: this.maxProbes,
          maxProbes: this.maxProbes,
        });
      }
    })();
  }

  retryLiveNow(): Promise<boolean> {
    if (this.manualRetryPromise) return this.manualRetryPromise;
    if (
      this.disposed ||
      this.stopping ||
      !this.fallbackActive ||
      !this.fallbackCaptureReady ||
      !this.activeChunks ||
      this.probingLive !== null
    ) {
      return Promise.resolve(false);
    }

    this.cancelProbes();
    this.emitModeChange({
      activeMode: "chunks",
      fallbackActive: true,
      probeState: "manual_retrying",
      reason: this.fallbackReason,
      maxProbes: this.maxProbes,
    });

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
        if (
          this.disposed ||
          this.stopping ||
          !this.fallbackActive ||
          !this.activeChunks
        ) {
          return false;
        }
        this.emitModeChange({
          activeMode: "chunks",
          fallbackActive: true,
          probeState: isAuthFailure(e) ? "auth_failed" : "exhausted",
          reason: this.fallbackReason,
          maxProbes: this.maxProbes,
        });
        return false;
      }

      if (this.manualRetryingLive === candidate) {
        this.manualRetryingLive = null;
      }
      if (
        this.disposed ||
        this.stopping ||
        !this.fallbackActive ||
        !this.fallbackCaptureReady ||
        !this.activeChunks
      ) {
        await candidate.cleanup();
        return false;
      }

      this.completeLiveHandoff(candidate);
      return true;
    })().finally(() => {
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

  async rebindMic(deviceId = ""): Promise<boolean> {
    this.lastDeviceId = deviceId;
    if (this.activeLive) return this.activeLive.rebindMic(deviceId);
    if (this.activeChunks) return this.activeChunks.rebindMic(deviceId);
    return false;
  }

  stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    if (this.cleanupPromise) return this.cleanupPromise;
    const run = this.performStop().finally(() => {
      if (this.stopPromise === run) this.stopPromise = undefined;
    });
    this.stopPromise = run;
    return run;
  }

  private async performStop() {
    this.stopping = true;
    this.cancelProbes();
    const manualRetry = this.manualRetryingLive;
    this.manualRetryingLive = null;
    const live = this.activeLive;
    const chunks = this.activeChunks;
    const drainingPromises = this.outputQueue
      .filter(
        (entry): entry is DrainBarrier =>
          entry.kind === "chunks" && entry.done !== null,
      )
      .map((entry) => entry.done!);
    this.activeLive = null;
    this.activeChunks = null;
    this.stoppingLive = live;
    this.stoppingChunks = chunks;
    this.fallbackActive = false;
    this.fallbackCaptureReady = false;
    this.fallbackReason = undefined;
    this.probeState = "idle";

    try {
      await Promise.all([
        live?.stop(),
        chunks?.stop(),
        ...drainingPromises,
        manualRetry?.cleanup(),
      ]);
      if (!this.disposed && this.outputQueue.length > 0) {
        for (const entry of this.outputQueue) {
          if (entry.kind === "chunks") entry.settled = true;
        }
        this.flushOutputQueue();
      }
    } finally {
      this.stoppingLive = null;
      this.stoppingChunks = null;
      this.outputQueue = [];
      if (!this.disposed) {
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
    this.disposed = true;
    this.stopping = true;
    this.cancelProbes();
    const manualRetry = this.manualRetryingLive;
    this.manualRetryingLive = null;
    const live = this.activeLive;
    const chunks = this.activeChunks;
    const drainingChunks = new Set<GeminiChunks>(
      this.outputQueue
        .filter((entry): entry is DrainBarrier => entry.kind === "chunks")
        .map((entry) => entry.instance),
    );
    if (chunks) drainingChunks.add(chunks);
    this.activeLive = null;
    this.activeChunks = null;
    this.stoppingLive = null;
    this.stoppingChunks = null;
    this.outputQueue = [];
    this.fallbackActive = false;
    this.fallbackCaptureReady = false;
    this.fallbackReason = undefined;
    this.probeState = "idle";
    await Promise.all([
      live?.cleanup(reason),
      ...[...drainingChunks].map((instance) => instance.cleanup()),
      manualRetry?.cleanup(),
    ]);
  }
}
