import type { Analysis, ClassroomData } from "./classroom-types";

export type ClassroomPollResponse = ClassroomData | { unchanged: true };

export type ClassroomPollState = {
  revision: number;
  segmentsRevision?: number;
  speakerLabelsRevision?: number;
  analysisCount: number;
  latestAnalysisId: string;
};

export type VisibilityTarget = {
  readonly visibilityState: string;
  addEventListener: (type: "visibilitychange", listener: () => void) => void;
  removeEventListener: (type: "visibilitychange", listener: () => void) => void;
};

export type PollingSchedulerOptions = {
  intervalMs?: number;
  poll: (signal: AbortSignal) => Promise<void>;
  document?: VisibilityTarget;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
};

export function isClassroomPollUnchanged(
  response: ClassroomPollResponse,
): response is { unchanged: true } {
  return (
    typeof response === "object" &&
    response !== null &&
    "unchanged" in response &&
    response.unchanged === true
  );
}

export function hasNewerRevision(
  currentRevision: number | undefined,
  incomingRevision: number,
): boolean {
  return incomingRevision > (currentRevision ?? 0);
}

export function nextLocalSegmentsRevision(
  currentRevision: number | undefined,
  returnedRevision: number | undefined,
): number {
  const local = currentRevision ?? 0;
  if (
    typeof returnedRevision !== "number" ||
    !Number.isInteger(returnedRevision) ||
    returnedRevision < 0
  ) {
    return local;
  }
  if (returnedRevision === local || returnedRevision === local + 1) {
    return returnedRevision;
  }
  return local;
}

export function analysesChanged(
  prev: readonly Analysis[],
  next: readonly Analysis[],
): boolean {
  if (prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i++) {
    const a = prev[i];
    const b = next[i];
    if (
      a.id !== b.id ||
      a.created_at !== b.created_at ||
      a.title !== b.title ||
      a.content !== b.content
    ) {
      return true;
    }
  }
  return false;
}

export function buildClassroomPollPath(
  id: string,
  known?: ClassroomPollState,
): string {
  const params = new URLSearchParams({ segments: "0" });
  if (known) {
    params.set("knownRevision", String(known.revision));
    if (known.segmentsRevision !== undefined) {
      params.set("knownSegmentsRevision", String(known.segmentsRevision));
    }
    if (known.speakerLabelsRevision !== undefined) {
      params.set(
        "knownSpeakerLabelsRevision",
        String(known.speakerLabelsRevision),
      );
    }
    params.set("knownAnalysisCount", String(known.analysisCount));
    params.set("knownLatestAnalysisId", known.latestAnalysisId);
  }
  return `/api/classrooms/${encodeURIComponent(id)}?${params.toString()}`;
}

export function startClassroomPolling({
  intervalMs = 6000,
  poll,
  document: doc = typeof document !== "undefined" ? document : undefined,
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (id) => clearTimeout(id),
}: PollingSchedulerOptions): () => void {
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let activeController: AbortController | null = null;

  const isHidden = () => doc?.visibilityState === "hidden";

  const cancelTimer = () => {
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
  };

  const scheduleNext = () => {
    if (disposed || isHidden() || timer !== null || activeController !== null) {
      return;
    }
    timer = setTimer(() => {
      timer = null;
      void runOnce();
    }, intervalMs);
  };

  const runOnce = async () => {
    if (disposed || isHidden() || activeController !== null) return;
    cancelTimer();
    const controller = new AbortController();
    activeController = controller;
    try {
      await poll(controller.signal);
    } catch {
      // Polling errors (including aborts on visibilitychange or cleanup) are ignored silently.
    } finally {
      if (activeController === controller) {
        activeController = null;
        scheduleNext();
      }
    }
  };

  const onVisibilityChange = () => {
    if (disposed) return;
    if (isHidden()) {
      cancelTimer();
      const controller = activeController;
      activeController = null;
      controller?.abort();
    } else {
      cancelTimer();
      void runOnce();
    }
  };

  doc?.addEventListener("visibilitychange", onVisibilityChange);
  if (!isHidden()) {
    scheduleNext();
  }

  return () => {
    disposed = true;
    doc?.removeEventListener("visibilitychange", onVisibilityChange);
    cancelTimer();
    const controller = activeController;
    activeController = null;
    controller?.abort();
  };
}
