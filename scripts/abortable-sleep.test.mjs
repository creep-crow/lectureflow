import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";

function asModule(code) {
  return (
    "data:text/javascript;base64," + Buffer.from(code).toString("base64")
  );
}

async function compileTs(relPath) {
  const source = await readFile(new URL(relPath, import.meta.url), "utf8");
  return ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ES2022,
    },
  }).outputText;
}

const {
  createAbortError,
  isAbortError,
  throwIfAborted,
  sleepWithAbort,
  sleepUntilAbort,
  sleepOrThrowAbort,
} = await import(asModule(await compileTs("../lib/abortable-sleep.ts")));

function createTrackedSignal() {
  const listeners = new Set();
  const events = [];
  let aborted = false;

  const signal = {
    get aborted() {
      return aborted;
    },
    addEventListener(type, listener, options) {
      events.push({ action: "add", type, listener, options });
      if (type === "abort") listeners.add(listener);
    },
    removeEventListener(type, listener) {
      events.push({ action: "remove", type, listener });
      if (type === "abort") listeners.delete(listener);
    },
  };

  return {
    signal,
    events,
    get listenerCount() {
      return listeners.size;
    },
    abort() {
      aborted = true;
      for (const listener of [...listeners]) {
        listeners.delete(listener);
        listener();
      }
    },
  };
}

function withMockTimers(t) {
  const originalSetTimeout = globalThis.setTimeout;
  const originalClearTimeout = globalThis.clearTimeout;
  const scheduled = [];
  const cleared = [];
  let nextId = 1;

  globalThis.setTimeout = (fn, delay) => {
    const id = nextId++;
    const entry = { id, fn, delay, cleared: false };
    scheduled.push(entry);
    return id;
  };
  globalThis.clearTimeout = (id) => {
    cleared.push(id);
    const entry = scheduled.find((item) => item.id === id);
    if (entry) entry.cleared = true;
  };

  t.after(() => {
    globalThis.setTimeout = originalSetTimeout;
    globalThis.clearTimeout = originalClearTimeout;
  });

  return {
    scheduled,
    cleared,
    fire(index = 0) {
      const entry = scheduled[index];
      assert.ok(entry, `expected scheduled timer at index ${index}`);
      assert.equal(entry.cleared, false, "expected timer not to be cleared");
      entry.fn();
    },
  };
}

test("sleepWithAbort returns false immediately on pre-aborted signal without scheduling a timer or listener", async (t) => {
  const timers = withMockTimers(t);
  const tracked = createTrackedSignal();
  tracked.abort();

  const result = await sleepWithAbort(500, tracked.signal);
  assert.equal(result, false);
  assert.equal(timers.scheduled.length, 0);
  assert.equal(tracked.events.length, 0);
});

test("sleepWithAbort resolves true on timeout, removes abort listener, and clamps negative delays to 0", async (t) => {
  const timers = withMockTimers(t);
  const tracked = createTrackedSignal();

  const pending = sleepWithAbort(-25, tracked.signal);
  assert.equal(timers.scheduled.length, 1);
  assert.equal(timers.scheduled[0].delay, 0);
  assert.equal(tracked.listenerCount, 1);
  assert.deepEqual(tracked.events[0].options, { once: true });

  timers.fire(0);
  const result = await pending;
  assert.equal(result, true);
  assert.equal(tracked.listenerCount, 0);
  assert.equal(
    tracked.events.some((event) => event.action === "remove"),
    true,
  );
});

test("sleepWithAbort resolves true on timeout when signal is omitted", async (t) => {
  const timers = withMockTimers(t);

  const pending = sleepWithAbort(40);
  assert.equal(timers.scheduled.length, 1);
  assert.equal(timers.scheduled[0].delay, 40);

  timers.fire(0);
  assert.equal(await pending, true);
});

