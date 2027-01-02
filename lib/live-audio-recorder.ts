import {
  getClassroomAudioStore,
  readAudioMetadataWithRetry,
  type AppendLiveChunkInput,
  type AppendLiveChunkSegmentRange,
  type AudioWriteResult,
  type ClassroomAudioStore,
  type LiveAudioSessionHandle,
} from "./audio-store";

/**
 * 32 kbps Opus fits ~2 hours of lecture speech in ~28.8 MB (< 30 MB budget).
 */
export const DEFAULT_AUDIO_BITS_PER_SECOND = 32000;
export const DEFAULT_TIMESLICE_MS = 5000;
export const MAX_CONSECUTIVE_WRITE_ERRORS = 3;
export const MAX_INIT_READ_ATTEMPTS = 3;
export const DEFAULT_WRITE_RETRY_DELAY_MS = 50;

const PREFERRED_MIME_TYPES = [
  "audio/webm;codecs=opus",
  "audio/webm",
  "audio/mp4;codecs=mp4a.40.2",
  "audio/mp4",
] as const;

const RECORDER_RUNTIME_ERROR_WARNING =
  "本地音频录制异常中断，转写与笔记不受影响。";
const RECORDER_START_ERROR_WARNING =
  "本地音频录制启动失败，转写与笔记不受影响。";

