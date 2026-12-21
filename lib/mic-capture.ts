export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++)
    binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

export function mapMicError(error: unknown): Error {
  const err = error as { name?: string; message?: string } | null | undefined;
  return new Error(
    err?.name === "NotAllowedError"
      ? "麦克风权限被拒绝，请在浏览器地址栏允许访问麦克风。"
      : err?.name === "NotFoundError"
        ? "未找到麦克风，请连接设备后重试。"
        : err?.name === "NotReadableError"
          ? "麦克风被其他应用占用或系统禁止访问。"
          : err?.name === "OverconstrainedError"
            ? "所选麦克风不可用或已断开，请重新选择麦克风或使用系统默认设备。"
            : (err?.message ?? String(error ?? "")),
  );
}

export type CaptureHealthEvent =
  | {
      state: "stalled";
      reason:
        | "context-suspended"
        | "track-muted"
        | "frame-stall"
        | "resume-blocked";
      message: string;
      needsUserGesture?: boolean;
    }
  | {
      state: "recovered";
      reason?:
        | "context-resumed"
        | "track-unmuted"
        | "frames-resumed"
        | "rebound";
      message?: string;
    }
  | {
      state: "fallback";
      reason: "device-unavailable";
      message: string;
    };

export type MicCaptureCallbacks = {
  onFrame: (frame: Uint8Array, level: number, rawLevel: number) => void;
  onEnded: () => void;
  onHealth?: (event: CaptureHealthEvent) => void;
};

export type MicCaptureOptions = {
  stallThresholdMs?: number;
  stallCheckIntervalMs?: number;
  maxAutoRetries?: number;
};

type SessionResources = {
  stream?: MediaStream;
  node?: AudioWorkletNode;
  context?: AudioContext;
  watchdog?: ReturnType<typeof setInterval>;
  detachListeners?: () => void;
};

function isSuspendedState(state: string): boolean {
  return state === "suspended" || state === "interrupted";
}

export function subscribeAudioDeviceChanges(
  onDevices: (devices: MediaDeviceInfo[]) => void,
  onError?: (error: unknown) => void,
): () => void {
  if (
    typeof navigator === "undefined" ||
    !navigator.mediaDevices ||
    typeof navigator.mediaDevices.addEventListener !== "function"
  ) {
    return () => {};
  }
  const mediaDevices = navigator.mediaDevices;
  let disposed = false;
  const handleDeviceChange = () => {
    if (disposed || typeof mediaDevices.enumerateDevices !== "function") return;
    void mediaDevices
      .enumerateDevices()
      .then((list) => {
        if (disposed) return;
        onDevices(list.filter((d) => d.kind === "audioinput"));
      })
      .catch((error) => {
        if (!disposed) onError?.(error);
      });
  };
  mediaDevices.addEventListener("devicechange", handleDeviceChange);
  return () => {
    disposed = true;
    mediaDevices.removeEventListener("devicechange", handleDeviceChange);
  };
}

export class MicCapture {
  private stream?: MediaStream;
  private context?: AudioContext;
  private node?: AudioWorkletNode;
  private watchdog?: ReturnType<typeof setInterval>;
  private detachListeners?: () => void;
  private active = false;
  private rebindFailed = false;
  private session = 0;
  private callbacks?: MicCaptureCallbacks;
  private activeDeviceId = "";
  private lastFrameAt = 0;
  private stalled = false;
  private stallReason:
    | "context-suspended"
    | "track-muted"
    | "frame-stall"
    | "resume-blocked"
    | null = null;
  private trackMuted = false;
  private autoResumeAttempts = 0;
  private needsGestureNotified = false;
  private resumingPromise?: Promise<boolean>;
  private readonly stallThresholdMs: number;
  private readonly stallCheckIntervalMs: number;
  private readonly maxAutoRetries: number;

  constructor(
    private onLevel: (level: number) => void,
    options?: MicCaptureOptions,
  ) {
    this.stallThresholdMs = options?.stallThresholdMs ?? 3000;
    this.stallCheckIntervalMs = options?.stallCheckIntervalMs ?? 1000;
    this.maxAutoRetries = options?.maxAutoRetries ?? 3;
  }

  private isCurrent(session: number): boolean {
    return this.active && this.session === session;
  }

  private stopStreamTracks(stream?: MediaStream) {
    stream?.getTracks().forEach((t) => {
      t.onended = null;
      t.onmute = null;
      t.onunmute = null;
      t.stop();
    });
  }

