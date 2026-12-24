import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// ---------------------------------------------------------------------------
// Deterministic seeded PRNG (Mulberry32)
// ---------------------------------------------------------------------------
function createSeededRng(seed) {
  let state = seed >>> 0;
  return {
    next() {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    },
    int(min, max) {
      return min + Math.floor(this.next() * (max - min + 1));
    },
  };
}

// ---------------------------------------------------------------------------
// Accelerated virtual clock (Date.now + performance.now + setTimeout + clearTimeout)
// ---------------------------------------------------------------------------
function installVirtualClock(
  startMs = 1_760_000_000_000,
  startMonotonicMs = 1_000,
) {
  const realDateNow = Date.now;
  const realPerformanceNow = performance.now.bind(performance);
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;

  let now = startMs;
  let monotonicNow = startMonotonicMs;
  let nextId = 1;
  const timers = new Map();

  Date.now = () => now;
  performance.now = () => monotonicNow;
  globalThis.setTimeout = (fn, delay = 0, ...args) => {
    const id = nextId++;
    const ms = Math.max(0, Number(delay) || 0);
    timers.set(id, { id, at: now + ms, fn, args });
    return id;
  };
  globalThis.clearTimeout = (id) => {
    timers.delete(id);
  };

  async function flushMicrotasks(rounds = 8) {
    for (let i = 0; i < rounds; i++) {
      await Promise.resolve();
    }
  }

  async function advance(ms) {
    const target = now + Math.max(0, ms);
    while (true) {
      let earliest = null;
      for (const entry of timers.values()) {
        if (entry.at <= target && (!earliest || entry.at < earliest.at)) {
          earliest = entry;
        }
      }
      if (!earliest) break;
      timers.delete(earliest.id);
      const delta = Math.max(0, earliest.at - now);
      now += delta;
      monotonicNow += delta;
      if (typeof earliest.fn === "function") {
        earliest.fn(...earliest.args);
      }
      await flushMicrotasks();
    }
    const tail = Math.max(0, target - now);
    now += tail;
    monotonicNow += tail;
    await flushMicrotasks();
  }

  function jumpClock(ms) {
    now += ms;
  }

  function restore() {
    timers.clear();
    Date.now = realDateNow;
    performance.now = realPerformanceNow;
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
  }

  return {
    now: () => now,
    monotonicNow: () => monotonicNow,
    realNow: () => realDateNow(),
    pendingTimers: () => timers.size,
    advance,
    jumpClock,
    flushMicrotasks,
    restore,
  };
}

// ---------------------------------------------------------------------------
// TypeScript module compiler & loader (matches existing repo test pattern)
// ---------------------------------------------------------------------------
const asDataUrl = (code) =>
  "data:text/javascript;base64," + Buffer.from(code).toString("base64");

async function compileTs(relativePath) {
  const source = await readFile(path.join(root, relativePath), "utf8");
  return ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ES2022,
    },
  }).outputText;
}

let activeDb;

async function loadModules() {
  const micUrl = asDataUrl(await compileTs("lib/mic-capture.ts"));
  const retryAfterUrl = asDataUrl(await compileTs("lib/retry-after.ts"));
  const semanticUrl = asDataUrl(await compileTs("lib/semantic-translation.ts"));

  const geminiLiveUrl = asDataUrl(
    (await compileTs("lib/gemini-live.ts")).replaceAll(
      '"./mic-capture"',
      JSON.stringify(micUrl),
    ),
  );
  const geminiChunksUrl = asDataUrl(
    (await compileTs("lib/gemini-chunks.ts"))
      .replaceAll('"./mic-capture"', JSON.stringify(micUrl))
      .replaceAll('"./retry-after"', JSON.stringify(retryAfterUrl)),
  );
  const geminiFailoverCode = (await compileTs("lib/gemini-failover.ts"))
    .replaceAll('"./gemini-chunks"', JSON.stringify(geminiChunksUrl))
    .replaceAll('"./gemini-live"', JSON.stringify(geminiLiveUrl))
    .replaceAll('"./mic-capture"', JSON.stringify(micUrl));
  const fastTranslationCode = (await compileTs("lib/fast-translation.ts"))
    .replaceAll('"./semantic-translation"', JSON.stringify(semanticUrl))
    .replaceAll('"./retry-after"', JSON.stringify(retryAfterUrl));
  const saveQueueCode = await compileTs("lib/save-queue.ts");

  globalThis.__ENDURANCE_TEST_DB__ = () => activeDb;
  const serverStubUrl = asDataUrl(`
    export class HttpError extends Error {
      constructor(status, message) { super(message); this.status = status; }
    }
    export function db() { return globalThis.__ENDURANCE_TEST_DB__(); }
  `);
  const storeCode = (await compileTs("lib/classroom-store.ts"))
    .replaceAll('"./server"', JSON.stringify(serverStubUrl))
    .replaceAll("'./server'", JSON.stringify(serverStubUrl))
    .replaceAll('"./semantic-translation"', JSON.stringify(semanticUrl))
    .replaceAll("'./semantic-translation'", JSON.stringify(semanticUrl));

  const [
    { GeminiLive },
    { GeminiChunks },
    { GeminiFailoverController },
    { displaySegments, validateGroups },
    {
      FastTranslator,
      applyRefinement,
      hasCompleteSentenceEnding,
      isStandaloneSentence,
      snapshotMatches,
    },
    { clampSegmentOffset, drainSaves },
    store,
  ] = await Promise.all([
    import(geminiLiveUrl),
    import(geminiChunksUrl),
    import(asDataUrl(geminiFailoverCode)),
    import(semanticUrl),
    import(asDataUrl(fastTranslationCode)),
    import(asDataUrl(saveQueueCode)),
    import(asDataUrl(storeCode)),
  ]);

  return {
    GeminiLive,
    GeminiChunks,
    GeminiFailoverController,
    displaySegments,
    validateGroups,
    FastTranslator,
    applyRefinement,
    hasCompleteSentenceEnding,
    isStandaloneSentence,
    snapshotMatches,
    clampSegmentOffset,
    drainSaves,
    store,
  };
}

const modules = await loadModules();

// ---------------------------------------------------------------------------
// node:sqlite D1 adapter (reusing scripts/classroom-store.test.mjs pattern)
// ---------------------------------------------------------------------------
function createD1Adapter(sqlite) {
  function prepare(sql) {
    return {
      _sql: sql,
      _params: [],
      bind(...params) {
        this._params = params;
        return this;
      },
      async first() {
        const row = sqlite.prepare(this._sql).get(...this._params);
        return row ?? null;
      },
      async all() {
        const results = sqlite.prepare(this._sql).all(...this._params);
        return { results };
      },
      async run() {
        const info = sqlite.prepare(this._sql).run(...this._params);
        return { meta: { changes: Number(info.changes) } };
      },
    };
  }
  return {
    prepare,
    async batch(stmts) {
      const results = [];
      sqlite.exec("BEGIN");
      try {
        for (const s of stmts) {
          const isWrite =
            /\b(INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM)\b/i.test(
              s._sql,
            );
          if (!isWrite && /^\s*(SELECT|WITH)\b/i.test(s._sql)) {
            results.push(await s.all());
          } else {
            results.push(await s.run());
          }
        }
        sqlite.exec("COMMIT");
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
      return results;
    },
  };
}

async function openMigratedSqlite() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys = ON;");
  const dir = path.join(root, "drizzle");
  const files = (await readdir(dir))
    .filter((f) => f.endsWith(".sql"))
    .sort();
  for (const file of files) {
    const sql = await readFile(path.join(dir, file), "utf8");
    for (const stmt of sql.split("--> statement-breakpoint")) {
      const trimmed = stmt.trim();
      if (trimmed) sqlite.exec(trimmed);
    }
  }
  return sqlite;
}

