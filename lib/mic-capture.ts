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
          : (err?.message ?? String(error ?? "")),
  );
}

export type BufferedPcmFrame = {
  bytes: Uint8Array;
  rawLevel: number;
  at: number;
};

const AUTH_ERROR_PATTERN =
  /密钥无效|没有模型访问权限|填写.*API Key|密钥格式不正确|（401）|（403）|\b401\b|\b403\b|invalid api key|api_key_invalid|unauthorized|forbidden|permission_denied/i;

const MIC_ERROR_NAMES = new Set([
  "NotAllowedError",
  "NotFoundError",
  "NotReadableError",
]);

const MIC_ERROR_PATTERN =
  /麦克风权限被拒绝|未找到麦克风|麦克风被其他应用占用|浏览器无法使用麦克风|麦克风已断开/;

export function isAuthFailure(error: unknown): boolean {
  const err = error as { status?: unknown; message?: unknown } | null | undefined;
  const status = typeof err?.status === "number" ? err.status : undefined;
  const message =
    typeof err?.message === "string"
      ? err.message
      : typeof error === "string"
        ? error
        : "";
  if (status === 401 || status === 403) return true;
  if (status === 400 && /API Key|密钥|invalid api key|api_key_invalid/i.test(message)) {
    return true;
  }
  return AUTH_ERROR_PATTERN.test(message);
}

export function isMicHardwareError(error: unknown): boolean {
  const err = error as { name?: unknown; message?: unknown } | null | undefined;
  if (typeof err?.name === "string" && MIC_ERROR_NAMES.has(err.name)) {
    return true;
  }
  const message =
    typeof err?.message === "string"
      ? err.message
      : typeof error === "string"
        ? error
        : "";
  return MIC_ERROR_PATTERN.test(message);
}

export function isRetryableGeminiError(error: unknown): boolean {
  if (isAuthFailure(error) || isMicHardwareError(error)) return false;
  const err = error as { status?: unknown; name?: unknown } | null | undefined;
  if (err?.name === "AbortError") return false;
  const status = typeof err?.status === "number" ? err.status : undefined;
  if (status !== undefined) {
    return status === 0 || status === 408 || status === 429 || status >= 500;
  }
  return true;
}

export function computeBackoffDelay(
  attempt: number,
  options: {
    baseDelayMs?: number;
    maxDelayMs?: number;
    jitterRatio?: number;
    random?: () => number;
  } = {},
): number {
  const baseDelayMs = Math.max(1, options.baseDelayMs ?? 500);
  const maxDelayMs = Math.max(baseDelayMs, options.maxDelayMs ?? 8000);
  const jitterRatio = Math.max(0, Math.min(1, options.jitterRatio ?? 0.25));
  const random = options.random ?? Math.random;
  const exp = Math.min(maxDelayMs, baseDelayMs * 2 ** Math.max(0, attempt));
  const jitter = Math.round(exp * jitterRatio * Math.max(0, Math.min(1, random())));
  return Math.max(1, Math.min(maxDelayMs + Math.round(maxDelayMs * jitterRatio), exp + jitter));
}

function normalizeWord(word: string): string {
  return word.toLowerCase().replace(/^[^a-z0-9']+|[^a-z0-9']+$/gi, "");
}

export function dedupeOverlapTranscript(previous: string, next: string): string {
  const prevTrimmed = previous.trim();
  const nextTrimmed = next.trim();
  if (!prevTrimmed || !nextTrimmed) return nextTrimmed;

  const prevWords = prevTrimmed.split(/\s+/);
  const nextWords = nextTrimmed.split(/\s+/);
  const maxCheck = Math.min(prevWords.length, nextWords.length, 10);

  for (let len = maxCheck; len >= 1; len--) {
    let matched = true;
    for (let i = 0; i < len; i++) {
      const a = normalizeWord(prevWords[prevWords.length - len + i]);
      const b = normalizeWord(nextWords[i]);
      if (!a || a !== b) {
        matched = false;
        break;
      }
    }
    if (matched) {
      // Avoid stripping a single short stopword unless 2+ words overlap or the word is >= 3 chars.
      if (len === 1 && normalizeWord(nextWords[0]).length < 3) continue;
      return nextWords.slice(len).join(" ").trim();
    }
  }
  return nextTrimmed;
}

