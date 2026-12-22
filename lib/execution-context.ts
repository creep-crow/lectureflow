import { AsyncLocalStorage } from "node:async_hooks";

export interface BackgroundExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
}

// Capture the Cloudflare Worker ExecutionContext per request so route handlers
// and streaming responses can schedule background work via waitUntil without
// sharing contexts across concurrent requests.
const executionContexts = new AsyncLocalStorage<
  BackgroundExecutionContext | undefined
>();

export function runWithExecutionContext<T>(
  ctx: BackgroundExecutionContext | undefined,
  run: () => T,
): T {
  return executionContexts.run(ctx, run);
}

export function getExecutionContext(): BackgroundExecutionContext | undefined {
  return executionContexts.getStore();
}