  private async releaseResources(resources: SessionResources) {
    if (resources.watchdog !== undefined) {
      clearInterval(resources.watchdog);
    }
    resources.detachListeners?.();
    if (resources.context) {
      resources.context.onstatechange = null;
    }
    if (resources.node?.port) {
      resources.node.port.onmessage = null;
    }
    this.stopStreamTracks(resources.stream);
    resources.node?.disconnect();
    if (resources.context && resources.context.state !== "closed")
      await resources.context.close().catch(() => {});
  }

  private emitStalled(
    session: number,
    callbacks: MicCaptureCallbacks,
    reason:
      | "context-suspended"
      | "track-muted"
      | "frame-stall"
      | "resume-blocked",
    message: string,
    needsUserGesture = false,
  ) {
    if (!this.isCurrent(session)) return;
    this.stalled = true;
    this.stallReason = reason;
    this.onLevel(0);
    if (needsUserGesture) {
      this.needsGestureNotified = true;
    }
    callbacks.onHealth?.({
      state: "stalled",
      reason,
      message,
      needsUserGesture,
    });
  }

  private emitRecovered(
    session: number,
    callbacks: MicCaptureCallbacks,
    reason: "context-resumed" | "track-unmuted" | "frames-resumed" | "rebound",
    message?: string,
  ) {
    if (!this.isCurrent(session)) return;
    this.stalled = false;
    this.stallReason = null;
    this.autoResumeAttempts = 0;
    this.needsGestureNotified = false;
    this.lastFrameAt = Date.now();
    callbacks.onHealth?.({
      state: "recovered",
      reason,
      message,
    });
  }

  private attemptResume(
    session: number,
    context: AudioContext,
    callbacks: MicCaptureCallbacks,
    manual = false,
  ): Promise<boolean> {
    if (!this.isCurrent(session)) return Promise.resolve(false);
    if (this.resumingPromise) return this.resumingPromise;
    if (!manual && this.autoResumeAttempts >= this.maxAutoRetries) {
      if (!this.needsGestureNotified) {
        this.emitStalled(
          session,
          callbacks,
          "resume-blocked",
          "浏览器阻止了自动恢复录音，请点击“恢复采集”继续。",
          true,
        );
      }
      return Promise.resolve(false);
    }
    if (manual) {
      this.autoResumeAttempts = 0;
      this.needsGestureNotified = false;
    } else {
      this.autoResumeAttempts++;
    }
    const task = (async () => {
      try {
        await context.resume();
        if (!this.isCurrent(session)) return false;
        if (context.state === "running") {
          if (this.stallReason === "frame-stall") {
            return false;
          }
          this.lastFrameAt = Date.now();
          this.autoResumeAttempts = 0;
          this.needsGestureNotified = false;
          if (this.stalled && !this.trackMuted) {
            this.emitRecovered(session, callbacks, "context-resumed");
          }
          return true;
        }
        if (manual || this.autoResumeAttempts >= this.maxAutoRetries) {
          this.emitStalled(
            session,
            callbacks,
            "resume-blocked",
            "浏览器需要你手动恢复音频采集，请点击“恢复采集”。",
            true,
          );
        }
        return false;
      } catch {
        if (!this.isCurrent(session)) return false;
        this.emitStalled(
          session,
          callbacks,
          "resume-blocked",
          "浏览器阻止了自动恢复录音，请点击“恢复采集”继续。",
          true,
        );
        return false;
      }
    })();
    this.resumingPromise = task;
    void task.finally(() => {
      if (this.resumingPromise === task) {
        this.resumingPromise = undefined;
      }
    });
    return task;
  }