export type MicCaptureCallbacks = {
  onFrame: (frame: Uint8Array, level: number, rawLevel: number) => void;
  onEnded: () => void;
};

export class MicCapture {
  private stream?: MediaStream;
  private context?: AudioContext;
  private node?: AudioWorkletNode;
  private callbacks?: MicCaptureCallbacks;
  private active = false;
  private session = 0;

  constructor(private onLevel: (level: number) => void) {}

  isRunning(): boolean {
    return this.active && Boolean(this.stream && this.node && this.context);
  }

  setCallbacks(callbacks: MicCaptureCallbacks, onLevel?: (level: number) => void) {
    this.callbacks = callbacks;
    if (onLevel) this.onLevel = onLevel;
  }

  private isCurrent(session: number): boolean {
    return this.active && this.session === session;
  }

  private stopStreamTracks(stream?: MediaStream) {
    stream?.getTracks().forEach((t) => {
      t.onended = null;
      t.stop();
    });
  }

  private async releaseResources(resources: {
    stream?: MediaStream;
    node?: AudioWorkletNode;
    context?: AudioContext;
  }) {
    this.stopStreamTracks(resources.stream);
    resources.node?.disconnect();
    if (resources.context && resources.context.state !== "closed")
      await resources.context.close().catch(() => {});
  }

  async start(
    deviceId: string,
    callbacks: MicCaptureCallbacks,
  ): Promise<boolean> {
    const previous = {
      stream: this.stream,
      node: this.node,
      context: this.context,
    };
    this.stream = undefined;
    this.node = undefined;
    this.context = undefined;
    this.callbacks = callbacks;
    this.active = true;
    const session = ++this.session;
    if (previous.stream || previous.node || previous.context) {
      await this.releaseResources(previous);
      if (!this.isCurrent(session)) return false;
    }
    if (!navigator.mediaDevices?.getUserMedia)
      throw new Error("浏览器无法使用麦克风，请使用 HTTPS 或 localhost 打开。");
    let stream: MediaStream | undefined;
    let context: AudioContext | undefined;
    let node: AudioWorkletNode | undefined;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          deviceId: deviceId ? { exact: deviceId } : undefined,
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
        },
        video: false,
      });
      if (!this.isCurrent(session)) {
        await this.releaseResources({ stream });
        return false;
      }
      this.stream = stream;
      stream.getAudioTracks().forEach((t) => {
        t.onended = () => {
          if (!this.isCurrent(session)) return;
          this.callbacks?.onEnded();
        };
      });
      context = new AudioContext();
      this.context = context;
      await context.audioWorklet.addModule("/pcm-capture.js");
      if (!this.isCurrent(session)) {
        await this.releaseResources({ stream, context });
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
        const bytes = new Uint8Array(event.data.buffer);
        const rawLevel = event.data.level;
        const level = Math.min(1, rawLevel * 5);
        this.callbacks?.onFrame(bytes, level, rawLevel);
      };
      await context.resume();
      if (!this.isCurrent(session)) {
        await this.releaseResources({ stream, node, context });
        return false;
      }
      return true;
    } catch (error) {
      const current = this.isCurrent(session);
      if (current) {
        this.active = false;
        if (this.stream === stream) this.stream = undefined;
        if (this.node === node) this.node = undefined;
        if (this.context === context) this.context = undefined;
      }
      await this.releaseResources({ stream, node, context });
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
    this.session++;
    this.callbacks = undefined;
    const resources = {
      stream: this.stream,
      node: this.node,
      context: this.context,
    };
    this.stream = undefined;
    this.node = undefined;
    this.context = undefined;
    await this.releaseResources(resources);
    if (!this.active) this.onLevel(0);
  }
}
