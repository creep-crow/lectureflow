import {
  getClassroomAudioStore,
  type AppendLiveChunkInput,
  type AppendLiveChunkSegmentRange,
  type AudioWriteResult,
  type ClassroomAudioStore,
} from "./audio-store";

/**
 * 32 kbps Opus fits ~2 hours of lecture speech in ~28.8 MB (< 30 MB budget).
 */
export const DEFAULT_AUDIO_BITS_PER_SECOND = 32000;
export const DEFAULT_TIMESLICE_MS = 5000;
export const MAX_CONSECUTIVE_WRITE_ERRORS = 3;
export const DEFAULT_WRITE_RETRY_DELAY_MS = 50;

const PREFERRED_MIME_TYPES = [
  "audio/webm;codecs=opus",
  "audio/webm",
  "audio/mp4;codecs=mp4a.40.2",
  "audio/mp4",
] as const;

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

  private activeRecorder: MediaRecorderLike | null = null;
  private activeStream: MediaStream | null = null;
  private initialized = false;
  private disabled = false;
  private warningEmitted = false;
  private sessionIndex = 0;
  private audioBaseMs = 0;
  private segmentTimelineStartMs = 0;
  private segmentAudioStartMs = 0;
  private segmentStartedWallMs = 0;
  private segmentPaused = false;
  private segmentActiveDurationMs = 0;
  private pausedTimelineMs: number | null = null;
  private pendingPriorSegments: AppendLiveChunkSegmentRange[] = [];
  private writeChain: Promise<void> = Promise.resolve();
  private initPromise: Promise<void> | null = null;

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
    this.emitWarningOnce(message);
    try {
      if (this.activeRecorder && this.activeRecorder.state !== "inactive") {
        this.activeRecorder.stop();
      }
    } catch {
      // Ignore stop failures after disabling.
    }
  }

  private ensureInitialized(): Promise<void> {
    if (this.initialized) return Promise.resolve();
    if (!this.initPromise) {
      this.initPromise = this.store
        .getAudioMetadata(this.classroomId)
        .then((meta) => {
          if (meta) {
            const maxSession = meta.timelineSegments.reduce(
              (max, s) => Math.max(max, s.sessionIndex),
              -1,
            );
            this.sessionIndex = maxSession + 1;
            this.audioBaseMs = Math.max(0, meta.durationMs);
          } else {
            this.sessionIndex = 0;
            this.audioBaseMs = 0;
          }
          this.initialized = true;
        })
        .catch(() => {
          this.initialized = true;
        });
    }
    return this.initPromise;
  }

  private currentSegmentDurationMs(): number {
    if (this.segmentPaused || !this.segmentStartedWallMs) {
      return this.segmentActiveDurationMs;
    }
    return (
      this.segmentActiveDurationMs +
      Math.max(0, this.now() - this.segmentStartedWallMs)
    );
  }

  async attachStream(
    stream: MediaStream | null,
    timelineMs: number,
  ): Promise<void> {
    if (this.disabled) return;
    if (stream === this.activeStream && this.activeRecorder) return;

    await this.stopActiveRecorder();
    this.activeStream = stream;
    if (!stream || this.disabled) return;

    if (!this.recorderCtor) {
      this.disabled = true;
      return;
    }

    await this.ensureInitialized();
    if (this.disabled || this.activeStream !== stream) return;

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
        this.disabled = true;
        return;
      }
    }

    const sessionIdx = this.sessionIndex++;
    const resolvedMime = recorder.mimeType || mimeType || "audio/webm";
    this.segmentTimelineStartMs = Math.max(0, Math.round(timelineMs));
    this.segmentAudioStartMs = Math.max(0, Math.round(this.audioBaseMs));
    this.segmentActiveDurationMs = 0;
    this.segmentStartedWallMs = this.now();
    this.segmentPaused = false;
    this.pausedTimelineMs = null;
    this.pendingPriorSegments = [];
    this.activeRecorder = recorder;

    recorder.ondataavailable = (event) => {
      const blob = event?.data;
      if (!blob || blob.size === 0 || this.disabled) return;
      const durationMs = Math.max(0, Math.round(this.currentSegmentDurationMs()));
      const timelineStartMs = this.segmentTimelineStartMs;
      const timelineEndMs = timelineStartMs + durationMs;
      const audioStartMs = this.segmentAudioStartMs;
      const priorSegments =
        this.pendingPriorSegments.length > 0
          ? this.pendingPriorSegments.splice(0)
          : undefined;
      const payload: AppendLiveChunkInput = {
        classroomId: this.classroomId,
        sessionIndex: sessionIdx,
        blob,
        mimeType: resolvedMime,
        timelineStartMs,
        timelineEndMs,
        audioStartMs,
        durationMs,
        ...(priorSegments ? { priorSegments } : {}),
      };
      this.writeChain = this.writeChain
        .then(async () => {
          if (this.disabled) return;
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
              return;
            }
            if (
              result.reason === "quota" ||
              result.reason === "limit" ||
              result.reason === "unsupported"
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
      // Never propagate MediaRecorder errors to live transcription.
    };

    try {
      recorder.start(this.timesliceMs);
    } catch {
      this.activeRecorder = null;
      this.disabled = true;
    }
  }

  /**
   * Called when mic capture pauses/stalls mid-session so pause duration does not
   * drift audio timeline alignment relative to transcript `offset_ms`.
   */
  pause(timelineMs?: number) {
    if (!this.activeRecorder || this.segmentPaused) return;
    const elapsed = this.currentSegmentDurationMs();
    this.segmentActiveDurationMs = elapsed;
    this.segmentStartedWallMs = 0;
    this.segmentPaused = true;
    this.pausedTimelineMs =
      timelineMs !== undefined && Number.isFinite(timelineMs)
        ? Math.max(0, Math.round(timelineMs))
        : null;
    try {
      if (
        this.activeRecorder.state === "recording" &&
        typeof this.activeRecorder.pause === "function"
      ) {
        this.activeRecorder.pause();
      }
    } catch {
      // Ignore pause errors on browsers without MediaRecorder.pause().
    }
  }

  /**
   * Called when mic capture recovers from a mid-session stall/pause.
   */
  resume(timelineMs: number) {
    if (!this.activeRecorder || !this.segmentPaused) return;
    const recordedSoFar = Math.max(0, Math.round(this.segmentActiveDurationMs));
    const resumedTimelineMs = Math.max(0, Math.round(timelineMs));
    const continuousBoundaryMs =
      this.pausedTimelineMs !== null
        ? this.pausedTimelineMs
        : this.segmentTimelineStartMs + recordedSoFar;

    if (resumedTimelineMs <= continuousBoundaryMs) {
      // Classroom timeline stayed continuous across the pause: keep the
      // session origin and accumulated pre-pause duration intact so samples
      // captured before the first timeslice remain accurately aligned.
      this.segmentStartedWallMs = this.now();
      this.segmentPaused = false;
      this.pausedTimelineMs = null;
    } else {
      // Classroom timeline jumped across the pause: preserve the unflushed
      // pre-pause interval before opening the resumed timeline segment.
      if (recordedSoFar > 0) {
        this.pendingPriorSegments.push({
          timelineStartMs: this.segmentTimelineStartMs,
          timelineEndMs: this.segmentTimelineStartMs + recordedSoFar,
          audioStartMs: this.segmentAudioStartMs,
          durationMs: recordedSoFar,
        });
      }
      this.audioBaseMs = this.segmentAudioStartMs + recordedSoFar;
      this.segmentAudioStartMs = Math.round(this.audioBaseMs);
      this.segmentTimelineStartMs = resumedTimelineMs;
      this.segmentActiveDurationMs = 0;
      this.segmentStartedWallMs = this.now();
      this.segmentPaused = false;
      this.pausedTimelineMs = null;
    }

    try {
      if (
        this.activeRecorder.state === "paused" &&
        typeof this.activeRecorder.resume === "function"
      ) {
        this.activeRecorder.resume();
      }
    } catch {
      // Ignore resume errors.
    }
  }

  private async stopActiveRecorder(): Promise<void> {
    const recorder = this.activeRecorder;
    this.activeRecorder = null;
    if (!recorder) return;

    const finalDuration = this.currentSegmentDurationMs();
    this.audioBaseMs = this.segmentAudioStartMs + finalDuration;
    this.segmentActiveDurationMs = finalDuration;
    this.segmentStartedWallMs = 0;
    this.segmentPaused = false;

    if (recorder.state !== "inactive") {
      await new Promise<void>((resolve) => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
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
    }
    await this.writeChain;
  }

  async stop(): Promise<void> {
    this.activeStream = null;
    await this.stopActiveRecorder();
  }
}
