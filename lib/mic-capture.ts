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

  async start(
    deviceId: string,
    callbacks: MicCaptureCallbacks,
  ): Promise<boolean> {
    this.active = true;
    const session = ++this.session;
    if (!navigator.mediaDevices?.getUserMedia)
      throw new Error("浏览器无法使用麦克风，请使用 HTTPS 或 localhost 打开。");
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        deviceId: deviceId ? { exact: deviceId } : undefined,
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
      },
      video: false,
    });
    this.stream = stream;
    if (!this.active || this.session !== session) {
      await this.release();
      return false;
    }
    stream.getAudioTracks().forEach((t) => {
      t.onended = () => callbacks.onEnded();
    });
    const context = new AudioContext();
    this.context = context;
    await context.audioWorklet.addModule("/pcm-capture.js");
    if (!this.active || this.session !== session) {
      await this.release();
      return false;
    }
    const node = new AudioWorkletNode(context, "pcm-capture");
    this.node = node;
    const source = context.createMediaStreamSource(stream);
    const mute = context.createGain();
    mute.gain.value = 0;
    source.connect(node);
    node.connect(mute);
    mute.connect(context.destination);
    node.port.onmessage = (event) => {
      if (!this.active || this.session !== session) return;
      const bytes = new Uint8Array(event.data.buffer);
      const rawLevel = event.data.level;
      const level = Math.min(1, rawLevel * 5);
      callbacks.onFrame(bytes, level, rawLevel);
    };
    await context.resume();
    if (!this.active || this.session !== session) {
      await this.release();
      return false;
    }
    return true;
  }

  async flush(waitMs = 80) {
    this.node?.port.postMessage("flush");
    await new Promise((r) => setTimeout(r, waitMs));
  }

  stopTracks() {
    this.stream?.getTracks().forEach((t) => {
      t.onended = null;
      t.stop();
    });
    this.stream = undefined;
  }

  async release() {
    this.active = false;
    this.session++;
    this.stopTracks();
    this.node?.disconnect();
    this.node = undefined;
    const context = this.context;
    this.context = undefined;
    if (context && context.state !== "closed")
      await context.close().catch(() => {});
    this.onLevel(0);
  }
}