// ---------------------------------------------------------------------------
// Fake browser audio + WebSocket harness for GeminiLive & GeminiChunks
// ---------------------------------------------------------------------------
function installFakeMediaAndWebSocket(options = {}) {
  const rate = options.rate ?? 16000;
  const sockets = [];
  let audioContextsCreated = 0;
  let audioContextsClosed = 0;
  let currentCapture = null;
  let currentTrack = null;

  class FakeAudioContext {
    constructor() {
      audioContextsCreated++;
      this.state = "running";
      this.sampleRate = rate;
      this.destination = {};
      this.audioWorklet = { addModule: async () => {} };
    }
    createMediaStreamSource() {
      return { connect() {} };
    }
    createGain() {
      return { gain: {}, connect() {} };
    }
    async resume() {
      this.state = "running";
    }
    async close() {
      if (this.state !== "closed") {
        this.state = "closed";
        audioContextsClosed++;
      }
    }
  }

  class FakeAudioWorkletNode {
    constructor() {
      currentCapture = this; // eslint-disable-line @typescript-eslint/no-this-alias -- Capture fake node for PCM frame injection.
      this.port = {
        onmessage: null,
        postMessage(msg) {
          if (msg === "flush" && this.onmessage) {
            this.onmessage({
              data: {
                buffer: new Uint8Array(64).buffer,
                level: 0,
              },
            });
          }
        },
      };
    }
    connect() {}
    disconnect() {}
  }

  class FakeWebSocket {
    static OPEN = 1;
    static CLOSED = 3;
    constructor(url) {
      this.url = url;
      this.readyState = FakeWebSocket.OPEN;
      this.sentCount = 0;
      this.closed = false;
      this.onopen = null;
      this.onmessage = null;
      this.onerror = null;
      this.onclose = null;
      sockets.push(this);

      const failConnect = options.shouldFailConnect?.() ?? false;
      queueMicrotask(() => {
        if (this.closed) return;
        if (failConnect) {
          this.readyState = FakeWebSocket.CLOSED;
          this.onerror?.(new Event("error"));
          this.onclose?.();
          return;
        }
        this.onopen?.();
        this.receive({ setupComplete: {} });
      });
    }
    send() {
      this.sentCount++;
    }
    receive(payload) {
      if (this.closed) return;
      this.onmessage?.({ data: JSON.stringify(payload) });
    }
    close() {
      if (this.closed) return;
      this.closed = true;
      this.readyState = FakeWebSocket.CLOSED;
      this.onclose?.();
    }
  }

  const saved = {
    AudioContext: globalThis.AudioContext,
    AudioWorkletNode: globalThis.AudioWorkletNode,
    WebSocket: globalThis.WebSocket,
    navigator: Object.getOwnPropertyDescriptor(globalThis, "navigator"),
  };

  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      mediaDevices: {
        getUserMedia: async () => {
          currentTrack = {
            stopped: false,
            onended: null,
            stop() {
              this.stopped = true;
            },
          };
          return {
            getTracks: () => [currentTrack],
            getAudioTracks: () => [currentTrack],
          };
        },
        enumerateDevices: async () => [],
      },
    },
  });
  globalThis.AudioContext = FakeAudioContext;
  globalThis.AudioWorkletNode = FakeAudioWorkletNode;
  globalThis.WebSocket = FakeWebSocket;

  return {
    sockets,
    activeSocket: () => sockets.at(-1),
    emitFrame(level = 0.25, bytes = 4096) {
      if (!currentCapture?.port.onmessage) return;
      const pcm = new Uint8Array(bytes);
      currentCapture.port.onmessage({ data: { buffer: pcm.buffer, level } });
    },
    stats: () => ({
      socketsCreated: sockets.length,
      audioContextsCreated,
      audioContextsClosed,
      trackStopped: currentTrack?.stopped ?? true,
    }),
    restore() {
      globalThis.AudioContext = saved.AudioContext;
      globalThis.AudioWorkletNode = saved.AudioWorkletNode;
      globalThis.WebSocket = saved.WebSocket;
      if (saved.navigator) {
        Object.defineProperty(globalThis, "navigator", saved.navigator);
      } else {
        delete globalThis.navigator;
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Explicit Endurance Budgets & Clean Failure Evaluator
// ---------------------------------------------------------------------------
const DEFAULT_BUDGETS = Object.freeze({
  expectedSegments: 2000,
  maxWallDurationMs: 60_000,
  maxElapsedDriftMs: 5_000,
  maxHeapDeltaBytes: 128 * 1024 * 1024, // 128 MiB
  maxSaveBacklog: 150,
  maxDraftBacklog: 80,
  maxRefinementBacklog: 120,
  maxDisplayIdentityViolations: 0,
  minGoAwayReconnects: 20,
  minNetworkOutagesRecovered: 3,
  minSleepClockJumps: 2,
  minTransientSaveFailuresRecovered: 5,
});

function evaluateEnduranceBudgets(report, budgets = DEFAULT_BUDGETS) {
  const violations = [];

  if (report.wallDurationMs > budgets.maxWallDurationMs) {
    violations.push(
      `wallDurationMs ${report.wallDurationMs}ms exceeded ceiling ${budgets.maxWallDurationMs}ms`,
    );
  }
  if (Math.abs(report.elapsedDriftMs) > budgets.maxElapsedDriftMs) {
    violations.push(
      `elapsedDriftMs ${report.elapsedDriftMs}ms exceeded budget ±${budgets.maxElapsedDriftMs}ms`,
    );
  }
  if (report.maxHeapDeltaBytes > budgets.maxHeapDeltaBytes) {
    violations.push(
      `maxHeapDeltaBytes ${(report.maxHeapDeltaBytes / (1024 * 1024)).toFixed(2)} MiB exceeded ceiling ${(budgets.maxHeapDeltaBytes / (1024 * 1024)).toFixed(2)} MiB`,
    );
  }
  if (report.maxSaveBacklog > budgets.maxSaveBacklog) {
    violations.push(
      `maxSaveBacklog ${report.maxSaveBacklog} exceeded ceiling ${budgets.maxSaveBacklog}`,
    );
  }
  if (report.maxDraftBacklog > budgets.maxDraftBacklog) {
    violations.push(
      `maxDraftBacklog ${report.maxDraftBacklog} exceeded ceiling ${budgets.maxDraftBacklog}`,
    );
  }
  if (report.maxRefinementBacklog > budgets.maxRefinementBacklog) {
    violations.push(
      `maxRefinementBacklog ${report.maxRefinementBacklog} exceeded ceiling ${budgets.maxRefinementBacklog}`,
    );
  }
  if (report.sqliteTotalRows !== budgets.expectedSegments) {
    violations.push(
      `sqliteTotalRows ${report.sqliteTotalRows} !== expected ${budgets.expectedSegments}`,
    );
  }
  if (report.sqliteDistinctIds !== budgets.expectedSegments) {
    violations.push(
      `sqliteDistinctIds ${report.sqliteDistinctIds} !== expected ${budgets.expectedSegments}`,
    );
  }
  if (report.missingIdsCount > 0) {
    violations.push(`missingIdsCount ${report.missingIdsCount} > 0`);
  }
  if (report.duplicateIdsCount > 0) {
    violations.push(`duplicateIdsCount ${report.duplicateIdsCount} > 0`);
  }
  if (report.displayIdentityViolations > budgets.maxDisplayIdentityViolations) {
    violations.push(
      `displayIdentityViolations ${report.displayIdentityViolations} exceeded ceiling ${budgets.maxDisplayIdentityViolations}`,
    );
  }
  if (report.goAwayReconnects < budgets.minGoAwayReconnects) {
    violations.push(
      `goAwayReconnects ${report.goAwayReconnects} below required ${budgets.minGoAwayReconnects}`,
    );
  }
  if (report.networkOutagesRecovered < budgets.minNetworkOutagesRecovered) {
    violations.push(
      `networkOutagesRecovered ${report.networkOutagesRecovered} below required ${budgets.minNetworkOutagesRecovered}`,
    );
  }
  if (report.sleepClockJumps < budgets.minSleepClockJumps) {
    violations.push(
      `sleepClockJumps ${report.sleepClockJumps} below required ${budgets.minSleepClockJumps}`,
    );
  }
  if (
    report.transientSaveFailuresRecovered <
    budgets.minTransientSaveFailuresRecovered
  ) {
    violations.push(
      `transientSaveFailuresRecovered ${report.transientSaveFailuresRecovered} below required ${budgets.minTransientSaveFailuresRecovered}`,
    );
  }

  return { ok: violations.length === 0, violations };
}

function assertEnduranceBudgets(report, budgets = DEFAULT_BUDGETS) {
  const result = evaluateEnduranceBudgets(report, budgets);
  if (!result.ok) {
    assert.fail(
      `Endurance budget violation(s):\n- ${result.violations.join("\n- ")}`,
    );
  }
}

// ---------------------------------------------------------------------------
// displaySegments identity & integrity verifier
// ---------------------------------------------------------------------------
function verifyDisplaySegmentsStability(prevRows, prevDisplay, nextRows, nextDisplay) {
  let violations = 0;

  // 1. Zero duplicate IDs in displayed rows
  const seenIds = new Set();
  for (const row of nextDisplay) {
    if (seenIds.has(row.id)) violations++;
    seenIds.add(row.id);
  }

  // 2. Every original segment's English text is preserved in exact order
  const expectedEnglish = nextRows.map((r) => r.english).join(" ");
  const displayedEnglish = nextDisplay.map((r) => r.english).join(" ");
  if (expectedEnglish !== displayedEnglish) violations++;

  // 3. Prior ungrouped rows whose source object did not change must retain strict reference identity
  if (prevRows && prevDisplay) {
    const prevRowById = new Map(prevRows.map((r) => [r.id, r]));
    const prevDispById = new Map(prevDisplay.map((r) => [r.id, r]));
    const nextRowById = new Map(nextRows.map((r) => [r.id, r]));

    for (const row of nextDisplay) {
      const prevDisp = prevDispById.get(row.id);
      if (!prevDisp) continue;
      const isUngrouped = !row.translation_group?.length;
      const unchangedSource =
        prevRowById.get(row.id) === nextRowById.get(row.id);
      if (isUngrouped && unchangedSource && row !== prevDisp) {
        violations++;
      }
    }
  }

  return violations;
}

// ---------------------------------------------------------------------------
// Synthetic lecture utterances
// ---------------------------------------------------------------------------
const LECTURE_TOPICS = [
  "gradient descent convergence under Lipschitz smoothness",
  "eigenvalue decomposition of symmetric positive definite matrices",
  "contextual attention scaling across long sequence windows",
  "distributed consensus latency under partial network partitions",
  "Bayesian posterior updates with conjugate exponential priors",
  "memory hierarchy locality in vectorized matrix multiplication",
  "convex duality and Karush-Kuhn-Tucker optimality conditions",
  "asymptotic variance reduction via control variates",
];

function makeUtterance(index, rng) {
  const topic = LECTURE_TOPICS[(index + rng.int(0, 3)) % LECTURE_TOPICS.length];
  const phase = index % 4;
  if (phase === 0) {
    return {
      kind: "standalone",
      text: `Segment ${index + 1}: In this part of the lecture we examine ${topic}.`,
    };
  }
  if (phase === 1) {
    return {
      kind: "standalone",
      text: `Segment ${index + 1}: Notice how ${topic} stabilizes multi-step optimization.`,
    };
  }
  if (phase === 2) {
    return {
      kind: "fragment_open",
      text: `In segment ${index + 1} we derive ${topic} because`,
    };
  }
  return {
    kind: "fragment_close",
    text: `the resulting bound governs convergence in segment ${index + 1}.`,
  };
}

// ---------------------------------------------------------------------------
// TEST 1: Full 2.5-hour (~2,000-segment) accelerated Node.js endurance suite
// ---------------------------------------------------------------------------
test("2.5-hour (~2,000-segment) accelerated endurance run meets reconnect, backlog, elapsed-time, memory, displaySegments, and SQLite budgets", async () => {
  const seed = Number(process.env.LECTUREFLOW_ENDURANCE_SEED || 0x5eed2500);
  const rng = createSeededRng(seed);
  const TOTAL_SEGMENTS = DEFAULT_BUDGETS.expectedSegments; // 2,000 segments

  const clock = installVirtualClock();
  const wallStartMs = clock.realNow();
  const sqlite = await openMigratedSqlite();
  activeDb = createD1Adapter(sqlite);

  let networkDown = false;
  const fake = installFakeMediaAndWebSocket({
    shouldFailConnect: () => networkDown,
  });

  const owner = "endurance-owner";
  const classroom = await modules.store.createClassroom(
    owner,
    "CS229 2.5h Accelerated Endurance Lecture",
  );

  // Elapsed-time controller mirroring hooks/use-classroom.ts
  let elapsedOffsetMs = 0;
  let recordingStartedAt = 0;
  let expectedActiveMs = 0;

  function beginRecordingClock(lastSegmentOffset) {
    const resumeBase =
      lastSegmentOffset === undefined
        ? 0
        : Math.max(lastSegmentOffset + 1000, elapsedOffsetMs);
    elapsedOffsetMs = resumeBase;
    recordingStartedAt = Date.now();
  }

  function finalizeRecordingClock() {
    if (!recordingStartedAt) return;
    const delta = Math.max(0, Date.now() - recordingStartedAt);
    elapsedOffsetMs += delta;
    expectedActiveMs += delta;
    recordingStartedAt = 0;
  }

  function currentElapsedMs() {
    if (!recordingStartedAt) return elapsedOffsetMs;
    return elapsedOffsetMs + Math.max(0, Date.now() - recordingStartedAt);
  }

  // Application state: segments, save queue, FastTranslator
  let segments = [];
  const saveQueue = new Map();
  let saveInFlight = null;
  let saveFlushAttempts = 0;
  let transientSaveFailuresRecovered = 0;
  let maxSaveBacklog = 0;
  let maxDraftBacklog = 0;
  let maxRefinementBacklog = 0;
  let draftCount = 0;
  let refinementRuns = 0;
  let saveSegmentsGroupedCommits = 0;
  let refineTranslationsCommits = 0;

  // Track which segment IDs have already been assigned to a translation_group in SQLite,
  // and classify generated utterances into standalone complete sentences vs. split continuous pairs.
  const persistedGroupedIds = new Set();
  const expectedStandaloneIds = new Set();
  const expectedMergedIds = new Set();
  const expectedMergedPairs = [];
  const expectedEnglishById = new Map();
  let pendingPairOpenId = null;

  // Deterministic transient save failure schedule (~5% of flush attempts, never failing twice in a row)
  let lastFlushFailed = false;
  function shouldFailSaveFlush() {
    if (lastFlushFailed) {
      lastFlushFailed = false;
      return false;
    }
    const fail = rng.next() < 0.05;
    if (fail) lastFlushFailed = true;
    return fail;
  }

  function enqueueSave(segment) {
    saveQueue.set(segment.id, segment);
    if (saveQueue.size > maxSaveBacklog) {
      maxSaveBacklog = saveQueue.size;
    }
  }

  async function flushSaves({ allowFault = true } = {}) {
    if (saveInFlight) return saveInFlight;
    if (!saveQueue.size) return true;
    const task = (async () => {
      saveFlushAttempts++;
      if (allowFault && shouldFailSaveFlush()) {
        transientSaveFailuresRecovered++;
        return false;
      }
      const batch = [...saveQueue.entries()].slice(0, 50);
      const rows = batch.map(([, seg]) => seg);
      await modules.store.saveSegments(owner, classroom.id, rows);
      for (const [id, seg] of batch) {
        if (saveQueue.get(id) === seg) saveQueue.delete(id);
      }
      return true;
    })().finally(() => {
      saveInFlight = null;
    });
    saveInFlight = task;
    return task;
  }

  const translatorErrors = [];
  const translator = new modules.FastTranslator(
    {
      concurrency: () => 4,
      snapshot: () => segments,
      translate: async (fragment) => {
        draftCount++;
        return `初译：${fragment.text.slice(0, 48)}`;
      },
      refine: async (window) => {
        // Merge consecutive unfinished fragments with their continuation until a complete sentence ending.
        const groups = [];
        let currentIds = [];
        for (const fragment of window.fragments) {
          currentIds.push(fragment.id);
          if (modules.hasCompleteSentenceEnding(fragment.text)) {
            groups.push({
              ids: currentIds,
              translation:
                currentIds.length > 1
                  ? `润色合并译文(${currentIds.join("+")})`
                  : `润色译文(${currentIds[0]})`,
            });
            currentIds = [];
          }
        }
        if (currentIds.length > 0) {
          groups.push({
            ids: currentIds,
            translation:
              currentIds.length > 1
                ? `润色合并译文(${currentIds.join("+")})`
                : `润色译文(${currentIds[0]})`,
          });
        }
        return groups;
      },
      onDraft: (fragment, translation) => {
        let updated;
        segments = segments.map((row) => {
          if (row.id !== fragment.id) return row;
          updated = {
            ...row,
            chinese: translation,
            translation_group: [],
            translationError: false,
            refinementError: false,
          };
          return updated;
        });
        if (updated) enqueueSave(updated);
      },
      onRefined: async (window, groups) => {
        const included = new Set(window.expected.map((r) => r.id));
        const drained = await modules.drainSaves(
          () => saveQueue,
          () => flushSaves({ allowFault: false }),
          () => !!saveInFlight,
          included,
        );
        assert.equal(drained, true, "drainSaves must succeed before committing refinement");
        if (!modules.snapshotMatches(segments, window.expected)) return false;

        const touchesExistingGroup = window.expected.some(
          (r) =>
            (r.translation_group && r.translation_group.length > 0) ||
            persistedGroupedIds.has(r.id),
        );

        const previewRows = modules.applyRefinement(
          segments,
          window.expected,
          groups,
        );
        if (!touchesExistingGroup) {
          // Exercise saveSegments grouped-translation validation & persistence path directly
          const byId = new Map(previewRows.map((r) => [r.id, r]));
          const anchorRows = groups.map((g) => byId.get(g.ids[0]));
          await modules.store.saveSegments(owner, classroom.id, anchorRows);
          saveSegmentsGroupedCommits++;
        } else {
          // Atomic replacement when revisiting a window that overlaps prior groups
          await modules.store.refineTranslations(
            owner,
            classroom.id,
            window.expected,
            groups,
          );
          refineTranslationsCommits++;
        }

        for (const r of window.expected) persistedGroupedIds.add(r.id);
        segments = modules.applyRefinement(segments, window.expected, groups);
        refinementRuns++;
        return true;
      },
      onPending: (drafts, refining) => {
        if (drafts > maxDraftBacklog) maxDraftBacklog = drafts;
        if (refining) {
          // Measure drafted fragments awaiting refinement (excluding standalone complete sentences that skip refinement)
          let unrefined = 0;
          for (let i = segments.length - 1; i >= 0; i--) {
            const s = segments[i];
            if (
              expectedMergedIds.has(s.id) &&
              s.chinese &&
              !s.translation_group?.length
            ) {
              unrefined++;
            } else if (s.translation_group?.length) {
              break;
            }
          }
          if (unrefined > maxRefinementBacklog) maxRefinementBacklog = unrefined;
        }
      },
      onError: (message, ids, stage) => {
        translatorErrors.push({ message, ids, stage });
      },
    },
    { debounce: 1500, maxWait: 6000 },
  );

  // Live audio session controller with fault counters
  let tokenCount = 0;
  let goAwayReconnects = 0;
  let networkOutagesRecovered = 0;
  let sleepClockJumps = 0;
  let liveErrors = [];
  let liveStates = [];
  let segSeq = 0;

  function createLiveSession() {
    return new modules.GeminiLive({
      token: async () => {
        if (networkDown) {
          throw new Error("Simulated network outage during token fetch");
        }
        return {
          token: `tok-${++tokenCount}`,
          model: "gemini-3.5-transcribe-live",
          config: {},
        };
      },
      onFinal: (text) => {
        if (!text.trim()) return;
        const id = `seg-${String(++segSeq).padStart(4, "0")}`;
        const segment = {
          id,
          offset_ms: Math.round(
            elapsedOffsetMs + Math.max(0, Date.now() - recordingStartedAt),
          ),
          english: text.trim(),
          chinese: "",
        };
        segments = [...segments, segment];
        enqueueSave(segment);
        translator.append({ id: segment.id, text: segment.english });
      },
      onInterim: () => {},
      onState: (s) => liveStates.push(s),
      onLevel: () => {},
      onError: (msg) => liveErrors.push(msg),
    });
  }

  // Deterministic fault schedules across the 2,000-segment (2.5-hour) lecture:
  // - goAway + 5-min token churn every ~67 segments (~29 cycles over 2.5h)
  // - 4 network outages (15s, 28s, 45s, 60s) at segments 320, 810, 1290, 1710
  // - 3 OS sleep clock jumps (10m, 20m, 30m) at segments 500, 1100, 1600
  // - 5 sustained continuous speech bursts (30 rapid segments each)
  const outageSchedule = new Map([
    [320, 15_000],
    [810, 28_000],
    [1290, 45_000],
    [1710, 60_000],
  ]);
  const sleepSchedule = new Map([
    [500, 10 * 60 * 1000], // 10 min OS sleep
    [1100, 20 * 60 * 1000], // 20 min OS sleep
    [1600, 30 * 60 * 1000], // 30 min OS sleep
  ]);
  const burstStarts = new Set([180, 620, 1020, 1420, 1820]);
  const BURST_LENGTH = 30;
  let burstRemaining = 0;

  let nextGoAwayAtMs = 5 * 60 * 1000; // every 5 virtual minutes
  const checkpoints = [];
  let prevRowsSnapshot = null;
  let prevDisplaySnapshot = null;
  let displayIdentityViolations = 0;

  globalThis.gc?.();
  const baselineHeapUsed = process.memoryUsage().heapUsed;
  let maxHeapDeltaBytes = 0;

  async function stopLiveCleanly(instance) {
    const stopping = instance.stop();
    await clock.advance(2_000);
    await stopping;
  }

  let live = createLiveSession();
  try {
    beginRecordingClock(undefined);
    await live.start();
    await clock.flushMicrotasks();

    for (let i = 0; i < TOTAL_SEGMENTS; i++) {
      // 1. Check for sustained continuous speech burst
      if (burstStarts.has(i)) {
        burstRemaining = BURST_LENGTH;
      }
      const inBurst = burstRemaining > 0;
      if (inBurst) burstRemaining--;

      // Virtual time step: rapid 350ms during speech burst, normal ~4.85s otherwise (~2.5 virtual hours total)
      const stepMs = inBurst ? 350 : Math.round(4850 * (0.85 + rng.next() * 0.3));
      await clock.advance(stepMs);

      // Emit a few PCM frames during normal speech
      fake.emitFrame(0.35);

      // Emit finalized utterance from active WebSocket
      const ws = fake.activeSocket();
      assert.ok(ws && !ws.closed, `WebSocket must be open at segment ${i}`);
      const utterance = makeUtterance(i, rng);
      const nextSegId = `seg-${String(segSeq + 1).padStart(4, "0")}`;
      expectedEnglishById.set(nextSegId, utterance.text);
      if (utterance.kind === "standalone") {
        assert.equal(
          modules.isStandaloneSentence(utterance.text),
          true,
          `Standalone sample ${nextSegId} must satisfy isStandaloneSentence`,
        );
        expectedStandaloneIds.add(nextSegId);
      } else {
        assert.equal(
          modules.isStandaloneSentence(utterance.text),
          false,
          `Split-fragment sample ${nextSegId} must trigger refinement`,
        );
        expectedMergedIds.add(nextSegId);
        if (utterance.kind === "fragment_open") {
          pendingPairOpenId = nextSegId;
        } else if (utterance.kind === "fragment_close") {
          assert.ok(pendingPairOpenId, `Missing opening fragment before ${nextSegId}`);
          expectedMergedPairs.push([pendingPairOpenId, nextSegId]);
          pendingPairOpenId = null;
        }
      }
      ws.receive({
        serverContent: {
          inputTranscription: { text: utterance.text },
        },
      });
      await clock.flushMicrotasks();

      // Periodically flush save queue (every 5 segments or when backlog >= 20)
      if (saveQueue.size >= 20 || (i + 1) % 5 === 0) {
        const ok = await flushSaves({ allowFault: true });
        if (!ok) {
          // Retry after brief virtual backoff
          await clock.advance(500);
          await flushSaves({ allowFault: false });
        }
      }

      // After a continuous speech burst ends, allow a brief 2s lecturer lull so refinement drains
      if (inBurst && burstRemaining === 0) {
        await clock.advance(2_000);
        await clock.flushMicrotasks(16);
      }

      // 2. Repeated goAway + 5-minute token churn
      if (currentElapsedMs() >= nextGoAwayAtMs) {
        nextGoAwayAtMs += 5 * 60 * 1000;
        const activeWs = fake.activeSocket();
        activeWs.receive({ goAway: { timeLeft: "5s" } });
        // Server closes socket; GeminiLive buffers a few frames during reconnect and fetches new token
        activeWs.close();
        fake.emitFrame(0.2);
        fake.emitFrame(0.25);
        await clock.advance(250);
        await clock.flushMicrotasks(12);
        assert.equal(
          liveStates.at(-1),
          "live",
          `GeminiLive should seamlessly reconnect after goAway #${goAwayReconnects + 1}`,
        );
        goAwayReconnects++;
      }

      // 3. 15s to 60s network outages: exercises GeminiLive 60s ring buffer survival + reconnect/recovery
      const outageMs = outageSchedule.get(i + 1);
      if (outageMs) {
        const activeWs = fake.activeSocket();
        networkDown = true;
        activeWs.close();
        // Push >80 PCM frames during the outage (~10.88s of audio) — 60s ring buffer must survive without aborting
        for (let frame = 0; frame < 85; frame++) {
          await clock.advance(128);
          fake.emitFrame(0.2);
        }
        await clock.flushMicrotasks(12);
        assert.equal(
          liveStates.at(-1),
          "reconnecting",
          `GeminiLive should stay reconnecting past 85 frames during ${outageMs}ms network outage`,
        );

        // Wait out remaining outage duration while disconnected
        const remainingOutage = Math.max(0, outageMs - 85 * 128);
        await clock.advance(remainingOutage);
        await clock.flushMicrotasks(12);
        networkDown = false;

        if (liveStates.at(-1) === "reconnecting") {
          // Allow bounded backoff timer to complete automatic reconnect
          await clock.advance(6_000);
          await clock.flushMicrotasks(16);
        }
        if (liveStates.at(-1) === "stopped") {
          // Outage exceeded the 60s reconnect budget: resume cleanly on a fresh session
          finalizeRecordingClock();
          live = createLiveSession();
          beginRecordingClock(segments.at(-1)?.offset_ms);
          await live.start();
          await clock.flushMicrotasks(12);
        }
        assert.equal(
          liveStates.at(-1),
          "live",
          `GeminiLive should recover to live after ${outageMs}ms network outage`,
        );
        networkOutagesRecovered++;
      }

      // 4. Simulated OS sleep clock jump (pause -> OS sleep wall-clock jump -> resume)
      const sleepMs = sleepSchedule.get(i + 1);
      if (sleepMs) {
        await stopLiveCleanly(live);
        finalizeRecordingClock();
        // OS suspends and wall clock jumps forward by sleepMs
        clock.jumpClock(sleepMs);
        sleepClockJumps++;

        // Resume recording after wake; elapsed time must not include OS sleep duration
        live = createLiveSession();
        beginRecordingClock(segments.at(-1)?.offset_ms);
        await live.start();
        await clock.flushMicrotasks(12);
        assert.equal(liveStates.at(-1), "live");
      }

      // 5. Periodic checkpoints every 400 segments (~30 virtual minutes)
      if ((i + 1) % 400 === 0) {
        await clock.advance(2_000);
        await clock.flushMicrotasks(12);
        const displayed = modules.displaySegments(segments);
        displayIdentityViolations += verifyDisplaySegmentsStability(
          prevRowsSnapshot,
          prevDisplaySnapshot,
          segments,
          displayed,
        );
        prevRowsSnapshot = segments;
        prevDisplaySnapshot = displayed;

        globalThis.gc?.();
        const heapDelta = Math.max(
          0,
          process.memoryUsage().heapUsed - baselineHeapUsed,
        );
        if (heapDelta > maxHeapDeltaBytes) maxHeapDeltaBytes = heapDelta;

        const unrefinedNow = segments.filter(
          (s) =>
            expectedMergedIds.has(s.id) &&
            s.chinese &&
            !s.translation_group?.length,
        ).length;
        if (unrefinedNow > maxRefinementBacklog) {
          maxRefinementBacklog = unrefinedNow;
        }

        checkpoints.push({
          segments: i + 1,
          virtualElapsedMs: currentElapsedMs(),
          heapDeltaMiB: Number((heapDelta / (1024 * 1024)).toFixed(2)),
          saveBacklog: saveQueue.size,
          unrefinedCount: unrefinedNow,
          displayRows: displayed.length,
        });
      }
    }

    // Session teardown: stop live capture, finish all translations/refinements, drain save queue
    await stopLiveCleanly(live);
    finalizeRecordingClock();
    await translator.finish();
    await clock.advance(2_000);
    await clock.flushMicrotasks(16);

    const finalDrained = await modules.drainSaves(
      () => saveQueue,
      () => flushSaves({ allowFault: false }),
      () => !!saveInFlight,
    );
    assert.equal(finalDrained, true, "Final save queue drain must complete");
    assert.equal(saveQueue.size, 0, "Save queue must be empty at session end");
    assert.equal(
      translatorErrors.length,
      0,
      `Unexpected translator errors: ${JSON.stringify(translatorErrors)}`,
    );

    // Final displaySegments stability check
    const finalDisplayed = modules.displaySegments(segments);
    displayIdentityViolations += verifyDisplaySegmentsStability(
      prevRowsSnapshot,
      prevDisplaySnapshot,
      segments,
      finalDisplayed,
    );

    // -----------------------------------------------------------------------
    // SQLite integrity verification (zero missing/duplicate, grouped integrity)
    // -----------------------------------------------------------------------
    const countRow = sqlite
      .prepare(
        "SELECT COUNT(*) AS total, COUNT(DISTINCT id) AS distinct_ids FROM segments WHERE classroom_id = ? AND owner = ?",
      )
      .get(classroom.id, owner);

    const dbRows = sqlite
      .prepare(
        "SELECT seq, id, offset_ms, english, chinese, translation_group, translation_anchor_id FROM segments WHERE classroom_id = ? AND owner = ? ORDER BY seq ASC",
      )
      .all(classroom.id, owner);

    const expectedIds = new Set(
      Array.from({ length: TOTAL_SEGMENTS }, (_, idx) =>
        `seg-${String(idx + 1).padStart(4, "0")}`,
      ),
    );
    const seenDbIds = new Set();
    let duplicateIdsCount = 0;
    let prevSeq = 0;
    let prevOffset = -1;
    const byId = new Map();
    const indexById = new Map();

    for (let idx = 0; idx < dbRows.length; idx++) {
      const row = dbRows[idx];
      if (seenDbIds.has(row.id)) duplicateIdsCount++;
      seenDbIds.add(row.id);
      byId.set(row.id, row);
      indexById.set(row.id, idx);
      assert.ok(row.seq > prevSeq, `seq must be strictly increasing at ${row.id}`);
      assert.ok(
        row.offset_ms >= prevOffset,
        `offset_ms must be non-decreasing at ${row.id}`,
      );
      prevSeq = row.seq;
      prevOffset = row.offset_ms;
    }

    let missingIdsCount = 0;
    for (const id of expectedIds) {
      if (!seenDbIds.has(id)) missingIdsCount++;
    }

    // Validate both standalone complete sentences and grouped continuous fragments across all 2,000 rows
    const coveredByGroup = new Set();
    const coveredMergedIds = new Set();
    let groupedAnchors = 0;
    let standaloneSkippedCount = 0;

    for (const row of dbRows) {
      assert.equal(
        row.english,
        expectedEnglishById.get(row.id),
        `English text for ${row.id} must be persisted intact in SQLite`,
      );
      const group = JSON.parse(row.translation_group || "[]");
      if (group.length > 0) {
        groupedAnchors++;
        assert.equal(
          group[0],
          row.id,
          `Group anchor ${row.id} must be first element of translation_group`,
        );
        assert.ok(
          row.chinese.trim().length > 0,
          `Group anchor ${row.id} must have non-empty chinese translation`,
        );
        assert.equal(
          row.translation_anchor_id,
          row.id,
          `Group anchor ${row.id} must point translation_anchor_id to itself`,
        );
        let prevMemberIdx = -1;
        for (const memberId of group) {
          const member = byId.get(memberId);
          const memberIdx = indexById.get(memberId);
          assert.ok(member, `Group member ${memberId} must exist in SQLite`);
          assert.ok(
            memberIdx > prevMemberIdx,
            `Group members must be strictly ordered by seq`,
          );
          if (prevMemberIdx !== -1) {
            assert.equal(
              memberIdx,
              prevMemberIdx + 1,
              `Group members must be contiguous in SQLite seq order`,
            );
            assert.equal(
              member.translation_group,
              "[]",
              `Non-anchor group member ${memberId} must have empty translation_group`,
            );
          }
          assert.equal(
            member.translation_anchor_id,
            row.id,
            `Group member ${memberId} must reference anchor ${row.id}`,
          );
          assert.equal(
            coveredByGroup.has(memberId),
            false,
            `Segment ${memberId} must not belong to multiple groups`,
          );
          coveredByGroup.add(memberId);
          if (expectedMergedIds.has(memberId)) {
            coveredMergedIds.add(memberId);
          }
          prevMemberIdx = memberIdx;
        }
      }
    }

    // 1. Standalone complete sentences: persisted completely with non-empty translation,
    //    and those outside burst windows skip refinement cleanly (draft-only, no group).
    assert.equal(
      expectedStandaloneIds.size,
      TOTAL_SEGMENTS / 2,
      "Test fixture must include 1,000 standalone complete sentences",
    );
    for (const id of expectedStandaloneIds) {
      const row = byId.get(id);
      assert.ok(row, `Standalone sentence ${id} must exist in SQLite`);
      assert.ok(
        row.chinese.trim().length > 0,
        `Standalone sentence ${id} must have non-empty persisted chinese translation`,
      );
      if (!coveredByGroup.has(id)) {
        standaloneSkippedCount++;
        assert.equal(
          row.translation_group,
          "[]",
          `Skipped standalone sentence ${id} must have empty translation_group`,
        );
        assert.equal(
          row.translation_anchor_id,
          null,
          `Skipped standalone sentence ${id} must have null translation_anchor_id`,
        );
        assert.ok(
          row.chinese.startsWith("初译："),
          `Skipped standalone sentence ${id} must retain its immediate draft translation`,
        );
      }
    }
    assert.ok(
      standaloneSkippedCount >= expectedStandaloneIds.size / 2,
      `Standalone complete sentences should skip refinement outside bursts (got ${standaloneSkippedCount}/${expectedStandaloneIds.size})`,
    );

    // 2. Split continuous fragments: every fragment covered contiguously and without duplicates,
    //    and every expected (open, close) pair merged into a 2-segment group.
    assert.equal(
      expectedMergedIds.size,
      TOTAL_SEGMENTS / 2,
      "Test fixture must include 1,000 split continuous fragments",
    );
    assert.equal(
      coveredMergedIds.size,
      expectedMergedIds.size,
      "Every split continuous fragment must be covered by a validated translation group",
    );
    let mergedPairGroups = 0;
    for (const [openId, closeId] of expectedMergedPairs) {
      const anchor = byId.get(openId);
      const member = byId.get(closeId);
      assert.ok(anchor && member, `Merged pair (${openId}, ${closeId}) must exist in SQLite`);
      const group = JSON.parse(anchor.translation_group || "[]");
      assert.deepEqual(
        group,
        [openId, closeId],
        `Split continuous pair (${openId}, ${closeId}) must be merged into a contiguous 2-segment group`,
      );
      assert.equal(
        member.translation_anchor_id,
        openId,
        `Closing fragment ${closeId} must point translation_anchor_id to ${openId}`,
      );
      mergedPairGroups++;
    }
    assert.equal(
      mergedPairGroups,
      expectedMergedPairs.length,
      "All 500 split continuous pairs must be merged cleanly",
    );
    assert.equal(
      coveredByGroup.size + standaloneSkippedCount,
      TOTAL_SEGMENTS,
      "Every one of the 2,000 segments must be either in a validated translation group or a complete skipped standalone sentence",
    );
    assert.equal(
      draftCount,
      TOTAL_SEGMENTS,
      "Every one of the 2,000 segments must receive an immediate draft translation",
    );
    assert.ok(
      refinementRuns > 0,
      "FastTranslator refinement path must be exercised",
    );
    assert.ok(
      saveSegmentsGroupedCommits > 0,
      "saveSegments grouped translation path must be exercised",
    );
    assert.ok(
      refineTranslationsCommits > 0,
      "refineTranslations path must be exercised when merging continuation fragments",
    );

    // Verify paginated readClassroom returns all 2,000 rows intact
    let cursor = 0;
    let paginatedCount = 0;
    while (true) {
      const page = await modules.store.readClassroom(
        owner,
        classroom.id,
        cursor,
        250,
        cursor === 0,
      );
      paginatedCount += page.segments.length;
      if (page.nextCursor === null) break;
      cursor = page.nextCursor;
    }
    assert.equal(paginatedCount, TOTAL_SEGMENTS);

    // Measure final heap & wall duration
    globalThis.gc?.();
    const finalHeapDelta = Math.max(
      0,
      process.memoryUsage().heapUsed - baselineHeapUsed,
    );
    if (finalHeapDelta > maxHeapDeltaBytes) maxHeapDeltaBytes = finalHeapDelta;

    const wallDurationMs = clock.realNow() - wallStartMs;
    const elapsedDriftMs = elapsedOffsetMs - expectedActiveMs;
    const mediaStats = fake.stats();

    assert.equal(
      mediaStats.audioContextsCreated,
      mediaStats.audioContextsClosed,
      "All AudioContexts must be closed cleanly without leaks",
    );

    const report = {
      seed,
      wallDurationMs,
      virtualElapsedMs: elapsedOffsetMs,
      expectedActiveMs,
      elapsedDriftMs,
      maxHeapDeltaBytes,
      maxSaveBacklog,
      maxDraftBacklog,
      maxRefinementBacklog,
      sqliteTotalRows: Number(countRow.total),
      sqliteDistinctIds: Number(countRow.distinct_ids),
      missingIdsCount,
      duplicateIdsCount,
      groupedAnchors,
      draftCount,
      standaloneSkippedCount,
      mergedPairGroups,
      refinementRuns,
      saveSegmentsGroupedCommits,
      refineTranslationsCommits,
      displayIdentityViolations,
      goAwayReconnects,
      networkOutagesRecovered,
      sleepClockJumps,
      transientSaveFailuresRecovered,
      tokensIssued: tokenCount,
      socketsCreated: mediaStats.socketsCreated,
      saveFlushAttempts,
      checkpoints,
    };

    assertEnduranceBudgets(report, DEFAULT_BUDGETS);

    console.log(
      `PASS endurance 2.5h (${report.sqliteTotalRows} segments, ${Math.round(report.virtualElapsedMs / 60000)} virtual min) in ${report.wallDurationMs}ms | ` +
        `standaloneSkipped=${report.standaloneSkippedCount} mergedPairs=${report.mergedPairGroups} refineRuns=${report.refinementRuns} ` +
        `saveGrouped=${report.saveSegmentsGroupedCommits} refineCommits=${report.refineTranslationsCommits} ` +
        `goAway=${report.goAwayReconnects} outages=${report.networkOutagesRecovered} sleepJumps=${report.sleepClockJumps} ` +
        `saveRetries=${report.transientSaveFailuresRecovered} heapDelta=${(report.maxHeapDeltaBytes / (1024 * 1024)).toFixed(2)}MiB ` +
        `maxSaveQ=${report.maxSaveBacklog} maxRefineQ=${report.maxRefinementBacklog} drift=${report.elapsedDriftMs}ms`,
    );
  } finally {
    translator.dispose();
    await live.cleanup();
    fake.restore();
    sqlite.close();
    activeDb = undefined;
    clock.restore();
  }
});

// ---------------------------------------------------------------------------
// TEST 2: GeminiChunks multi-hour resilience (retries, outage recovery, sleep)
// ---------------------------------------------------------------------------
test("GeminiChunks recovers from transient failures, prolonged outages, and OS sleep clock jumps", async () => {
  const clock = installVirtualClock();
  const fake = installFakeMediaAndWebSocket();
  const finals = [];
  const errors = [];
  const states = [];
  const DEFAULT_MAX_ATTEMPTS = 4;
  // Default exponential backoff for 4 attempts (3 retries): 500ms + 1000ms + 2000ms = 3500ms ceiling
  const MAX_RETRY_BACKOFF_MS = 500 + 1000 + 2000;
  let transcribeCalls = 0;
  let transientFailures = 0;
  let outageAttempts = 0;
  let forceOutage = false;

  const createChunkRecorder = () =>
    new modules.GeminiChunks({
      transcribe: async () => {
        transcribeCalls++;
        if (forceOutage) {
          outageAttempts++;
          throw new Error("Simulated 503 outage");
        }
        // Fail every 4th call once so GeminiChunks' built-in retry recovers transparently
        if (transcribeCalls % 4 === 1 && transcribeCalls > 1) {
          transientFailures++;
          throw new Error("Transient transcription timeout");
        }
        return `Chunk utterance ${transcribeCalls}`;
      },
      onFinal: (text, at) => finals.push({ text, at }),
      onInterim: () => {},
      onState: (s) => states.push(s),
      onLevel: () => {},
      onError: (msg) => errors.push(msg),
    });

  const recorder = createChunkRecorder();
  try {
    await recorder.start();

    // Emit 10 normal speech chunks (~5.9s each, ending with 0.77s silence pause) with transient single-attempt failures
    for (let c = 0; c < 10; c++) {
      // 40 speech frames + 6 silent frames = 188,416 bytes (< 6s forced cutoff) with 24,576 bytes silence (>= 0.7s)
      for (let f = 0; f < 40; f++) {
        await clock.advance(128);
        fake.emitFrame(0.3, 4096);
      }
      for (let s = 0; s < 6; s++) {
        await clock.advance(128);
        fake.emitFrame(0.0001, 4096);
      }
      // Advance past first-attempt retry backoff ceiling (500ms) so transient retries finish deterministically
      await clock.advance(600);
      await clock.flushMicrotasks(12);
    }
    assert.equal(finals.length, 10, "All 10 chunks should transcribe via automatic retry");
    assert.ok(
      transientFailures >= 2,
      `Expected multiple transient retry recoveries, got ${transientFailures}`,
    );
    assert.equal(
      transcribeCalls,
      10 + transientFailures,
      "Total transcribe calls should match 10 successes plus transient failures",
    );
    assert.equal(errors.length, 0, "Single-attempt transient errors should recover silently");

    // Simulate prolonged outage where all 4 default attempts fail -> backoff -> isolate failed chunk while staying live
    forceOutage = true;
    for (let f = 0; f < 47; f++) {
      await clock.advance(128);
      fake.emitFrame(0.3, 4096);
    }
    await clock.flushMicrotasks(12);
    assert.equal(
      outageAttempts,
      1,
      "First outage attempt should fail and wait for retry backoff before exhausting retries",
    );
    assert.equal(
      states.at(-1),
      "live",
      "Recorder should remain live while retry backoff timer is pending",
    );

    // Advance virtual time past the full 4-attempt backoff ceiling (500ms + 1000ms + 2000ms = 3500ms)
    await clock.advance(MAX_RETRY_BACKOFF_MS + 500);
    await clock.flushMicrotasks(12);
    assert.equal(
      outageAttempts,
      DEFAULT_MAX_ATTEMPTS,
      `Prolonged outage should exhaust all ${DEFAULT_MAX_ATTEMPTS} default retry attempts`,
    );
    assert.equal(
      states.at(-1),
      "live",
      "Per-chunk failure isolation should keep the recorder live after skipping the failed chunk",
    );
    assert.ok(errors.length >= 1, "Prolonged outage should surface an error when skipping a failed chunk");

    // Simulate 15-minute OS sleep wall-clock jump during outage, then recover on the same live recorder without halting
    const preSleepWall = Date.now();
    const preSleepMonotonic = performance.now();
    const preSleepLastAt = finals.at(-1).at;
    clock.jumpClock(15 * 60 * 1000);
    assert.equal(Date.now() - preSleepWall, 15 * 60 * 1000);
    assert.equal(performance.now(), preSleepMonotonic);
    forceOutage = false;
    const postSleepStart = performance.now();
    for (let f = 0; f < 47; f++) {
      await clock.advance(128);
      fake.emitFrame(0.3, 4096);
    }
    await clock.flushMicrotasks(12);
    const stopping = recorder.stop();
    await clock.advance(500);
    await stopping;

    assert.equal(states.at(-1), "stopped");
    // 10 pre-outage chunks + 1 forced 6s post-sleep chunk (with overlap carry-over) + 1 trailing chunk flushed on stop()
    assert.equal(finals.length, 12);
    assert.ok(
      finals.at(-1).at > preSleepLastAt &&
        finals.at(-1).at >= postSleepStart - 500 &&
        finals.at(-1).at <= performance.now(),
      "Post-sleep chunk timestamp must align with post-sleep monotonic clock",
    );
  } finally {
    await recorder.cleanup();
    fake.restore();
    clock.restore();
  }
});

// ---------------------------------------------------------------------------
// TEST 3: Budget evaluator fails cleanly on drift, heap, backlog, or integrity breach
// ---------------------------------------------------------------------------
test("Endurance budget evaluator fails cleanly when elapsed time, heap, backlogs, or SQLite invariants breach limits", () => {
  const passingReport = {
    wallDurationMs: 4_200,
    elapsedDriftMs: 120,
    maxHeapDeltaBytes: 24 * 1024 * 1024,
    maxSaveBacklog: 35,
    maxDraftBacklog: 12,
    maxRefinementBacklog: 28,
    sqliteTotalRows: 2000,
    sqliteDistinctIds: 2000,
    missingIdsCount: 0,
    duplicateIdsCount: 0,
    displayIdentityViolations: 0,
    goAwayReconnects: 29,
    networkOutagesRecovered: 4,
    sleepClockJumps: 3,
    transientSaveFailuresRecovered: 10,
  };

  assert.equal(evaluateEnduranceBudgets(passingReport).ok, true);

  // Elapsed time drift past budget
  assert.throws(
    () =>
      assertEnduranceBudgets({
        ...passingReport,
        elapsedDriftMs: DEFAULT_BUDGETS.maxElapsedDriftMs + 1,
      }),
    /elapsedDriftMs/,
  );

  // JS heap growth exceeding configured ceiling
  assert.throws(
    () =>
      assertEnduranceBudgets({
        ...passingReport,
        maxHeapDeltaBytes: DEFAULT_BUDGETS.maxHeapDeltaBytes + 1024,
      }),
    /maxHeapDeltaBytes/,
  );

  // Save backlog exceeding limit
  assert.throws(
    () =>
      assertEnduranceBudgets({
        ...passingReport,
        maxSaveBacklog: DEFAULT_BUDGETS.maxSaveBacklog + 1,
      }),
    /maxSaveBacklog/,
  );

  // Refinement backlog exceeding limit
  assert.throws(
    () =>
      assertEnduranceBudgets({
        ...passingReport,
        maxRefinementBacklog: DEFAULT_BUDGETS.maxRefinementBacklog + 1,
      }),
    /maxRefinementBacklog/,
  );

  // Missing / duplicate SQLite rows and displaySegments identity breach
  const multiBreach = evaluateEnduranceBudgets({
    ...passingReport,
    sqliteTotalRows: 1999,
    missingIdsCount: 1,
    duplicateIdsCount: 1,
    displayIdentityViolations: 3,
  });
  assert.equal(multiBreach.ok, false);
  assert.ok(multiBreach.violations.some((v) => v.includes("sqliteTotalRows")));
  assert.ok(multiBreach.violations.some((v) => v.includes("missingIdsCount")));
  assert.ok(multiBreach.violations.some((v) => v.includes("duplicateIdsCount")));
  assert.ok(
    multiBreach.violations.some((v) => v.includes("displayIdentityViolations")),
  );
});

// ---------------------------------------------------------------------------
// TEST 4: Same-recorder Live-to-Chunked failover across wall-clock jumps
// ---------------------------------------------------------------------------
test("Same-recorder Live-to-Chunked failover keeps continuous monotonic segment offsets across wall-clock jumps and preserves Retry-After wall clock", async () => {
  const MAX_SEGMENT_OFFSET_MS = 86_400_000;
  const clock = installVirtualClock(1_760_000_000_000, 10_000);
  let networkDown = false;
  const fake = installFakeMediaAndWebSocket({
    shouldFailConnect: () => networkDown,
  });

  const startedAt = performance.now();
  let elapsedRef = 0;
  const recorded = [];
  const modeTransitions = [];
  const retrySleeps = [];
  let tokenCalls = 0;
  let transcribeCalls = 0;
  let injectedRetryAfter429 = false;

  const controller = new modules.GeminiFailoverController(
    {
      token: async () => {
        if (networkDown) {
          throw new Error("Simulated Live outage");
        }
        return {
          token: `tok-failover-${++tokenCalls}`,
          model: "gemini-3.5-transcribe-live",
          config: {},
        };
      },
      transcribe: async () => {
        transcribeCalls++;
        if (!injectedRetryAfter429) {
          injectedRetryAfter429 = true;
          const retryDate = new Date(Date.now() + 2_000).toUTCString();
          const err = new Error("Rate limited");
          err.status = 429;
          err.headers = { "Retry-After": retryDate };
          throw err;
        }
        return transcribeCalls === 2
          ? "Buffered PCM segment after failover."
          : `New chunked frame #${transcribeCalls}.`;
      },
      onFinal: (text, at) => {
        if (!text.trim()) return;
        const lastOffset = recorded.at(-1)?.offset_ms ?? 0;
        const deltaMs = Math.max(0, (at ?? performance.now()) - startedAt);
        const nextOffset = modules.clampSegmentOffset(
          Math.max(elapsedRef, lastOffset, Math.round(deltaMs)),
        );
        elapsedRef = nextOffset;
        recorded.push({ text: text.trim(), at, offset_ms: nextOffset });
      },
      onInterim: () => {},
      onState: () => {},
      onLevel: () => {},
      onError: () => {},
      onModeChange: (state) => modeTransitions.push(state),
    },
    {
      preferredMode: "live",
      maxProbes: 0,
      chunkOptions: {
        maxRetries: 2,
        retryBaseDelayMs: 100,
        retryMaxDelayMs: 500,
        retryAfterMaxMs: 10_000,
        random: () => 0,
        sleep: (ms, signal) => {
          retrySleeps.push(ms);
          if (signal.aborted) return Promise.resolve();
          return new Promise((resolve) => {
            const onAbort = () => {
              clearTimeout(timer);
              resolve();
            };
            const timer = setTimeout(() => {
              signal.removeEventListener("abort", onAbort);
              resolve();
            }, ms);
            signal.addEventListener("abort", onAbort, { once: true });
          });
        },
      },
    },
  );

  try {
    await controller.start();
    await clock.flushMicrotasks(12);

    // 1. Live mode utterance before failover
    await clock.advance(2_000);
    fake.emitFrame(0.35, 4096);
    fake.activeSocket().receive({
      serverContent: {
        inputTranscription: { text: "Live segment before failover." },
      },
    });
    await clock.flushMicrotasks(12);
    assert.equal(recorded.length, 1);
    assert.equal(recorded[0].text, "Live segment before failover.");
    assert.ok(
      recorded[0].offset_ms >= 1_500 && recorded[0].offset_ms <= 2_500,
      `Live offset should track monotonic elapsed (~2s), got ${recorded[0].offset_ms}`,
    );

    // 2. Jump wall clock +3 hours forward, drop Live connection, and buffer >80 PCM frames to trigger failover
    clock.jumpClock(3 * 3_600_000);
    networkDown = true;
    fake.activeSocket().close();
    for (let f = 0; f < 85; f++) {
      await clock.advance(128);
      fake.emitFrame(0.3, 4096);
    }
    await clock.flushMicrotasks(16);
    assert.equal(
      controller.isFallbackActive,
      true,
      "Controller must fail over to chunked mode on the same recorder",
    );

    // Advance past the 2s HTTP-date Retry-After backoff so the buffered PCM chunk finishes transcribing
    await clock.advance(2_500);
    await clock.flushMicrotasks(16);
    assert.ok(
      retrySleeps.length >= 1 && retrySleeps[0] >= 1_500 && retrySleeps[0] <= 2_500,
      `Retry-After HTTP-date must use wall-clock Date.now() (~2000ms), got ${JSON.stringify(retrySleeps)}`,
    );
    assert.ok(
      recorded.some((r) => r.text === "Buffered PCM segment after failover."),
      "Buffered PCM from Live reconnect window must be transcribed after failover",
    );

    // 3. Jump wall clock -5 hours backward on the same recorder, then emit fresh chunked speech frames
    clock.jumpClock(-5 * 3_600_000);
    await clock.advance(3_000);
    for (let f = 0; f < 20; f++) {
      await clock.advance(128);
      fake.emitFrame(0.3, 4096);
    }
    for (let s = 0; s < 6; s++) {
      await clock.advance(128);
      fake.emitFrame(0.0001, 4096);
    }
    await clock.advance(500);
    await clock.flushMicrotasks(16);

    const stopping = controller.stop();
    await clock.advance(1_000);
    await stopping;

    assert.ok(
      recorded.length >= 3,
      `Expected at least 3 segments across Live -> buffered PCM -> new chunked frames, got ${recorded.length}`,
    );
    assert.ok(
      recorded.some((r) => r.text.startsWith("New chunked frame #")),
      "New frames captured after failover and clock jump must transcribe",
    );

    const totalMonotonicMs = performance.now() - startedAt;
    for (let i = 0; i < recorded.length; i++) {
      const seg = recorded[i];
      assert.ok(
        seg.offset_ms < MAX_SEGMENT_OFFSET_MS,
        `Segment ${i} offset_ms=${seg.offset_ms} must not hit 86,400,000ms ceiling`,
      );
      assert.ok(
        seg.offset_ms <= totalMonotonicMs + 500,
        `Segment ${i} offset_ms=${seg.offset_ms} must stay within monotonic elapsed ${totalMonotonicMs}ms`,
      );
      if (i > 0) {
        assert.ok(
          seg.offset_ms >= recorded[i - 1].offset_ms,
          `Segment offsets must remain continuous/non-decreasing (${recorded[i - 1].offset_ms} -> ${seg.offset_ms})`,
        );
      }
    }
    assert.ok(
      modeTransitions.some((m) => m.activeMode === "chunks" && m.fallbackActive),
      "Mode transition to automatic chunked fallback must be recorded",
    );
  } finally {
    await controller.cleanup();
    fake.restore();
    clock.restore();
  }
});