export type MediaRecorderLike = {
  state: string;
  mimeType: string;
  ondataavailable: ((event: { data: Blob }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onstop: (() => void) | null;
  start(timeslice?: number): void;
  stop(): void;
  pause?(): void;
  resume?(): void;
};

export type MediaRecorderCtorLike = {
  new (stream: MediaStream, options?: MediaRecorderOptions): MediaRecorderLike;
  isTypeSupported?: (mimeType: string) => boolean;
};

export function selectSupportedAudioMimeType(
  recorderCtor?: Pick<MediaRecorderCtorLike, "isTypeSupported"> | null,
): string {
  const ctor =
    recorderCtor ??
    (typeof MediaRecorder !== "undefined" ? MediaRecorder : null);
  if (!ctor || typeof ctor.isTypeSupported !== "function") {
    return "";
  }
  for (const candidate of PREFERRED_MIME_TYPES) {
    try {
      if (ctor.isTypeSupported(candidate)) {
        return candidate;
      }
    } catch {
      // Ignore probe errors from non-standard environments.
    }
  }
  return "";
}

export type LiveAudioRecorderOptions = {
  classroomId: string;
  store?: ClassroomAudioStore;
  recorderCtor?: MediaRecorderCtorLike | null;
  audioBitsPerSecond?: number;
  timesliceMs?: number;
  retryDelayMs?: number;
  now?: () => number;
  onWarning?: (message: string) => void;
};

type ActiveRecorderSession = {
  recorder: MediaRecorderLike;
  stream: MediaStream;
  handle: LiveAudioSessionHandle | null;
  sessionIndex: number;
  allocatedSessionIndex: number | null;
  mimeType: string;
  timelineStartMs: number;
  audioStartMs: number;
  activeDurationMs: number;
  startedWallMs: number;
  paused: boolean;
  pausedTimelineMs: number | null;
  pendingPriorSegments: AppendLiveChunkSegmentRange[];
  stopping: boolean;
  closed: boolean;
};

/**
 * Captures compressed live microphone audio into IndexedDB alongside live
 * transcription. Never throws or blocks transcription/translation if
 * MediaRecorder is unsupported or browser storage quota is exceeded.
 */
export class LiveAudioRecorder {
  private readonly classroomId: string;
  private readonly store: ClassroomAudioStore;
  private readonly recorderCtor: MediaRecorderCtorLike | null;
  private readonly audioBitsPerSecond: number;
  private readonly timesliceMs: number;
  private readonly retryDelayMs: number;
  private readonly now: () => number;
  private readonly onWarning?: (message: string) => void;

  private activeSession: ActiveRecorderSession | null = null;
  private activeStream: MediaStream | null = null;
  private initialized = false;
  private disabled = false;
  private stopped = false;
  private warningEmitted = false;
  private sessionIndex = 0;
  private audioBaseMs = 0;
  private generation = 0;
  private transitionChain: Promise<void> = Promise.resolve();
  private writeChain: Promise<void> = Promise.resolve();
  private initPromise: Promise<void> | null = null;
  private cancelPendingInitWait: (() => void) | null = null;
  private cancelInitSleep: (() => void) | null = null;

  constructor(options: LiveAudioRecorderOptions) {
    this.classroomId = options.classroomId;
    this.store = options.store ?? getClassroomAudioStore();
    this.recorderCtor =
      options.recorderCtor !== undefined
        ? options.recorderCtor
        : typeof MediaRecorder !== "undefined"
          ? (MediaRecorder as unknown as MediaRecorderCtorLike)
          : null;
    this.audioBitsPerSecond =
      options.audioBitsPerSecond ?? DEFAULT_AUDIO_BITS_PER_SECOND;
    this.timesliceMs = options.timesliceMs ?? DEFAULT_TIMESLICE_MS;
    this.retryDelayMs = Math.max(
      0,
      options.retryDelayMs ?? DEFAULT_WRITE_RETRY_DELAY_MS,
    );
    this.now = options.now ?? (() => performance.now());
    this.onWarning = options.onWarning;
  }

  private emitWarningOnce(message: string) {
    if (this.warningEmitted) return;
    this.warningEmitted = true;
    this.onWarning?.(message);
  }

  private disableWithWarning(message: string) {
    this.disabled = true;
    this.cancelInitSleep?.();
    this.emitWarningOnce(message);
    const current = this.activeSession;
    if (current) {
      current.closed = true;
      this.activeSession = null;
      if (current.handle) {
        const handle = current.handle;
        current.handle = null;
        this.store.closeLiveSession?.(handle);
      }
      try {
        if (current.recorder.state !== "inactive") {
          current.recorder.stop();
        }
      } catch {
        // Ignore stop failures after disabling.
      }
    }
  }

  private handleUnexpectedRecorderStop(session: ActiveRecorderSession) {
    if (session.stopping || session.closed || this.stopped || this.disabled) {
      return;
    }
    session.closed = true;
    const finalDuration = this.sessionDurationMs(session);
    this.audioBaseMs = session.audioStartMs + finalDuration;
    session.activeDurationMs = finalDuration;
    session.startedWallMs = 0;
    session.paused = false;
    if (this.activeSession === session) {
      this.activeSession = null;
    }
    if (this.activeStream === session.stream) {
      this.activeStream = null;
    }
    try {
      if (session.recorder.state !== "inactive") {
        session.recorder.stop();
      }
    } catch {
      // Ignore stop failures after recorder error.
    }
    const handle = session.handle;
    if (handle) {
      session.handle = null;
      const pendingWrites = this.writeChain;
      this.writeChain = pendingWrites
        .catch(() => undefined)
        .then(() => {
          this.store.closeLiveSession?.(handle);
        });
    }
    this.emitWarningOnce(RECORDER_RUNTIME_ERROR_WARNING);
  }

  private ensureInitialized(): Promise<void> {
    if (this.initialized || this.disabled || this.stopped) {
      return Promise.resolve();
    }
    if (!this.initPromise) {
      this.initPromise = readAudioMetadataWithRetry(
        this.store,
        this.classroomId,
        {
          maxAttempts: MAX_INIT_READ_ATTEMPTS,
          retryDelayMs: this.retryDelayMs,
          shouldCancel: () => this.stopped || this.disabled,
          sleep: (ms) =>
            new Promise<void>((resolve) => {
              let settled = false;
              const done = () => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                if (this.cancelInitSleep === done) {
                  this.cancelInitSleep = null;
                }
                resolve();
              };
              const timer = setTimeout(done, ms);
              this.cancelInitSleep = done;
            }),
        },
      )
        .then((result) => {
          if (this.stopped || this.disabled) return;
          if (result.ok) {
            if (result.meta) {
              const maxSession = result.meta.timelineSegments.reduce(
                (max, s) => Math.max(max, s.sessionIndex),
                -1,
              );
              this.sessionIndex = maxSession + 1;
              this.audioBaseMs = Math.max(0, result.meta.durationMs);
            } else {
              this.sessionIndex = 0;
              this.audioBaseMs = 0;
            }
            this.initialized = true;
            return;
          }
          this.disableWithWarning(result.message);
        })
        .catch((err) => {
          if (this.stopped || this.disabled) return;
          const message =
            err instanceof Error && err.message
              ? err.message
              : "本地音频元数据读取失败，转写与笔记不受影响。";
          this.disableWithWarning(message);
        });
    }
    return this.initPromise;
  }

  private waitForInitialization(gen: number): Promise<boolean> {
    if (this.disabled || this.stopped || gen !== this.generation) {
      return Promise.resolve(false);
    }
    if (this.initialized) {
      return Promise.resolve(true);
    }
    const initPromise = this.ensureInitialized();
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (ready: boolean) => {
        if (settled) return;
        settled = true;
        if (this.cancelPendingInitWait === cancel) {
          this.cancelPendingInitWait = null;
        }
        resolve(ready);
      };
      const cancel = () => finish(false);
      this.cancelPendingInitWait = cancel;
      void initPromise.then(() => {
        finish(!this.disabled && !this.stopped && gen === this.generation);
      });
    });
  }

  private sessionDurationMs(session: ActiveRecorderSession): number {
    if (session.paused || !session.startedWallMs) {
      return session.activeDurationMs;
    }
    return (
      session.activeDurationMs +
      Math.max(0, this.now() - session.startedWallMs)
    );
  }

  attachStream(
    stream: MediaStream | null,
    timelineMs: number,
  ): Promise<void> {
    if (this.disabled || this.stopped) return Promise.resolve();
    const gen = ++this.generation;
    this.cancelPendingInitWait?.();
    const task = this.transitionChain
      .catch(() => undefined)
      .then(async () => {
        await this.applyAttachStream(stream, timelineMs, gen);
      });
    this.transitionChain = task;
    return task;
  }

  private async applyAttachStream(
    stream: MediaStream | null,
    timelineMs: number,
    gen: number,
  ): Promise<void> {
    if (this.disabled || this.stopped || gen !== this.generation) return;
    if (
      stream &&
      this.activeSession &&
      !this.activeSession.closed &&
      this.activeSession.stream === stream &&
      this.activeSession.recorder.state !== "inactive"
    ) {
      return;
    }

    await this.stopActiveRecorder();
    if (this.disabled || this.stopped || gen !== this.generation) {
      this.activeStream = null;
      return;
    }

    this.activeStream = stream;
    if (!stream) return;

    if (!this.recorderCtor) {
      this.disabled = true;
      return;
    }

    const ready = await this.waitForInitialization(gen);
    if (
      !ready ||
      this.disabled ||
      this.stopped ||
      gen !== this.generation ||
      this.activeStream !== stream
    ) {
      return;
    }

    const mimeType = selectSupportedAudioMimeType(this.recorderCtor);
    const opts: MediaRecorderOptions = {
      audioBitsPerSecond: this.audioBitsPerSecond,
      ...(mimeType ? { mimeType } : {}),
    };

    let recorder: MediaRecorderLike;
    try {
      recorder = new this.recorderCtor(stream, opts);
    } catch {
      try {
        recorder = new this.recorderCtor(stream);
      } catch {
        if (this.activeStream === stream) {
          this.activeStream = null;
        }
        this.emitWarningOnce(RECORDER_START_ERROR_WARNING);
        return;
      }
    }

    const handle = this.store.openLiveSession?.(this.classroomId) ?? null;
    const session: ActiveRecorderSession = {
      recorder,
      stream,
      handle,
      sessionIndex: this.sessionIndex++,
      allocatedSessionIndex: null,
      mimeType: recorder.mimeType || mimeType || "audio/webm",
      timelineStartMs: Math.max(0, Math.round(timelineMs)),
      audioStartMs: Math.max(0, Math.round(this.audioBaseMs)),
      activeDurationMs: 0,
      startedWallMs: this.now(),
      paused: false,
      pausedTimelineMs: null,
      pendingPriorSegments: [],
      stopping: false,
      closed: false,
    };
    this.activeSession = session;

    recorder.ondataavailable = (event) => {
      const blob = event?.data;
      if (
        !blob ||
        blob.size === 0 ||
        this.disabled ||
        session.closed ||
        this.activeSession !== session
      ) {
        return;
      }
      const durationMs = Math.max(0, Math.round(this.sessionDurationMs(session)));
      const timelineStartMs = session.timelineStartMs;
      const timelineEndMs = timelineStartMs + durationMs;
      const audioStartMs = session.audioStartMs;
      const priorSegments =
        session.pendingPriorSegments.length > 0
          ? session.pendingPriorSegments.splice(0)
          : undefined;
      this.writeChain = this.writeChain
        .then(async () => {
          if (this.disabled) return;
          const payload: AppendLiveChunkInput = {
            classroomId: this.classroomId,
            ...(session.handle
              ? {
                  sessionToken: session.handle.sessionToken,
                  ...(session.allocatedSessionIndex !== null
                    ? { sessionIndex: session.allocatedSessionIndex }
                    : {}),
                }
              : { sessionIndex: session.sessionIndex }),
            blob,
            mimeType: session.mimeType,
            timelineStartMs,
            timelineEndMs,
            audioStartMs,
            durationMs,
            ...(priorSegments ? { priorSegments } : {}),
          };
          for (
            let attempt = 1;
            attempt <= MAX_CONSECUTIVE_WRITE_ERRORS;
            attempt += 1
          ) {
            if (this.disabled) return;
            let result: AudioWriteResult;
            try {
              result = await this.store.appendLiveChunk(payload);
            } catch (err) {
              result = {
                ok: false,
                reason: "error",
                message:
                  err instanceof Error && err.message
                    ? err.message
                    : "本地音频保存失败，转写与笔记不受影响。",
              };
            }
            if (result.ok) {
              if (result.sessionIndex !== undefined) {
                session.allocatedSessionIndex = result.sessionIndex;
                this.sessionIndex = Math.max(
                  this.sessionIndex,
                  result.sessionIndex + 1,
                );
              }
              return;
            }
            if (
              result.reason === "quota" ||
              result.reason === "limit" ||
              result.reason === "unsupported" ||
              result.reason === "conflict"
            ) {
              this.disableWithWarning(result.message);
              return;
            }
            if (attempt >= MAX_CONSECUTIVE_WRITE_ERRORS) {
              this.disableWithWarning(result.message);
              return;
            }
            const delayMs = this.retryDelayMs * attempt;
            if (delayMs > 0) {
              await new Promise<void>((resolve) =>
                setTimeout(resolve, delayMs),
              );
            }
          }
        })
        .catch(() => undefined);
    };

    recorder.onerror = () => {
      if (
        !session.stopping &&
        !session.closed &&
        !this.stopped &&
        !this.disabled
      ) {
        this.handleUnexpectedRecorderStop(session);
      }
    };

    recorder.onstop = () => {
      if (
        !session.stopping &&
        !session.closed &&
        !this.stopped &&
        !this.disabled
      ) {
        this.handleUnexpectedRecorderStop(session);
      }
    };

    try {
      recorder.start(this.timesliceMs);
    } catch {
      session.closed = true;
      if (session.handle) {
        const handle = session.handle;
        session.handle = null;
        this.store.closeLiveSession?.(handle);
      }
      if (this.activeSession === session) {
        this.activeSession = null;
      }
      if (this.activeStream === stream) {
        this.activeStream = null;
      }
      this.emitWarningOnce(RECORDER_START_ERROR_WARNING);
    }
  }

  /**
   * Called when mic capture pauses/stalls mid-session so pause duration does not
   * drift audio timeline alignment relative to transcript `offset_ms`.
   */
  pause(timelineMs?: number) {
    const session = this.activeSession;
    if (
      !session ||
      session.closed ||
      session.stopping ||
      session.paused ||
      this.stopped ||
      this.disabled
    ) {
      return;
    }
    const elapsed = this.sessionDurationMs(session);
    session.activeDurationMs = elapsed;
    session.startedWallMs = 0;
    session.paused = true;
    session.pausedTimelineMs =
      timelineMs !== undefined && Number.isFinite(timelineMs)
        ? Math.max(0, Math.round(timelineMs))
        : null;
    try {
      if (
        session.recorder.state === "recording" &&
        typeof session.recorder.pause === "function"
      ) {
        session.recorder.pause();
      }
    } catch {
      // Ignore pause errors on browsers without MediaRecorder.pause().
    }
  }

  /**
   * Called when mic capture recovers from a mid-session stall/pause.
   */
  resume(timelineMs: number) {
    const session = this.activeSession;
    if (
      !session ||
      session.closed ||
      session.stopping ||
      !session.paused ||
      this.stopped ||
      this.disabled
    ) {
      return;
    }
    const recordedSoFar = Math.max(0, Math.round(session.activeDurationMs));
    const resumedTimelineMs = Math.max(0, Math.round(timelineMs));
    const continuousBoundaryMs =
      session.pausedTimelineMs !== null
        ? session.pausedTimelineMs
        : session.timelineStartMs + recordedSoFar;

    if (resumedTimelineMs <= continuousBoundaryMs) {
      // Classroom timeline stayed continuous across the pause: keep the
      // session origin and accumulated pre-pause duration intact so samples
      // captured before the first timeslice remain accurately aligned.
      session.startedWallMs = this.now();
      session.paused = false;
      session.pausedTimelineMs = null;
    } else {
      // Classroom timeline jumped across the pause: preserve the unflushed
      // pre-pause interval before opening the resumed timeline segment.
      if (recordedSoFar > 0) {
        session.pendingPriorSegments.push({
          timelineStartMs: session.timelineStartMs,
          timelineEndMs: session.timelineStartMs + recordedSoFar,
          audioStartMs: session.audioStartMs,
          durationMs: recordedSoFar,
        });
      }
      this.audioBaseMs = session.audioStartMs + recordedSoFar;
      session.audioStartMs = Math.round(this.audioBaseMs);
      session.timelineStartMs = resumedTimelineMs;
      session.activeDurationMs = 0;
      session.startedWallMs = this.now();
      session.paused = false;
      session.pausedTimelineMs = null;
    }

    try {
      if (
        session.recorder.state === "paused" &&
        typeof session.recorder.resume === "function"
      ) {
        session.recorder.resume();
      }
    } catch {
      // Ignore resume errors.
    }
  }

  private async stopActiveRecorder(): Promise<void> {
    const session = this.activeSession;
    if (!session) {
      await this.writeChain;
      return;
    }

    const finalDuration = this.sessionDurationMs(session);
    this.audioBaseMs = session.audioStartMs + finalDuration;
    session.activeDurationMs = finalDuration;
    session.startedWallMs = 0;
    session.paused = false;
    session.stopping = true;

    const { recorder } = session;
    if (recorder.state !== "inactive") {
      await new Promise<void>((resolve) => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          session.closed = true;
          if (this.activeSession === session) {
            this.activeSession = null;
          }
          resolve();
        };
        const timer = setTimeout(done, 1500);
        const prevOnStop = recorder.onstop;
        recorder.onstop = () => {
          prevOnStop?.();
          done();
        };
        try {
          recorder.stop();
        } catch {
          done();
        }
      });
    } else {
      session.closed = true;
      if (this.activeSession === session) {
        this.activeSession = null;
      }
    }
    await this.writeChain;
    if (session.handle) {
      const handle = session.handle;
      session.handle = null;
      this.store.closeLiveSession?.(handle);
    }
  }

  stop(): Promise<void> {
    this.stopped = true;
    this.generation++;
    this.activeStream = null;
    this.cancelPendingInitWait?.();
    this.cancelInitSleep?.();
    const task = this.transitionChain
      .catch(() => undefined)
      .then(async () => {
        await this.stopActiveRecorder();
        await this.writeChain;
      });
    this.transitionChain = task;
    return task;
  }
}