test("sleepWithAbort clears timer and resolves false on mid-wait abort", async (t) => {
  const timers = withMockTimers(t);
  const tracked = createTrackedSignal();

  const pending = sleepWithAbort(1000, tracked.signal);
  assert.equal(timers.scheduled.length, 1);
  assert.equal(tracked.listenerCount, 1);

  tracked.abort();
  const result = await pending;
  assert.equal(result, false);
  assert.deepEqual(timers.cleared, [timers.scheduled[0].id]);
  assert.equal(tracked.listenerCount, 0);
});

test("sleepUntilAbort resolves void on pre-aborted signal, mid-wait abort, and timeout", async (t) => {
  const timers = withMockTimers(t);

  const preAborted = new AbortController();
  preAborted.abort();
  assert.equal(await sleepUntilAbort(500, preAborted.signal), undefined);
  assert.equal(timers.scheduled.length, 0);

  const midWait = createTrackedSignal();
  const abortPromise = sleepUntilAbort(250, midWait.signal);
  assert.equal(timers.scheduled.length, 1);
  assert.equal(timers.scheduled[0].delay, 250);
  midWait.abort();
  assert.equal(await abortPromise, undefined);
  assert.deepEqual(timers.cleared, [timers.scheduled[0].id]);

  const completing = createTrackedSignal();
  const timeoutPromise = sleepUntilAbort(-10, completing.signal);
  assert.equal(timers.scheduled.length, 2);
  assert.equal(timers.scheduled[1].delay, 0);
  timers.fire(1);
  assert.equal(await timeoutPromise, undefined);
  assert.equal(completing.listenerCount, 0);
});

test("sleepOrThrowAbort rejects with custom AbortError when pre-aborted even if ms <= 0", async (t) => {
  const timers = withMockTimers(t);
  const controller = new AbortController();
  controller.abort();

  let factoryCalls = 0;
  const createError = () => {
    factoryCalls++;
    const err = new Error("请求已取消。");
    err.name = "AbortError";
    return err;
  };

  await assert.rejects(
    () => sleepOrThrowAbort(0, controller.signal, createError),
    (err) => err instanceof Error && err.name === "AbortError" && err.message === "请求已取消。",
  );
  await assert.rejects(
    () => sleepOrThrowAbort(-5, controller.signal, createError),
    (err) => err instanceof Error && err.name === "AbortError" && err.message === "请求已取消。",
  );
  assert.equal(factoryCalls, 2);
  assert.equal(timers.scheduled.length, 0);
});

test("sleepOrThrowAbort resolves immediately without scheduling setTimeout when ms <= 0 and not aborted", async (t) => {
  const timers = withMockTimers(t);
  const tracked = createTrackedSignal();

  await sleepOrThrowAbort(0, tracked.signal, () => new Error("should not run"));
  await sleepOrThrowAbort(-100, undefined, () => new Error("should not run"));

  assert.equal(timers.scheduled.length, 0);
  assert.equal(tracked.events.length, 0);
});

test("sleepOrThrowAbort rejects with custom AbortError on mid-wait abort and resolves on timeout", async (t) => {
  const timers = withMockTimers(t);
  const aborting = createTrackedSignal();

  const createImportAbort = () => {
    const err = new Error("已取消导入。");
    err.name = "AbortError";
    return err;
  };

  const abortedSleep = sleepOrThrowAbort(300, aborting.signal, createImportAbort);
  assert.equal(timers.scheduled.length, 1);
  assert.equal(timers.scheduled[0].delay, 300);

  aborting.abort();
  await assert.rejects(
    () => abortedSleep,
    (err) => err instanceof Error && err.name === "AbortError" && err.message === "已取消导入。",
  );
  assert.deepEqual(timers.cleared, [timers.scheduled[0].id]);
  assert.equal(aborting.listenerCount, 0);

  const completing = createTrackedSignal();
  const completedSleep = sleepOrThrowAbort(150, completing.signal, createImportAbort);
  assert.equal(timers.scheduled.length, 2);
  assert.equal(timers.scheduled[1].delay, 150);

  timers.fire(1);
  assert.equal(await completedSleep, undefined);
  assert.equal(completing.listenerCount, 0);
});

