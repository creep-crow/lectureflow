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
  createAbortError: () => Error,
): Promise<void> {
  if (signal?.aborted) throw createAbortError();
  if (ms <= 0) return;
  const completed = await sleepWithAbort(ms, signal);
  if (!completed) throw createAbortError();
}
