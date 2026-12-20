import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import ts from "typescript";

const compiled = ts.transpileModule(
  await readFile(new URL("../lib/classroom-polling.ts", import.meta.url), "utf8"),
  {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ES2022,
    },
  },
).outputText;

const {
  analysesChanged,
  buildClassroomPollPath,
  hasNewerRevision,
  isClassroomPollUnchanged,
  startClassroomPolling,
} = await import(
  "data:text/javascript;base64," + Buffer.from(compiled).toString("base64")
);

function createMockDocument(initialState = "visible") {
  const listeners = new Set();
  return {
    visibilityState: initialState,
    listenerCount: () => listeners.size,
    addEventListener(type, fn) {
      if (type === "visibilitychange") listeners.add(fn);
    },
    removeEventListener(type, fn) {
      if (type === "visibilitychange") listeners.delete(fn);
    },
    setVisibility(state) {
      this.visibilityState = state;
      for (const fn of [...listeners]) fn();
    },
  };
}

function createFakeClock() {
  let nextId = 1;
  let now = 0;
  const timers = new Map();
  return {
    now: () => now,
    pendingCount: () => timers.size,
    setTimer(fn, ms) {
      const id = nextId++;
      timers.set(id, { fn, due: now + ms });
      return id;
    },
    clearTimer(id) {
      timers.delete(id);
    },
    async advance(ms) {
      const target = now + ms;
      while (true) {
        let earliest = null;
        for (const [id, entry] of timers.entries()) {
          if (entry.due <= target && (!earliest || entry.due < earliest.due)) {
            earliest = { id, ...entry };
          }
        }
        if (!earliest) break;
        timers.delete(earliest.id);
        now = earliest.due;
        earliest.fn();
        await flushMicrotasks();
      }
      now = target;
    },
  };
}

async function flushMicrotasks() {
  for (let i = 0; i < 6; i++) {
    await Promise.resolve();
  }
}

test("Enforces at most one in-flight request under slow responses and schedules next poll only in finally", async () => {
  const doc = createMockDocument("visible");
  const clock = createFakeClock();
  let inFlight = 0;
  let maxInFlight = 0;
  let started = 0;
  let releaseFirst;

  const stop = startClassroomPolling({
    intervalMs: 6000,
    document: doc,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    poll: async () => {
      started++;
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        if (started === 1) {
          await new Promise((resolve) => {
            releaseFirst = resolve;
          });
        }
      } finally {
        inFlight--;
      }
    },
  });

  // First timer fires at 6,000 ms.
  await clock.advance(6000);
  assert.equal(started, 1);
  assert.equal(inFlight, 1);
  assert.equal(clock.pendingCount(), 0);

  // Even after 60,000 ms of stall, no overlapping poll starts.
  await clock.advance(60000);
  assert.equal(started, 1);
  assert.equal(inFlight, 1);
  assert.equal(maxInFlight, 1);

  // Once the first request settles, the next 6,000 ms timer is scheduled.
  releaseFirst();
  await flushMicrotasks();
  assert.equal(inFlight, 0);
  assert.equal(clock.pendingCount(), 1);

  await clock.advance(5999);
  assert.equal(started, 1);
  await clock.advance(1);
  assert.equal(started, 2);
  assert.equal(maxInFlight, 1);

  stop();
  assert.equal(clock.pendingCount(), 0);
  assert.equal(doc.listenerCount(), 0);
});

test("Pauses polling in hidden tabs, aborts in-flight poll on hide, and polls immediately on visible", async () => {
  const doc = createMockDocument("hidden");
  const clock = createFakeClock();
  let calls = 0;
  let abortedSignals = 0;
  let inFlight = 0;
  let maxInFlight = 0;

  const stop = startClassroomPolling({
    intervalMs: 6000,
    document: doc,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    poll: (signal) =>
      new Promise((resolve, reject) => {
        calls++;
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        const onAbort = () => {
          abortedSignals++;
          inFlight--;
          reject(new DOMException("Aborted", "AbortError"));
        };
        signal.addEventListener("abort", onAbort, { once: true });
        if (calls >= 2) {
          signal.removeEventListener("abort", onAbort);
          inFlight--;
          resolve();
        }
      }),
  });

  // Hidden tab schedules zero timers and fires zero requests across 10 minutes.
  await clock.advance(600000);
  assert.equal(calls, 0);
  assert.equal(clock.pendingCount(), 0);

  // Becoming visible triggers one immediate poll.
  doc.setVisibility("visible");
  await flushMicrotasks();
  assert.equal(calls, 1);
  assert.equal(inFlight, 1);

  // Hiding while in-flight aborts the active poll and schedules no timer.
  doc.setVisibility("hidden");
  await flushMicrotasks();
  assert.equal(abortedSignals, 1);
  assert.equal(inFlight, 0);
  assert.equal(clock.pendingCount(), 0);

  await clock.advance(60000);
  assert.equal(calls, 1);

  // Becoming visible again triggers one immediate poll, then resumes 6,000 ms cadence.
  doc.setVisibility("visible");
  await flushMicrotasks();
  assert.equal(calls, 2);
  assert.equal(clock.pendingCount(), 1);

  await clock.advance(6000);
  assert.equal(calls, 3);
  assert.equal(maxInFlight, 1);

  stop();
  assert.equal(clock.pendingCount(), 0);
  assert.equal(doc.listenerCount(), 0);
});

