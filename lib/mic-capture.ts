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

type MicCaptureCallbacks = {
  onFrame: (frame: Uint8Array, level: number, rawLevel: number) => void;
  onEnded: () => void;
};

export class MicCapture {
  private stream?: MediaStream;
  private context?: AudioContext;
  private node?: AudioWorkletNode;
  private active = false;
  private session = 0;

  constructor(private onLevel: (level: number) => void) {}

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
          callbacks.onEnded();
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
        callbacks.onFrame(bytes, level, rawLevel);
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
