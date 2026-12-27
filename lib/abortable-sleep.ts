export function createAbortError(message = "请求已取消。"): Error {
  const err = new Error(message);
  err.name = "AbortError";
  return err;
}

export function isAbortError(error: unknown): boolean {
  if (error === null || typeof error !== "object") return false;
  const name = (error as { name?: unknown }).name;
  return name === "AbortError" || name === "CanceledError";
}

export function throwIfAborted(
  signal: AbortSignal | null | undefined,
  message?: string,
): void {
  if (signal?.aborted) {
    throw createAbortError(message);
  }
}

export function sleepWithAbort(
  ms: number,
  signal?: AbortSignal,
): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(!signal?.aborted);
    }, Math.max(0, ms));
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function sleepUntilAbort(
  ms: number,
  signal: AbortSignal,
): Promise<void> {
  await sleepWithAbort(ms, signal);
}

export async function sleepOrThrowAbort(
  ms: number,
  signal: AbortSignal | undefined,
  makeAbortError: () => Error = createAbortError,
): Promise<void> {
  if (signal?.aborted) throw makeAbortError();
  if (ms <= 0) return;
  const completed = await sleepWithAbort(ms, signal);
  if (!completed) throw makeAbortError();
}