test("Cleanup aborts in-flight poll and prevents further timers", async () => {
  const doc = createMockDocument("visible");
  const clock = createFakeClock();
  let aborted = false;

  const stop = startClassroomPolling({
    intervalMs: 6000,
    document: doc,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    poll: (signal) =>
      new Promise((_, reject) => {
        signal.addEventListener("abort", () => {
          aborted = true;
          reject(new DOMException("Aborted", "AbortError"));
        });
      }),
  });

  await clock.advance(6000);
  stop();
  await flushMicrotasks();

  assert.equal(aborted, true);
  assert.equal(clock.pendingCount(), 0);
  assert.equal(doc.listenerCount(), 0);
});

test("Revision check uses strict > comparison so equal revisions skip state updates", () => {
  assert.equal(hasNewerRevision(7, 7), false);
  assert.equal(hasNewerRevision(7, 6), false);
  assert.equal(hasNewerRevision(7, 8), true);
  assert.equal(hasNewerRevision(0, 0), false);
  assert.equal(hasNewerRevision(0, 1), true);
  assert.equal(hasNewerRevision(undefined, 0), false);
  assert.equal(hasNewerRevision(undefined, 1), true);
});

test("analysesChanged detects additions and field changes while skipping identical lists", () => {
  const base = [
    {
      id: "a1",
      classroom_id: "c1",
      title: "Summary",
      content: "Body 1",
      created_at: "2026-01-01T00:00:00.000Z",
    },
  ];
  assert.equal(
    analysesChanged(base, [
      {
        id: "a1",
        classroom_id: "c1",
        title: "Summary",
        content: "Body 1",
        created_at: "2026-01-01T00:00:00.000Z",
      },
    ]),
    false,
  );
  // Analysis-only addition (e.g. MCP saveAnalysis without revision bump)
  assert.equal(
    analysesChanged(base, [
      {
        id: "a2",
        classroom_id: "c1",
        title: "Key Terms",
        content: "Body 2",
        created_at: "2026-01-01T00:01:00.000Z",
      },
      ...base,
    ]),
    true,
  );
  // Field-level changes
  assert.equal(
    analysesChanged(base, [{ ...base[0], id: "a1-renamed" }]),
    true,
  );
  assert.equal(
    analysesChanged(base, [{ ...base[0], created_at: "2026-01-02T00:00:00.000Z" }]),
    true,
  );
  assert.equal(
    analysesChanged(base, [{ ...base[0], title: "Updated Summary" }]),
    true,
  );
  assert.equal(
    analysesChanged(base, [{ ...base[0], content: "Body 1 edited" }]),
    true,
  );
});

test("buildClassroomPollPath and isClassroomPollUnchanged handle lightweight poll parameters", () => {
  assert.equal(
    buildClassroomPollPath("room-1", {
      revision: 7,
      analysisCount: 2,
      latestAnalysisId: "req-2",
    }),
    "/api/classrooms/room-1?segments=0&knownRevision=7&knownAnalysisCount=2&knownLatestAnalysisId=req-2",
  );
  assert.equal(buildClassroomPollPath("room-1"), "/api/classrooms/room-1?segments=0");
  assert.equal(isClassroomPollUnchanged({ unchanged: true }), true);
  assert.equal(
    isClassroomPollUnchanged({
      classroom: { id: "room-1", title: "T", created_at: "", notes: "", revision: 7 },
      segments: [],
      analyses: [],
      nextCursor: null,
    }),
    false,
  );
});