  private async requestStream(
    deviceId: string,
  ): Promise<{ stream: MediaStream; fellBack: boolean }> {
    const baseAudio: MediaTrackConstraints = {
      channelCount: 1,
      echoCancellation: true,
      noiseSuppression: true,
    };
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: deviceId
          ? { ...baseAudio, deviceId: { exact: deviceId } }
          : baseAudio,
        video: false,
      });
      return { stream, fellBack: false };
    } catch (error) {
      const err = error as { name?: string } | null | undefined;
      if (deviceId && err?.name === "OverconstrainedError") {
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: baseAudio,
          video: false,
        });
        return { stream, fellBack: true };
      }
      throw error;
    }
  }

  getActiveDeviceId(): string {
    const track = this.stream?.getAudioTracks?.()[0];
    const fromTrack =
      typeof track?.getSettings === "function"
        ? track.getSettings().deviceId
        : undefined;
    return fromTrack || this.activeDeviceId || "";
  }

  async resume(): Promise<boolean> {
    if (!this.active || !this.context || !this.callbacks) return false;
    const tracks = this.stream?.getAudioTracks?.() ?? [];
    if (
      !tracks.length ||
      tracks.every((t) => (t as { readyState?: string }).readyState === "ended")
    ) {
      return false;
    }
    return this.attemptResume(this.session, this.context, this.callbacks, true);
  }

  async rebind(deviceId = ""): Promise<boolean> {
    if ((!this.active && !this.rebindFailed) || !this.callbacks) return false;
    const callbacks = this.callbacks;
    const started = await this.startSession(deviceId, callbacks, true);
    if (started && this.active) {
      callbacks.onHealth?.({
        state: "recovered",
        reason: "rebound",
        message: "已切换至可用麦克风并恢复采集。",
      });
    }
    return started;
  }

  async start(
    deviceId: string,
    callbacks: MicCaptureCallbacks,
  ): Promise<boolean> {
    return this.startSession(deviceId, callbacks, false);
  }

  private async startSession(
    deviceId: string,
    callbacks: MicCaptureCallbacks,
    allowRetryOnFailure: boolean,
  ): Promise<boolean> {
    const previous: SessionResources = {
      stream: this.stream,
      node: this.node,
      context: this.context,
      watchdog: this.watchdog,
      detachListeners: this.detachListeners,
    };
    this.stream = undefined;
    this.node = undefined;
    this.context = undefined;
    this.watchdog = undefined;
    this.detachListeners = undefined;
    this.resumingPromise = undefined;
    this.stalled = false;
    this.stallReason = null;
    this.trackMuted = false;
    this.autoResumeAttempts = 0;
    this.needsGestureNotified = false;
    this.rebindFailed = false;
    this.callbacks = callbacks;
    this.active = true;
    const session = ++this.session;
    if (
      previous.stream ||
      previous.node ||
      previous.context ||
      previous.watchdog !== undefined ||
      previous.detachListeners
    ) {
      await this.releaseResources(previous);
      if (!this.isCurrent(session)) return false;
    }
    let stream: MediaStream | undefined;
    let context: AudioContext | undefined;
    let node: AudioWorkletNode | undefined;
    let watchdog: ReturnType<typeof setInterval> | undefined;
    let detachListeners: (() => void) | undefined;
    try {
      if (!navigator.mediaDevices?.getUserMedia)
        throw new Error(
          "浏览器无法使用麦克风，请使用 HTTPS 或 localhost 打开。",
        );
      const result = await this.requestStream(deviceId);
      stream = result.stream;
      if (!this.isCurrent(session)) {
        await this.releaseResources({ stream });
        return false;
      }
      this.stream = stream;
      this.activeDeviceId = result.fellBack ? "" : deviceId;
      const audioTracks = stream.getAudioTracks();
      this.trackMuted = audioTracks.some((t) =>
        Boolean((t as { muted?: boolean }).muted),
      );
      audioTracks.forEach((t) => {
        t.onended = () => {
          if (!this.isCurrent(session)) return;
          callbacks.onEnded();
        };
        t.onmute = () => {
          if (!this.isCurrent(session)) return;
          this.trackMuted = true;
          this.emitStalled(
            session,
            callbacks,
            "track-muted",
            "麦克风输入已静音或中断，正在等待音频恢复…",
          );
        };
        t.onunmute = () => {
          if (!this.isCurrent(session)) return;
          this.trackMuted = false;
          this.lastFrameAt = Date.now();
          if (this.stalled && context?.state === "running") {
            this.emitRecovered(session, callbacks, "track-unmuted");
          }
        };
      });
      context = new AudioContext();
      this.context = context;
      context.onstatechange = () => {
        if (!this.isCurrent(session) || !context) return;
        const state = context.state as string;
        if (isSuspendedState(state)) {
          this.emitStalled(
            session,
            callbacks,
            "context-suspended",
            "音频采集已暂停，正在尝试自动恢复…",
          );
          void this.attemptResume(session, context, callbacks);
        } else if (
          state === "running" &&
          this.stalled &&
          !this.trackMuted &&
          this.stallReason !== "frame-stall"
        ) {
          this.emitRecovered(session, callbacks, "context-resumed");
        }
      };

      const onVisibilityChange = () => {
        if (!this.isCurrent(session) || !context) return;
        if (
          typeof document !== "undefined" &&
          document.visibilityState === "visible" &&
          isSuspendedState(context.state as string)
        ) {
          void this.attemptResume(session, context, callbacks);
        }
      };
      const onWindowFocus = () => {
        if (!this.isCurrent(session) || !context) return;
        if (isSuspendedState(context.state as string)) {
          void this.attemptResume(session, context, callbacks);
        }
      };
      const cleanups: Array<() => void> = [];
      if (
        typeof document !== "undefined" &&
        typeof document.addEventListener === "function"
      ) {
        document.addEventListener("visibilitychange", onVisibilityChange);
        cleanups.push(() =>
          document.removeEventListener("visibilitychange", onVisibilityChange),
        );
      }
      if (
        typeof window !== "undefined" &&
        typeof window.addEventListener === "function"
      ) {
        window.addEventListener("focus", onWindowFocus);
        cleanups.push(() => window.removeEventListener("focus", onWindowFocus));
      }
      detachListeners = () => {
        for (const fn of cleanups) fn();
      };
      this.detachListeners = detachListeners;

      await context.audioWorklet.addModule("/pcm-capture.js");
      if (!this.isCurrent(session)) {
        await this.releaseResources({ stream, context, detachListeners });
        return false;
      }
      node = new AudioWorkletNode(context, "pcm-capture");
      this.node = node;
      const source = context.createMediaStreamSource(stream);
      const mute = context.createGain();
      mute.gain.value = 0;
      source.connect(node);
      node.connect(mute);
      mute.connect(context.destination);
      node.port.onmessage = (event) => {
        if (!this.isCurrent(session)) return;
        if (this.trackMuted) {
          this.onLevel(0);
          return;
        }
        this.lastFrameAt = Date.now();
        if (this.stalled) {
          this.emitRecovered(session, callbacks, "frames-resumed");
        }
        const bytes = new Uint8Array(event.data.buffer);
        const rawLevel = event.data.level;
        const level = Math.min(1, rawLevel * 5);
        callbacks.onFrame(bytes, level, rawLevel);
      };
      await context.resume();
      if (!this.isCurrent(session)) {
        await this.releaseResources({ stream, node, context, detachListeners });
        return false;
      }
      this.lastFrameAt = Date.now();
      const checkInterval = Math.min(
        this.stallCheckIntervalMs,
        Math.max(20, Math.floor(this.stallThresholdMs / 2)),
      );
      watchdog = setInterval(() => {
        if (!this.isCurrent(session) || !context) return;
        if (this.trackMuted) return;
        if (Date.now() - this.lastFrameAt < this.stallThresholdMs) return;
        if (!this.stalled) {
          this.emitStalled(
            session,
            callbacks,
            "frame-stall",
            "未检测到麦克风音频帧，正在尝试恢复采集…",
            this.autoResumeAttempts >= this.maxAutoRetries,
          );
        }
        if (isSuspendedState(context.state as string)) {
          void this.attemptResume(session, context, callbacks);
        } else if (this.autoResumeAttempts < this.maxAutoRetries) {
          void this.attemptResume(session, context, callbacks);
        } else if (!this.needsGestureNotified) {
          this.emitStalled(
            session,
            callbacks,
            "frame-stall",
            "未检测到麦克风音频帧，自动恢复未成功，请点击“恢复采集”。",
            true,
          );
        }
      }, checkInterval);
      this.watchdog = watchdog;
      if (result.fellBack) {
        callbacks.onHealth?.({
          state: "fallback",
          reason: "device-unavailable",
          message: "原选定的麦克风不可用，已自动切换为系统默认麦克风。",
        });
      }
      return true;
    } catch (error) {
      const current = this.isCurrent(session);
      if (current) {
        this.active = false;
        this.rebindFailed = allowRetryOnFailure;
        if (!allowRetryOnFailure) {
          this.callbacks = undefined;
        }
        if (this.stream === stream) this.stream = undefined;
        if (this.node === node) this.node = undefined;
        if (this.context === context) this.context = undefined;
        if (this.watchdog === watchdog) this.watchdog = undefined;
        if (this.detachListeners === detachListeners)
          this.detachListeners = undefined;
      }
      await this.releaseResources({
        stream,
        node,
        context,
        watchdog,
        detachListeners,
      });
      if (!current) return false;
      throw error;
    }
  }

  async flush(waitMs = 80) {
    this.node?.port.postMessage("flush");
    await new Promise((r) => setTimeout(r, waitMs));
  }

  stopTracks() {
    this.stopStreamTracks(this.stream);
    this.stream = undefined;
  }

  async release() {
    this.active = false;
    this.rebindFailed = false;
    this.callbacks = undefined;
    this.session++;
    const resources: SessionResources = {
      stream: this.stream,
      node: this.node,
      context: this.context,
      watchdog: this.watchdog,
      detachListeners: this.detachListeners,
    };
    this.stream = undefined;
    this.node = undefined;
    this.context = undefined;
    this.watchdog = undefined;
    this.detachListeners = undefined;
    this.resumingPromise = undefined;
    this.stalled = false;
    this.stallReason = null;
    this.trackMuted = false;
    this.autoResumeAttempts = 0;
    this.needsGestureNotified = false;
    this.activeDeviceId = "";
    await this.releaseResources(resources);
    if (!this.active) this.onLevel(0);
  }
}