test("createAbortError creates standard AbortError with default and custom localized messages", () => {
  const defaultErr = createAbortError();
  assert.ok(defaultErr instanceof Error);
  assert.equal(defaultErr.name, "AbortError");
  assert.equal(defaultErr.message, "请求已取消。");

  const importErr = createAbortError("已取消导入。");
  assert.ok(importErr instanceof Error);
  assert.equal(importErr.name, "AbortError");
  assert.equal(importErr.message, "已取消导入。");

  const summaryErr = createAbortError("已取消生成课堂总结。");
  assert.ok(summaryErr instanceof Error);
  assert.equal(summaryErr.name, "AbortError");
  assert.equal(summaryErr.message, "已取消生成课堂总结。");
});

test("isAbortError matches AbortError and CanceledError across Errors, DOMExceptions, and plain objects", () => {
  assert.equal(isAbortError(createAbortError()), true);

  const canceled = new Error("canceled");
  canceled.name = "CanceledError";
  assert.equal(isAbortError(canceled), true);

  assert.equal(isAbortError({ name: "AbortError" }), true);
  assert.equal(isAbortError({ name: "CanceledError" }), true);
  assert.equal(
    isAbortError(new DOMException("The operation was aborted.", "AbortError")),
    true,
  );
  const nullProto = Object.create(null);
  nullProto.name = "AbortError";
  assert.equal(isAbortError(nullProto), true);

  const timeoutErr = new Error("timed out");
  timeoutErr.name = "TimeoutError";
  assert.equal(isAbortError(timeoutErr), false);
  assert.equal(isAbortError(new Error("boom")), false);
  assert.equal(isAbortError({ name: "OtherError" }), false);
  assert.equal(isAbortError({}), false);
  assert.equal(isAbortError(null), false);
  assert.equal(isAbortError(undefined), false);
  assert.equal(isAbortError("AbortError"), false);
  assert.equal(isAbortError(42), false);
});

test("throwIfAborted is a no-op when not aborted and throws AbortError when aborted", () => {
  assert.doesNotThrow(() => throwIfAborted(undefined));
  assert.doesNotThrow(() => throwIfAborted(null));

  const controller = new AbortController();
  assert.doesNotThrow(() => throwIfAborted(controller.signal));

  controller.abort();
  assert.throws(
    () => throwIfAborted(controller.signal),
    (err) =>
      err instanceof Error &&
      err.name === "AbortError" &&
      err.message === "请求已取消。",
  );
  assert.throws(
    () => throwIfAborted(controller.signal, "已取消生成课堂总结。"),
    (err) =>
      err instanceof Error &&
      err.name === "AbortError" &&
      err.message === "已取消生成课堂总结。",
  );
});

test("sleepOrThrowAbort defaults to createAbortError when factory callback is omitted", async (t) => {
  const timers = withMockTimers(t);

  const preAborted = new AbortController();
  preAborted.abort();
  await assert.rejects(
    () => sleepOrThrowAbort(100, preAborted.signal),
    (err) =>
      err instanceof Error &&
      err.name === "AbortError" &&
      err.message === "请求已取消。",
  );
  assert.equal(timers.scheduled.length, 0);

  const midWait = createTrackedSignal();
  const pending = sleepOrThrowAbort(200, midWait.signal);
  assert.equal(timers.scheduled.length, 1);
  midWait.abort();
  await assert.rejects(
    () => pending,
    (err) =>
      err instanceof Error &&
      err.name === "AbortError" &&
      err.message === "请求已取消。",
  );
  assert.deepEqual(timers.cleared, [timers.scheduled[0].id]);
  assert.equal(midWait.listenerCount, 0);
});
