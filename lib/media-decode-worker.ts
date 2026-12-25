import {
  WebCodecsUnsupportedError,
  runStreamingDecode,
} from "./media-decode-engine";
import type { StreamMediaPcmChunk } from "./media-stream-processor";

type WorkerStartMessage = {
  type: "start";
  file: File;
  targetSampleRate: number;
  chunkSeconds: number;
  overlapSeconds: number;
  maxChunkBytes?: number;
  estimatedTotalChunks: number;
  maxDurationSeconds: number;
};

type WorkerInMessage =
  | WorkerStartMessage
  | { type: "next" }
  | { type: "cancel" };

type WorkerOutMessage =
  | { type: "chunk"; chunk: StreamMediaPcmChunk }
  | { type: "done" }
  | { type: "fallback"; reason: string }
  | { type: "error"; name: string; message: string };

type WorkerScopeLike = {
  onmessage: ((event: MessageEvent<WorkerInMessage>) => void) | null;
  postMessage: (message: WorkerOutMessage, transfer?: Transferable[]) => void;
};

const workerScope = globalThis as unknown as WorkerScopeLike;

let activeController: AbortController | null = null;
let waitingForNext: (() => void) | null = null;
let pendingCredits = 0;

function waitForPullCredit(signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    const err = new Error("已取消导入。");
    err.name = "AbortError";
    return Promise.reject(err);
  }
  if (pendingCredits > 0) {
    pendingCredits--;
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      waitingForNext = null;
      const err = new Error("已取消导入。");
      err.name = "AbortError";
      reject(err);
    };
    waitingForNext = () => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function formatDurationInWorker(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "00:00";
  const total = Math.round(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? `${pad(h)}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

async function handleStart(msg: WorkerStartMessage): Promise<void> {
  activeController?.abort();
  const controller = new AbortController();
  activeController = controller;
  pendingCredits = 0;
  waitingForNext = null;

  try {
    const stream = runStreamingDecode(msg.file, {
      signal: controller.signal,
      targetSampleRate: msg.targetSampleRate,
      chunkSeconds: msg.chunkSeconds,
      overlapSeconds: msg.overlapSeconds,
      maxChunkBytes: msg.maxChunkBytes,
      estimatedTotalChunks: msg.estimatedTotalChunks,
      maxDurationSeconds: msg.maxDurationSeconds,
      formatDuration: formatDurationInWorker,
    });

    for await (const chunk of stream) {
      await waitForPullCredit(controller.signal);
      if (controller.signal.aborted) break;
      workerScope.postMessage(
        { type: "chunk", chunk },
        [chunk.pcm.buffer],
      );
    }

    if (!controller.signal.aborted) {
      workerScope.postMessage({ type: "done" });
    }
  } catch (err) {
    if (controller.signal.aborted) return;
    if (err instanceof WebCodecsUnsupportedError) {
      workerScope.postMessage({
        type: "fallback",
        reason: err.message,
      });
      return;
    }
    const name =
      typeof err === "object" && err !== null && "name" in err
        ? String((err as { name?: unknown }).name || "Error")
        : "Error";
    const message =
      err instanceof Error ? err.message : "流式解码音频文件时失败。";
    workerScope.postMessage({ type: "error", name, message });
  } finally {
    if (activeController === controller) {
      activeController = null;
    }
    waitingForNext = null;
  }
}

workerScope.onmessage = (event: MessageEvent<WorkerInMessage>) => {
  const msg = event.data;
  if (!msg) return;
  if (msg.type === "start") {
    void handleStart(msg);
  } else if (msg.type === "next") {
    if (waitingForNext) {
      const resume = waitingForNext;
      waitingForNext = null;
      resume();
    } else {
      pendingCredits++;
    }
  } else if (msg.type === "cancel") {
    activeController?.abort();
    activeController = null;
    waitingForNext = null;
  }
};
