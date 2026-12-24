import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import ts from "typescript";

const asModule = (code) =>
  "data:text/javascript;base64," + Buffer.from(code).toString("base64");

async function compileTs(relativePath) {
  const source = await readFile(new URL(relativePath, import.meta.url), "utf8");
  return ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ES2022,
    },
  }).outputText;
}

const micUrl = asModule(await compileTs("../lib/mic-capture.ts"));
const providerUsageUrl = asModule(await compileTs("../lib/provider-usage.ts"));
const geminiLiveCode = (await compileTs("../lib/gemini-live.ts"))
  .replace('from "./mic-capture"', "from " + JSON.stringify(micUrl))
  .replace(
    'from "./provider-usage"',
    "from " + JSON.stringify(providerUsageUrl),
  );
const geminiLiveUrl = asModule(geminiLiveCode);
const { GeminiLive, mergeIncremental } = await import(geminiLiveUrl);

const tick = () => new Promise((r) => setImmediate(r));

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function setupBrowserEnv(options = {}) {
  const {
    closeDelayMs = 0,
    autoSetupComplete = true,
    onGetUserMedia,
  } = options;

  let activeMics = 0;
  let maxConcurrentMics = 0;
  let getUserMediaCalls = 0;
  const tracks = [];
  const audios = [];
  const captures = [];
  const sockets = [];

  class FakeAudioContext {
    constructor() {
      this.state = "running";
      this.sampleRate = 16000;
      this.destination = {};
      this.audioWorklet = { addModule: async () => {} };
      this.closeCalls = 0;
      audios.push(this);
    }
    createMediaStreamSource() {
      return { connect() {} };
    }
    createGain() {
      return { gain: { value: 0 }, connect() {} };
    }
    async resume() {}
    async close() {
      this.closeCalls++;
      if (closeDelayMs > 0) {
        await new Promise((r) => setTimeout(r, closeDelayMs));
      }
      this.state = "closed";
    }
  }

  class FakeAudioWorkletNode {
    constructor() {
      this.port = { postMessage() {}, onmessage: null };
      captures.push(this);
    }
    connect() {}
    disconnect() {}
  }

  class FakeWebSocket {
    static OPEN = 1;
    constructor(url) {
      this.url = url;
      this.readyState = 1;
      this.sent = [];
      this.closed = false;
      sockets.push(this);
      queueMicrotask(() => this.onopen?.());
    }
    send(data) {
      const parsed = JSON.parse(data);
      this.sent.push(parsed);
      if (parsed.setup && autoSetupComplete) {
        queueMicrotask(() =>
          this.onmessage?.({ data: JSON.stringify({ setupComplete: {} }) }),
        );
      }
    }
    close() {
      this.closed = true;
      this.readyState = 3;
      this.onclose?.();
    }
    emitMessage(data) {
      this.onmessage?.({
        data: typeof data === "string" ? data : JSON.stringify(data),
      });
    }
  }

  const originals = {
    AudioContext: globalThis.AudioContext,
    AudioWorkletNode: globalThis.AudioWorkletNode,
    WebSocket: globalThis.WebSocket,
    navigator: Object.getOwnPropertyDescriptor(globalThis, "navigator"),
  };

  Object.assign(globalThis, {
    AudioContext: FakeAudioContext,
    AudioWorkletNode: FakeAudioWorkletNode,
    WebSocket: FakeWebSocket,
  });
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      mediaDevices: {
        getUserMedia: async () => {
          getUserMediaCalls++;
          if (onGetUserMedia) {
            await onGetUserMedia(getUserMediaCalls);
          }
          activeMics++;
          if (activeMics > maxConcurrentMics) maxConcurrentMics = activeMics;
          const track = {
            stopped: false,
            onended: null,
            stop() {
              if (!this.stopped) {
                this.stopped = true;
                activeMics = Math.max(0, activeMics - 1);
              }
            },
          };
          tracks.push(track);
          return {
            getTracks: () => [track],
            getAudioTracks: () => [track],
          };
        },
        enumerateDevices: async () => [],
      },
    },
  });

  return {
    tracks,
    audios,
    captures,
    sockets,
    get activeMics() {
      return activeMics;
    },
    get maxConcurrentMics() {
      return maxConcurrentMics;
    },
    get getUserMediaCalls() {
      return getUserMediaCalls;
    },
    restore() {
      Object.assign(globalThis, {
        AudioContext: originals.AudioContext,
        AudioWorkletNode: originals.AudioWorkletNode,
        WebSocket: originals.WebSocket,
      });
      if (originals.navigator) {
        Object.defineProperty(globalThis, "navigator", originals.navigator);
      } else {
        delete globalThis.navigator;
      }
    },
  };
}

test("Slow 12-second token and WebSocket setup completes before mic capture starts without buffer overflow", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const env = setupBrowserEnv({ autoSetupComplete: false });
  const states = [];
  const errors = [];

  const live = new GeminiLive({
    token: async () => {
      await new Promise((r) => setTimeout(r, 12000));
      return {
        token: "slow-token",
        model: "gemini-3.5-transcribe-live",
        config: {},
      };
    },
    onFinal() {},
    onInterim() {},
    onState: (s) => states.push(s),
    onLevel() {},
    onError: (e) => errors.push(e),
  });

  try {
    const startPromise = live.start();
    assert.deepEqual(states, ["connecting"]);
    assert.equal(env.getUserMediaCalls, 0);
    await tick();

    // Advance 12s for slow /api/gemini/token
    t.mock.timers.tick(12000);
    await tick();

    // WebSocket is now open waiting for setupComplete; mic must still not have started.
    assert.equal(env.sockets.length, 1);
    assert.equal(env.getUserMediaCalls, 0);

    // Advance 12s for slow WebSocket setupComplete (within 15s WS timeout, > 10.24s audio buffer cap)
    t.mock.timers.tick(12000);
    await tick();
    assert.equal(env.getUserMediaCalls, 0);
    assert.deepEqual(errors, []);

    env.sockets[0].emitMessage({ setupComplete: {} });
    await startPromise;

    assert.equal(env.getUserMediaCalls, 1);
    assert.deepEqual(states, ["connecting", "live"]);
    assert.deepEqual(errors, []);

    // Verify audio frames stream immediately after start() resolves.
    env.captures[0].port.onmessage({
      data: { buffer: new ArrayBuffer(4096), rate: 16000, level: 0.05 },
    });
    assert.equal(
      env.sockets[0].sent.at(-1).realtimeInput.audio.mimeType,
      "audio/pcm;rate=16000",
    );
  } finally {
    await live.cleanup();
    env.restore();
  }
});

test("Post-connect reconnect buffers >80 frames in ring buffer, and aborts in-flight token fetch while preserving the real error on terminal failure", async () => {
  const env = setupBrowserEnv();
  const states = [];
  const errors = [];
  const tokenSignals = [];
  let tokenAttempt = 0;

  const live = new GeminiLive({
    token: async (signal) => {
      tokenSignals.push(signal);
      tokenAttempt++;
      if (tokenAttempt === 1) {
        return {
          token: "initial-token",
          model: "gemini-3.5-transcribe-live",
          config: {},
        };
      }
      // Hang during reconnect token fetch
      return new Promise(() => {});
    },
    onFinal() {},
    onInterim() {},
    onState: (s) => states.push(s),
    onLevel() {},
    onError: (e) => errors.push(e),
  });

  try {
    await live.start();
    assert.equal(states.at(-1), "live");

    // Simulate unexpected disconnect -> triggers reconnect()
    env.sockets[0].close();
    await tick();
    assert.equal(states.at(-1), "reconnecting");
    assert.equal(tokenSignals.length, 2);
    assert.equal(tokenSignals[1]?.aborted, false);

    // Emit 81 frames while reconnecting: 60s ring buffer absorbs them without aborting.
    for (let i = 0; i < 81; i++) {
      env.captures[0].port.onmessage({
        data: { buffer: new ArrayBuffer(4096), rate: 16000, level: 0.05 },
      });
    }
    await tick();

    assert.equal(tokenSignals[1]?.aborted, false);
    assert.deepEqual(errors, []);
    assert.equal(states.at(-1), "reconnecting");
    assert.equal(env.tracks[0].stopped, false);

    // Terminal failure during the in-flight reconnect token fetch aborts the signal and preserves the real error.
    env.tracks[0].onended?.();
    await tick();

    assert.equal(tokenSignals[1]?.aborted, true);
    assert.deepEqual(errors, ["麦克风已断开，请重新选择设备。"]);
    assert.equal(states.at(-1), "stopped");
    assert.equal(env.tracks[0].stopped, true);
  } finally {
    await live.cleanup();
    env.restore();
  }
});

test("fail() during WebSocket setup or slow token() preserves the real error and settles start() promptly", async () => {
  const env = setupBrowserEnv({ autoSetupComplete: false });
  const errors = [];

  // Case 1: Malformed WebSocket message triggers fail() during setup (before setupComplete)
  const liveWsFail = new GeminiLive({
    token: async () => ({
      token: "ws-fail-token",
      model: "gemini-3.5-transcribe-live",
      config: {},
    }),
    onFinal() {},
    onInterim() {},
    onState() {},
    onLevel() {},
    onError: (e) => errors.push(e),
  });

  try {
    const startPromise = liveWsFail.start();
    await tick();
    assert.equal(env.sockets.length, 1);

    env.sockets[0].emitMessage("not-valid-json{{{");
    await assert.rejects(
      startPromise,
      /Gemini 返回了无法解析的数据，已停止采集。/,
    );
    assert.deepEqual(errors, ["Gemini 返回了无法解析的数据，已停止采集。"]);
  } finally {
    await liveWsFail.cleanup();
  }

  // Case 2: cleanup(reason) / fail() during a slow token() aborts AbortSignal and settles start() promptly
  const tokenErrors = [];
  let capturedSignal;
  const liveTokenAbort = new GeminiLive({
    token: (signal) => {
      capturedSignal = signal;
      // Intentionally ignore signal to ensure GeminiLive's abortable promise wrapper still settles start()
      return new Promise(() => {});
    },
    onFinal() {},
    onInterim() {},
    onState() {},
    onLevel() {},
    onError: (e) => tokenErrors.push(e),
  });

  try {
    const startedAt = Date.now();
    const startPromise = liveTokenAbort.start();
    await tick();
    assert.ok(capturedSignal instanceof AbortSignal);
    assert.equal(capturedSignal.aborted, false);

    // Trigger internal fail() during slow token()
    liveTokenAbort.fail("自定义令牌失败原因");
    await assert.rejects(startPromise, /自定义令牌失败原因/);
    assert.equal(capturedSignal.aborted, true);
    assert.deepEqual(tokenErrors, ["自定义令牌失败原因"]);
    assert.ok(Date.now() - startedAt < 500);
  } finally {
    await liveTokenAbort.cleanup();
    env.restore();
  }
});

test("GeminiLive.stop() and cleanup() are single-flight across concurrent callers", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const env = setupBrowserEnv({ closeDelayMs: 120 });

  const live = new GeminiLive({
    token: async () => ({
      token: "stop-test-token",
      model: "gemini-3.5-transcribe-live",
      config: {},
    }),
    onFinal() {},
    onInterim() {},
    onState() {},
    onLevel() {},
    onError() {},
  });

  try {
    await live.start();

    let stop1Done = false;
    let stop2Done = false;
    const stop1 = live.stop().then(() => {
      stop1Done = true;
    });
    const stop2 = live.stop().then(() => {
      stop2Done = true;
    });

    // Advance 80ms for mic.flush()
    t.mock.timers.tick(80);
    await tick();
    // Advance 1000ms (< 1500ms audioStreamEnd flush) -> neither stop() may settle early
    t.mock.timers.tick(1000);
    await tick();
    assert.equal(stop1Done, false);
    assert.equal(stop2Done, false);

    // Finish remaining 500ms of audioStreamEnd flush + 120ms AudioContext.close()
    t.mock.timers.tick(500);
    await tick();
    assert.equal(stop1Done, false);
    assert.equal(stop2Done, false);

    t.mock.timers.tick(120);
    await Promise.all([stop1, stop2]);
    assert.equal(stop1Done, true);
    assert.equal(stop2Done, true);

    const streamEndCount = env.sockets[0].sent.filter(
      (m) => m.realtimeInput?.audioStreamEnd,
    ).length;
    assert.equal(streamEndCount, 1);
    assert.equal(env.audios[0].closeCalls, 1);
  } finally {
    await live.cleanup();
    env.restore();
  }
});

// --- useClassroom hook test harness ---
async function mountUseClassroom({
  apiImpl,
  reauthImpl = async () => ({ ok: true, method: "silent" }),
  onRetryPendingNotes,
  geminiLiveModuleUrl = geminiLiveUrl,
  geminiChunksModuleUrl,
  readFullClassroomImpl,
  refreshClassroomIfStaleImpl,
  downloadClassroomImpl,
  downloadImpl,
  refreshImpl,
  flushSegmentBatchImpl,
  enablePollingControl = false,
  useRealNotesAutosave = false,
}) {
  const stateSlots = [];
  const refSlots = [];
  const memoSlots = [];
  const effectSlots = [];
  let stateIdx = 0;
  let refIdx = 0;
  let memoIdx = 0;
  let effectIdx = 0;
  let mounted = true;
  let latestHook = null;

  const reactStubUrl = asModule(`
    let runtime;
    export function __setRuntime(r) { runtime = r; }
    export function useState(init) { return runtime.useState(init); }
    export function useRef(init) { return runtime.useRef(init); }
    export function useEffect(fn, deps) { return runtime.useEffect(fn, deps); }
    export function useCallback(fn, deps) { return runtime.useCallback(fn, deps); }
    export function useMemo(fn, deps) { return runtime.useMemo(fn, deps); }
    export function useSyncExternalStore(sub, getSnap) {
      const [, setTick] = runtime.useState(0);
      runtime.useEffect(() => sub(() => setTick((t) => t + 1)), [sub]);
      return getSnap();
    }
  `);

  const clientStubUrl = asModule(`
    let apiFn;
    let readFullFn;
    let downloadFn;
    let refreshFn;
    export function __setApi(fn) { apiFn = fn; }
    export function __setReadFull(fn) { readFullFn = fn; }
    export function __setDownload(fn) { downloadFn = fn; }
    export function __setRefresh(fn) { refreshFn = fn; }
    export class ApiError extends Error {
      constructor(status, message, meta) {
        super(message);
        this.status = status;
        if (meta && typeof meta === "object" && typeof meta.code === "string" && meta.code.trim()) {
          this.code = meta.code.trim();
        }
      }
    }
    export function api(path, options) { return apiFn(path, options); }
    export function downloadClassroom(data, options) {
      if (downloadFn) return downloadFn(data, options);
    }
    export function downloadGroupedClassroomBackup() {}
    export function computeResumeBase(segments, elapsedMs, fresh) {
      const last = segments.length ? segments[segments.length - 1].offset_ms : undefined;
      return fresh || last === undefined ? 0 : Math.max(last + 1000, elapsedMs);
    }
    export async function refreshClassroomIfStale(args) {
      if (refreshFn) return refreshFn(args);
      const { classroom, segments, analyses } = args;
      return { changed: false, segmentsReloaded: false, classroom, segments, analyses };
    }
    export async function readFullClassroom(id, signal) {
      if (readFullFn) return readFullFn(id, signal);
      return { classroom: null, segments: [], analyses: [], nextCursor: null };
    }
    export const AUTH_ERROR_CODES = new Set([
      "LOCAL_SESSION_EXPIRED",
      "UNAUTHORIZED",
      "AUTH_REQUIRED",
      "SESSION_EXPIRED",
    ]);
    export function isAuthRecoveryError(error) {
      if (!error) return false;
      if (error.status === 401) return true;
      if (error.code && AUTH_ERROR_CODES.has(error.code)) return true;
      return false;
    }
    export function toRecoveryError(error, fallback = "操作未完成，请重试。") {
      if (error && typeof error === "object") {
        return {
          message: typeof error.message === "string" && error.message ? error.message : fallback,
          status: typeof error.status === "number" ? error.status : undefined,
          code: typeof error.code === "string" && error.code.trim() ? error.code.trim() : undefined,
        };
      }
      return { message: typeof error === "string" && error ? error : fallback };
    }
  `);

  const notesStubUrl = asModule(`
    import { useState } from ${JSON.stringify(reactStubUrl)};
    let onRetryPending = null;
    export function __setOnRetryPending(fn) { onRetryPending = fn; }
    const noop = () => {};
    const asyncTrue = async () => true;
    const returnFalse = () => false;
    const retryPending = async () => {
      onRetryPending?.();
      return true;
    };
    let setDraftRef = noop;
    const setDraft = (next) => setDraftRef(next);
    export function useNotesAutosave() {
      const [draft, setDraftState] = useState("");
      setDraftRef = setDraftState;
      return {
        draft,
        dirty: draft.length > 0,
        saveState: "saved",
        localDraftState: "idle",
        error: "",
        errorInfo: null,
        conflict: false,
        setDraft,
        saveNow: asyncTrue,
        flush: asyncTrue,
        discard: noop,
        loadClassroom: noop,
        syncFromServer: noop,
        hasPendingWork: returnFalse,
        retryPending,
      };
    }
  `);

  const pollingStubUrl = asModule(`
    let activePoll = null;
    const controlled = ${JSON.stringify(Boolean(enablePollingControl))};
    export function analysesChanged(prev, next) {
      if (prev.length !== next.length) return true;
      return prev.some((a, i) => a.id !== next[i]?.id || a.title !== next[i]?.title || a.content !== next[i]?.content);
    }
    export function buildClassroomPollPath(id) { return "/api/classrooms/" + id; }
    export function hasNewerRevision(known, next) {
      if (!controlled) return false;
      return typeof next === "number" && next > (known ?? 0);
    }
    export function isClassroomPollUnchanged(data) {
      if (!controlled) return true;
      return Boolean(data?.unchanged);
    }
    export function startClassroomPolling({ poll }) {
      activePoll = poll;
      return () => {
        if (activePoll === poll) activePoll = null;
      };
    }
    export async function __triggerPoll() {
      if (!activePoll) return;
      await activePoll(new AbortController().signal);
    }
  `);

  const chunksStubUrl =
    geminiChunksModuleUrl ??
    asModule(`
    export class GeminiChunks {
      async start() {}
      async stop() {}
      async cleanup() {}
    }
  `);

  const prefsStubUrl = asModule(`
    export function clearConnectionSettings() {}
    export function readConnectionSettings(_storage, init) { return init; }
    export function saveConnectionSettings() {}
    export function translationKeys() { return []; }
  `);

  const keyPoolStubUrl = asModule(`
    export class TranslationKeyPool {
      constructor() {}
      dispose() {}
    }
  `);

  const translationClientStubUrl = asModule(`
    export async function translationApi() { return {}; }
  `);

  const saveQueueStubUrl = asModule(`
    let flushImpl = null;
    export function __setFlushImpl(fn) { flushImpl = fn; }
    export function clampSegmentOffset(ms) { return Math.max(0, Math.min(86400000, Math.floor(ms))); }
    export async function drainSaves(getQueue, flushFn) {
      if (getQueue && flushFn && getQueue().size > 0) await flushFn();
      return true;
    }
    export async function flushSegmentBatch(opts) {
      if (flushImpl) return flushImpl(opts);
      if (opts?.queue && opts?.onAck) {
        for (const item of [...opts.queue.values()]) {
          await opts.onAck(item);
        }
      }
      return { ok: true, pauseSync: false, quarantinedCount: 0 };
    }
    export function normalizeSegmentForSave(s) { return s; }
  `);

  const segmentJournalStubUrl = asModule(`
    export function journalKey(classroomId, segmentId) { return classroomId + ":" + segmentId; }
    export function collectRefinedSegmentIds(segments) {
      const refined = new Set();
      for (const row of segments) {
        const ids = row.translation_group;
        if (ids?.length) {
          refined.add(row.id);
          if (row.chinese && ids[0] === row.id) {
            for (const id of ids) refined.add(id);
          }
        }
      }
      return refined;
    }
    export function findSupersededPendingEntries(serverSegments, pendingEntries) {
      const refined = collectRefinedSegmentIds(serverSegments);
      return pendingEntries.filter((entry) => !entry.segment.translation_group?.length && refined.has(entry.segment.id));
    }
    export function mergePendingSegments(serverSegments) { return serverSegments; }
    export function filterQuarantinedForClassroom(quarantined, classroomId) {
      return quarantined.filter((item) => item.classroomId === classroomId);
    }
    export function groupOrphanedQuarantined(quarantined, activeClassroomId, targetClassroomId) {
      const filtered = targetClassroomId
        ? quarantined.filter((item) => item.classroomId === targetClassroomId)
        : activeClassroomId
          ? quarantined.filter((item) => item.classroomId !== activeClassroomId && item.status === 404)
          : [...quarantined];
      const byClassroom = new Map();
      for (const item of filtered) {
        const list = byClassroom.get(item.classroomId);
        if (list) list.push(item);
        else byClassroom.set(item.classroomId, [item]);
      }
      return [...byClassroom.entries()].map(([classroomId, items]) => ({ classroomId, items }));
    }
    export function createSegmentJournal() {
      return {
        async putPending() {},
        async ackPending() {},
        async listAllPending() { return []; },
        async listPendingForClassroom() { return []; },
        async putQuarantined() {},
        async deleteQuarantined() {},
        async listAllQuarantined() { return []; },
        async listQuarantinedForClassroom() { return []; },
        close() {},
      };
    }
  `);

  const translationConfigStubUrl = asModule(`
    export const DEEPSEEK_URL = "https://api.deepseek.com";
    export function translationStageOptions(stage, thinking = false, thinkingControl = false) {
      return { thinking: stage === "refine" ? thinking : false, thinkingControl };
    }
  `);

  const semanticStubUrl = asModule(`
    export function displaySegments(s) { return s; }
    export function applyReloadTranslationErrors(s) {
      return s.map((row) => ({ ...row, translationError: !row.chinese }));
    }
  `);

  const fastTranslationStubUrl = asModule(`
    export class FastTranslator {
      append() {}
      resume() {}
      async finish() {}
      dispose() {}
      has() { return false; }
      retryRefinement() {}
    }
    export function applyRefinement(s) { return s; }
    export function snapshotMatches() { return true; }
  `);

  const typesStubUrl = asModule(`
    export const LIVE_MODEL = "gemini-3.5-transcribe-live";
    export const TRANSLATION_MODEL = "deepseek-chat";
  `);

  const failoverStubUrl = asModule(
    (await compileTs("../lib/gemini-failover.ts"))
      .replace('from "./gemini-chunks"', `from ${JSON.stringify(chunksStubUrl)}`)
      .replace(
        'from "./gemini-live"',
        `from ${JSON.stringify(geminiLiveModuleUrl)}`,
      )
      .replace('from "./mic-capture"', `from ${JSON.stringify(micUrl)}`),
  );

  const localJournalStubUrl = asModule(`
    export const localJournal = {
      subscribe: () => () => {},
      getStorageState: () => "unknown",
      awaitPendingWrites: async () => {},
    };
  `);

  const segmentSyncStubUrl = asModule(`
    export function splitFinalizedUtterance(text, offsetMs) {
      const trimmed = text.trim();
      if (!trimmed) return [];
      return [{ id: crypto.randomUUID(), offset_ms: offsetMs, english: trimmed, chinese: "" }];
    }
  `);

  const reauthStubUrl = asModule(`
    let reauthFn = async () => ({ ok: true, method: "silent" });
    export function __setReauth(fn) { reauthFn = fn; }
    export function reauthenticateInline(returnTo) { return reauthFn(returnTo); }
  `);

  let resolvedNotesHookUrl = notesStubUrl;
  if (useRealNotesAutosave) {
    const notesCoreUrl = asModule(
      (await compileTs("../lib/notes-autosave.ts")).replaceAll(
        'from "./classroom-client"',
        `from ${JSON.stringify(clientStubUrl)}`,
      ),
    );
    resolvedNotesHookUrl = asModule(`
      import { useEffect, useState, useCallback } from ${JSON.stringify(reactStubUrl)};
      import { api } from ${JSON.stringify(clientStubUrl)};
      import { NotesAutosaveController } from ${JSON.stringify(notesCoreUrl)};
      export function __setOnRetryPending() {}
      export function useNotesAutosave(options = {}) {
        const { debounceMs = 800, onSaved, onConflictLoaded } = options;
        const [controller] = useState(
          () =>
            new NotesAutosaveController({
              debounceMs,
              patchNotes: (id, notes, revision) =>
                api("/api/classrooms/" + encodeURIComponent(id), {
                  method: "PATCH",
                  body: JSON.stringify({ notes, revision }),
                }),
              fetchLatest: (id) =>
                api("/api/classrooms/" + encodeURIComponent(id) + "?segments=0"),
            }),
        );
        useEffect(() => {
          controller.setCallbacks({ onSaved, onConflictLoaded });
        }, [controller, onSaved, onConflictLoaded]);
        const [, setVersion] = useState(0);
        useEffect(() => controller.subscribe(() => setVersion((v) => v + 1)), [controller]);
        const snap = controller.getSnapshot();
        return {
          ...snap,
          setDraft: useCallback((next) => controller.setDraft(next), [controller]),
          saveNow: useCallback(() => controller.saveNow(), [controller]),
          flush: useCallback(() => controller.flush(), [controller]),
          discard: useCallback(() => controller.discard(), [controller]),
          loadClassroom: useCallback((cls) => controller.loadClassroom(cls), [controller]),
          flushAndLoadClassroom: useCallback((cls) => controller.flushAndLoadClassroom(cls), [controller]),
          syncFromServer: useCallback((cls) => controller.syncFromServer(cls), [controller]),
          hasPendingWork: useCallback(() => controller.hasPendingWork(), [controller]),
          retryPending: useCallback(() => controller.retryPending(), [controller]),
        };
      }
    `);
  }

  const syncScopeUrl = asModule(await compileTs("../lib/sync-scope.ts"));
  const exportRecoveryStubUrl = asModule(
    (await compileTs("../lib/export-recovery.ts")).replace(
      'from "./classroom-client"',
      `from ${JSON.stringify(clientStubUrl)}`,
    ),
  );
  let hookCode = await compileTs("../hooks/use-classroom.ts");
  const replacements = [
    ['from "react"', `from ${JSON.stringify(reactStubUrl)}`],
    ['from "@/lib/classroom-client"', `from ${JSON.stringify(clientStubUrl)}`],
    ['from "@/lib/export-recovery"', `from ${JSON.stringify(exportRecoveryStubUrl)}`],
    ['from "@/hooks/use-notes-autosave"', `from ${JSON.stringify(resolvedNotesHookUrl)}`],
    ['from "@/lib/local-journal"', `from ${JSON.stringify(localJournalStubUrl)}`],
    ['from "@/lib/segment-sync"', `from ${JSON.stringify(segmentSyncStubUrl)}`],
    ['from "@/lib/reauth"', `from ${JSON.stringify(reauthStubUrl)}`],
    ['from "@/lib/classroom-polling"', `from ${JSON.stringify(pollingStubUrl)}`],
    ['from "@/lib/gemini-failover"', `from ${JSON.stringify(failoverStubUrl)}`],
    ['from "@/lib/gemini-live"', `from ${JSON.stringify(geminiLiveModuleUrl)}`],
    ['from "@/lib/gemini-chunks"', `from ${JSON.stringify(chunksStubUrl)}`],
    ['from "@/lib/mic-capture"', `from ${JSON.stringify(micUrl)}`],
    [
      'from "@/lib/connection-preferences"',
      `from ${JSON.stringify(prefsStubUrl)}`,
    ],
    [
      'from "@/lib/translation-key-pool"',
      `from ${JSON.stringify(keyPoolStubUrl)}`,
    ],
    [
      'from "@/lib/translation-client"',
      `from ${JSON.stringify(translationClientStubUrl)}`,
    ],
    ['from "@/lib/save-queue"', `from ${JSON.stringify(saveQueueStubUrl)}`],
    [
      'from "@/lib/segment-journal"',
      `from ${JSON.stringify(segmentJournalStubUrl)}`,
    ],
    ['from "@/lib/sync-scope"', `from ${JSON.stringify(syncScopeUrl)}`],
    [
      'from "@/lib/translation-config"',
      `from ${JSON.stringify(translationConfigStubUrl)}`,
    ],
    [
      'from "@/lib/semantic-translation"',
      `from ${JSON.stringify(semanticStubUrl)}`,
    ],
    [
      'from "@/lib/fast-translation"',
      `from ${JSON.stringify(fastTranslationStubUrl)}`,
    ],
    ['from "@/lib/classroom-types"', `from ${JSON.stringify(typesStubUrl)}`],
  ];
  for (const [from, to] of replacements) {
    hookCode = hookCode.replaceAll(from, to);
  }

  const reactMod = await import(reactStubUrl);
  const clientMod = await import(clientStubUrl);
  const notesMod = await import(notesStubUrl);
  const reauthMod = await import(reauthStubUrl);
  const pollingMod = await import(pollingStubUrl);
  clientMod.__setApi(apiImpl);
  if (readFullClassroomImpl) clientMod.__setReadFull(readFullClassroomImpl);
  const resolvedRefresh = refreshClassroomIfStaleImpl ?? refreshImpl;
  const resolvedDownload = downloadClassroomImpl ?? downloadImpl;
  if (resolvedRefresh) clientMod.__setRefresh(resolvedRefresh);
  if (resolvedDownload) clientMod.__setDownload(resolvedDownload);
  if (flushSegmentBatchImpl) {
    const saveQueueMod = await import(saveQueueStubUrl);
    saveQueueMod.__setFlushImpl(flushSegmentBatchImpl);
  }
  notesMod.__setOnRetryPending(onRetryPendingNotes ?? null);
  reauthMod.__setReauth(reauthImpl);

  const origWindow = globalThis.window;
  const origLocalStorage = globalThis.localStorage;
  const origLocation = globalThis.location;
  const origQueueMicrotask = globalThis.queueMicrotask;
  globalThis.window = {
    addEventListener() {},
    removeEventListener() {},
  };
  globalThis.localStorage = {
    getItem: () => null,
    setItem() {},
    removeItem() {},
  };
  globalThis.location = {
    href: "http://localhost:3000/",
    pathname: "/",
    search: "",
  };

  const { useClassroom: runClassroomHook } = await import(asModule(hookCode));

  let renderScheduled = false;
  function depsChanged(prev, next) {
    if (!prev || !next || prev.length !== next.length) return true;
    return prev.some((v, i) => !Object.is(v, next[i]));
  }

  function render() {
    if (!mounted) return;
    renderScheduled = false;
    stateIdx = 0;
    refIdx = 0;
    memoIdx = 0;
    effectIdx = 0;
    latestHook = runClassroomHook();
    for (const slot of effectSlots) {
      if (slot.pending) {
        slot.pending = false;
        slot.cleanup?.();
        slot.cleanup = slot.fn() ?? undefined;
      }
    }
  }

  function scheduleRender() {
    if (!mounted || renderScheduled) return;
    renderScheduled = true;
    // Render synchronously-enough via microtask so state updates are visible after await
    queueMicrotask(() => {
      if (renderScheduled && mounted) render();
    });
  }

  reactMod.__setRuntime({
    useState(init) {
      const i = stateIdx++;
      if (!(i in stateSlots)) {
        stateSlots[i] = typeof init === "function" ? init() : init;
      }
      const setState = (next) => {
        if (!mounted) return;
        const val = typeof next === "function" ? next(stateSlots[i]) : next;
        if (!Object.is(stateSlots[i], val)) {
          stateSlots[i] = val;
          scheduleRender();
        }
      };
      return [stateSlots[i], setState];
    },
    useRef(init) {
      const i = refIdx++;
      if (!(i in refSlots)) refSlots[i] = { current: init };
      return refSlots[i];
    },
    useCallback(fn, deps) {
      const i = memoIdx++;
      if (!memoSlots[i] || depsChanged(memoSlots[i].deps, deps)) {
        memoSlots[i] = { value: fn, deps };
      }
      return memoSlots[i].value;
    },
    useMemo(fn, deps) {
      const i = memoIdx++;
      if (!memoSlots[i] || depsChanged(memoSlots[i].deps, deps)) {
        memoSlots[i] = { value: fn(), deps };
      }
      return memoSlots[i].value;
    },
    useEffect(fn, deps) {
      const i = effectIdx++;
      const prev = effectSlots[i];
      if (!prev || depsChanged(prev.deps, deps)) {
        effectSlots[i] = {
          fn,
          deps,
          cleanup: prev?.cleanup,
          pending: true,
        };
      }
    },
  });

  render();
  // Wait for initial /api/classrooms load to clear initial busy state
  await tick();
  await tick();
  if (renderScheduled) render();

  return {
    get current() {
      if (renderScheduled) render();
      return latestHook;
    },
    flushRender() {
      if (renderScheduled) render();
    },
    async triggerPoll() {
      await pollingMod.__triggerPoll();
      if (renderScheduled) render();
    },
    unmount() {
      mounted = false;
      for (const slot of effectSlots) {
        slot.cleanup?.();
        slot.cleanup = undefined;
      }
      globalThis.window = origWindow;
      globalThis.localStorage = origLocalStorage;
      globalThis.location = origLocation;
      globalThis.queueMicrotask = origQueueMicrotask;
    },
  };
}

test("useClassroom cancelConnect keeps busy=true during 120ms AudioContext.close and prevents concurrent microphones", async () => {
  let secondMicStarted = false;
  const micGate = deferred();
  const env = setupBrowserEnv({
    closeDelayMs: 120,
    onGetUserMedia: async (call) => {
      if (call === 1) {
        // Hold first start() in connecting state after mic stream is acquired?
        // Actually AudioContext is created right after getUserMedia resolves;
        // we release micGate only after AudioContext is created or hold resume.
      } else {
        secondMicStarted = true;
      }
    },
  });

  // Make AudioContext.resume() pause on first session so status stays "connecting"
  // while an AudioContext exists and takes 120ms to close!
  const OrigAudioContext = globalThis.AudioContext;
  let resumeCount = 0;
  globalThis.AudioContext = class extends OrigAudioContext {
    async resume() {
      resumeCount++;
      if (resumeCount === 1) {
        await micGate.promise;
      }
    }
  };

  const mounted = await mountUseClassroom({
    apiImpl: async (path, options) => {
      if (path === "/api/classrooms" && options?.method === "POST") {
        return {
          id: "cls-1",
          title: "Test",
          created_at: "2026-01-01T00:00:00.000Z",
          notes: "",
          revision: 1,
        };
      }
      if (path === "/api/classrooms") return { classrooms: [] };
      if (path === "/api/gemini/token") {
        return {
          token: "tok-1",
          model: "gemini-3.5-transcribe-live",
          config: {},
        };
      }
      return {};
    },
  });

  try {
    assert.equal(mounted.current.busy, false);
    assert.equal(mounted.current.status, "idle");

    const start1 = mounted.current.start();
    await tick();
    await tick();
    mounted.flushRender();

    assert.equal(mounted.current.status, "connecting");
    assert.equal(mounted.current.busy, true);
    assert.equal(env.activeMics, 1);

    // Call cancelConnect() while AudioContext.close() will take 120ms
    const cancelPromise = mounted.current.cancelConnect();
    await tick();
    mounted.flushRender();

    // Must STILL be busy=true while cleanup (120ms close) is in progress!
    assert.equal(mounted.current.busy, true);

    // Attempt an overlapping start() immediately -> must be ignored!
    await mounted.current.start();
    assert.equal(secondMicStarted, false);
    assert.equal(env.maxConcurrentMics, 1);

    // Release resume gate and wait for 120ms close to settle
    micGate.resolve();
    await Promise.all([cancelPromise, start1]);
    mounted.flushRender();

    assert.equal(mounted.current.busy, false);
    assert.equal(mounted.current.status, "idle");
    assert.equal(env.activeMics, 0);
    assert.equal(env.maxConcurrentMics, 1);
  } finally {
    micGate.resolve();
    mounted.unmount();
    env.restore();
  }
});

test("useClassroom double stop() during 1500ms flush awaits the same promise and unlocks UI only after cleanup", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const env = setupBrowserEnv({ closeDelayMs: 50 });

  const mounted = await mountUseClassroom({
    apiImpl: async (path, options) => {
      if (path === "/api/classrooms" && options?.method === "POST") {
        return {
          id: "cls-2",
          title: "Test 2",
          created_at: "2026-01-01T00:00:00.000Z",
          notes: "",
          revision: 1,
        };
      }
      if (path === "/api/classrooms") return { classrooms: [] };
      if (path === "/api/gemini/token") {
        return {
          token: "tok-2",
          model: "gemini-3.5-transcribe-live",
          config: {},
        };
      }
      return {};
    },
  });

  try {
    await mounted.current.start();
    mounted.flushRender();
    assert.equal(mounted.current.status, "live");

    let firstSettled = false;
    let secondSettled = false;
    const stop1 = mounted.current.stop();
    const stop2 = mounted.current.stop();
    stop1.then(() => {
      firstSettled = true;
    });
    stop2.then(() => {
      secondSettled = true;
    });
    mounted.flushRender();

    assert.equal(mounted.current.status, "stopping");

    // Advance past 80ms mic.flush() + 1000ms (< 1500ms audioStreamEnd flush)
    t.mock.timers.tick(80);
    await tick();
    t.mock.timers.tick(1000);
    await tick();
    mounted.flushRender();

    assert.equal(firstSettled, false);
    assert.equal(secondSettled, false);
    assert.equal(mounted.current.status, "stopping");

    // Complete 1500ms flush + 50ms AudioContext.close()
    t.mock.timers.tick(500);
    await tick();
    t.mock.timers.tick(50);
    await Promise.all([stop1, stop2]);
    mounted.flushRender();

    assert.equal(firstSettled, true);
    assert.equal(secondSettled, true);
    assert.equal(mounted.current.status, "idle");
  } finally {
    mounted.unmount();
    env.restore();
  }
});

test("useClassroom unmount while newClassroom() is pending never invokes live.start(), and stale callbacks are ignored", async () => {
  // Subtest 1: Unmount during pending newClassroom()
  const createGate = deferred();
  let tokenCalls = 0;
  const env = setupBrowserEnv();

  const mounted1 = await mountUseClassroom({
    apiImpl: async (path, options) => {
      if (path === "/api/classrooms" && options?.method === "POST") {
        return createGate.promise;
      }
      if (path === "/api/classrooms") return { classrooms: [] };
      if (path === "/api/gemini/token") {
        tokenCalls++;
        return {
          token: "should-not-happen",
          model: "gemini-3.5-transcribe-live",
          config: {},
        };
      }
      return {};
    },
  });

  try {
    const startPromise = mounted1.current.start();
    await tick();
    // Unmount before newClassroom() resolves
    mounted1.unmount();

    createGate.resolve({
      id: "cls-unmounted",
      title: "Unmounted",
      created_at: "2026-01-01T00:00:00.000Z",
      notes: "",
      revision: 1,
    });
    await startPromise;

    assert.equal(tokenCalls, 0);
    assert.equal(env.sockets.length, 0);
    assert.equal(env.getUserMediaCalls, 0);
  } finally {
    env.restore();
  }

  // Subtest 2: Stale recorder callbacks after a new run are ignored, and onError is not overwritten by cancellation
  const env2 = setupBrowserEnv();
  const mockLiveUrl = asModule(`
    export const instances = [];
    export class GeminiLive {
      constructor(callbacks) {
        this.callbacks = callbacks;
        instances.push(this);
      }
      async start() {
        this.callbacks.onState("connecting");
        if (instances.length === 1) {
          this.callbacks.onError("真实的连接失败消息");
          throw new Error("连接已取消。");
        }
        this.callbacks.onState("live");
      }
      getActiveDeviceId() {
        return "";
      }
      async stop() {
        this.callbacks.onState("stopped");
      }
      async cleanup() {
        this.callbacks.onState("stopped");
      }
    }
  `);
  const mockLiveMod = await import(mockLiveUrl);

  const mounted2 = await mountUseClassroom({
    geminiLiveModuleUrl: mockLiveUrl,
    apiImpl: async (path, options) => {
      if (path === "/api/classrooms" && options?.method === "POST") {
        return {
          id: "cls-stale",
          title: "Stale Test",
          created_at: "2026-01-01T00:00:00.000Z",
          notes: "",
          revision: 1,
        };
      }
      if (path === "/api/classrooms") return { classrooms: [] };
      return {};
    },
  });

  try {
    // Run 1: onError reports real error, then start() throws "连接已取消。"
    await mounted2.current.start();
    mounted2.flushRender();
    assert.equal(mounted2.current.error, "真实的连接失败消息");
    assert.equal(mounted2.current.busy, false);
    assert.equal(mounted2.current.status, "idle");

    // Run 2: starts cleanly
    await mounted2.current.start();
    mounted2.flushRender();
    assert.equal(mounted2.current.status, "live");
    assert.equal(mounted2.current.error, "");

    // Fire stale callbacks from Run 1 -> all must be ignored!
    const stale = mockLiveMod.instances[0].callbacks;
    stale.onFinal("Stale transcript sentence");
    stale.onInterim("Stale interim");
    stale.onLevel(0.9);
    stale.onError("Stale error");
    mounted2.flushRender();

    assert.equal(mounted2.current.segments.length, 0);
    assert.equal(mounted2.current.interim, "");
    assert.equal(mounted2.current.getLevel(), 0);
    assert.equal(mounted2.current.error, "");
  } finally {
    mounted2.unmount();
    env2.restore();
  }
});

test("useClassroom reauthenticate preserves structured auth state after popup-blocked failure and retries inline while keeping draft", async () => {
  const clientSource = await compileTs("../lib/classroom-client.ts");
  const typesSource = await compileTs("../lib/classroom-types.ts");
  const pollingSource = await compileTs("../lib/classroom-polling.ts");
  const semanticSource = await compileTs("../lib/semantic-translation.ts");
  const realClientMod = await import(
    asModule(
      clientSource
        .replaceAll('from "./classroom-types"', `from ${JSON.stringify(asModule(typesSource))}`)
        .replaceAll('from "./classroom-polling"', `from ${JSON.stringify(asModule(pollingSource))}`)
        .replaceAll('from "./semantic-translation"', `from ${JSON.stringify(asModule(semanticSource))}`),
    )
  );
  const { isAuthRecoveryError } = realClientMod;

  let loadCalls = 0;
  let reauthCalls = 0;
  let retryPendingCalls = 0;
  const popupBlockedMessage =
    "浏览器拦截了登录弹窗。请允许弹窗后重试，当前页面内容不会被清除。";

  const mounted = await mountUseClassroom({
    onRetryPendingNotes: () => {
      retryPendingCalls++;
    },
    apiImpl: async (path) => {
      if (path === "/api/classrooms") {
        loadCalls++;
        if (loadCalls === 1) {
          const err = new Error("请先打开本地课堂。");
          err.status = 401;
          err.code = "LOCAL_SESSION_EXPIRED";
          throw err;
        }
        return {
          classrooms: [
            {
              id: "cls-recovered",
              title: "微积分第 3 讲",
              created_at: "2026-01-01T00:00:00.000Z",
              notes: "",
              revision: 1,
            },
          ],
        };
      }
      return {};
    },
    reauthImpl: async () => {
      reauthCalls++;
      if (reauthCalls === 1) {
        return { ok: false, message: popupBlockedMessage };
      }
      return { ok: true, method: "popup" };
    },
  });

  try {
    // Initial 401 load populates structured errorInfo
    assert.equal(mounted.current.errorInfo?.status, 401);
    assert.equal(mounted.current.errorInfo?.code, "LOCAL_SESSION_EXPIRED");
    assert.equal(isAuthRecoveryError(mounted.current.errorInfo), true);

    // User edits a local notes draft before reauthenticating
    mounted.current.setNotes("待保存的课堂草稿：拉格朗日中值定理");
    mounted.flushRender();
    assert.equal(mounted.current.notes, "待保存的课堂草稿：拉格朗日中值定理");

    // First reauth attempt is blocked by popup blocker -> structured auth state MUST remain intact
    const firstResult = await mounted.current.reauthenticate();
    mounted.flushRender();
    assert.equal(firstResult, false);
    assert.equal(mounted.current.errorInfo?.message, popupBlockedMessage);
    assert.equal(mounted.current.errorInfo?.status, 401);
    assert.equal(mounted.current.errorInfo?.code, "LOCAL_SESSION_EXPIRED");
    assert.equal(isAuthRecoveryError(mounted.current.errorInfo), true);
    assert.equal(mounted.current.notes, "待保存的课堂草稿：拉格朗日中值定理");

    // Second inline retry succeeds -> error clears, classrooms reload, pending notes retry, draft preserved
    const secondResult = await mounted.current.reauthenticate();
    mounted.flushRender();
    assert.equal(secondResult, true);
    assert.equal(mounted.current.errorInfo, null);
    assert.equal(mounted.current.error, "");
    assert.equal(mounted.current.classrooms.length, 1);
    assert.equal(mounted.current.classrooms[0].id, "cls-recovered");
    assert.equal(retryPendingCalls, 1);
    assert.equal(mounted.current.notes, "待保存的课堂草稿：拉格朗日中值定理");
  } finally {
    mounted.unmount();
  }
});

test("useClassroom isIdleForSegmentSync blocks segment reload during connecting, failover, and stopping", async () => {
  const env = setupBrowserEnv();
  const tokenGate = deferred();
  const stopGate = deferred();
  let readFullCalls = 0;
  let serverSegmentsRevision = 2;

  const mockChunksUrl = asModule(`
    export const instances = [];
    export class GeminiChunks {
      constructor(callbacks) {
        this.callbacks = callbacks;
        instances.push(this);
      }
      async start() {
        this.callbacks.onState("live");
      }
      async startWithMic() {
        this.callbacks.onState("live");
      }
      getActiveDeviceId() {
        return "";
      }
      async stop() {
        await globalThis.__testStopGate.promise;
        this.callbacks.onState("stopped");
      }
      async cleanup() {
        this.callbacks.onState("stopped");
      }
    }
  `);
  globalThis.__testStopGate = stopGate;
  const mockChunksMod = await import(mockChunksUrl);

  const classroomBase = {
    id: "cls-sync-guard",
    title: "Sync Guard",
    created_at: "2026-01-01T00:00:00.000Z",
    notes: "",
    revision: 1,
    segments_revision: 1,
  };

  const mounted = await mountUseClassroom({
    geminiChunksModuleUrl: mockChunksUrl,
    enablePollingControl: true,
    readFullClassroomImpl: async () => {
      readFullCalls++;
      return {
        classroom: {
          ...classroomBase,
          segments_revision: serverSegmentsRevision,
        },
        segments: [
          {
            id: "server-seg",
            english: "Server synced segment",
            chinese: "",
            offset_ms: 500,
          },
        ],
        analyses: [],
        nextCursor: null,
      };
    },
    apiImpl: async (path, options) => {
      if (path === "/api/classrooms" && options?.method === "POST") {
        return classroomBase;
      }
      if (path === "/api/classrooms") return { classrooms: [] };
      if (path === "/api/gemini/token") {
        return tokenGate.promise;
      }
      if (path === "/api/classrooms/cls-sync-guard") {
        return {
          classroom: {
            ...classroomBase,
            segments_revision: serverSegmentsRevision,
          },
          analyses: [],
        };
      }
      return {};
    },
  });

  try {
    // 1. Connecting: token fetch is in flight -> polling must NOT reload segments.
    const startPromise = mounted.current.start();
    await tick();
    await tick();
    mounted.flushRender();
    assert.equal(mounted.current.status, "connecting");

    await mounted.triggerPoll();
    assert.equal(readFullCalls, 0);

    // 2. Failover: Live token returns retryable 503 -> GeminiFailoverController switches to chunked mode.
    tokenGate.reject(new Error("503 Service Unavailable"));
    await startPromise;
    mounted.flushRender();

    assert.equal(mounted.current.status, "live");
    assert.equal(mounted.current.activeMode, "chunks");
    assert.equal(mounted.current.fallbackActive, true);
    assert.equal(mounted.current.failoverProbeState, "probing");
    assert.equal(
      mounted.current.error,
      "",
      "automatic failover must not populate RecoveryBanner error state",
    );
    assert.equal(mounted.current.captureAlert?.kind, "fallback");
    assert.equal(mounted.current.captureAlert?.source, "live-failover");
    assert.equal(typeof mounted.current.retryLiveNow, "function");
    assert.equal(mockChunksMod.instances.length, 1);

    // Emit a local segment while in automatic fallback mode, then poll -> must NOT reload or overwrite.
    mockChunksMod.instances[0].callbacks.onFinal("Local fallback utterance");
    mounted.flushRender();
    assert.deepEqual(
      mounted.current.segments.map((s) => s.english),
      ["Local fallback utterance"],
    );

    await mounted.triggerPoll();
    assert.equal(readFullCalls, 0);
    assert.deepEqual(
      mounted.current.segments.map((s) => s.english),
      ["Local fallback utterance"],
    );

    // 3. Stopping: stop() is in flight -> polling must NOT reload or overwrite.
    const stopPromise = mounted.current.stop();
    mounted.flushRender();
    assert.equal(mounted.current.status, "stopping");

    await mounted.triggerPoll();
    assert.equal(readFullCalls, 0);
    assert.deepEqual(
      mounted.current.segments.map((s) => s.english),
      ["Local fallback utterance"],
    );

    // 4. Idle: finish stopping -> polling can now reload segments when revision advances.
    stopGate.resolve();
    await stopPromise;
    mounted.flushRender();
    assert.equal(mounted.current.status, "idle");

    await mounted.triggerPoll();
    assert.equal(readFullCalls, 1);
    assert.deepEqual(
      mounted.current.segments.map((s) => s.english),
      ["Server synced segment"],
    );
  } finally {
    tokenGate.resolve({
      token: "unused",
      model: "gemini-3.5-transcribe-live",
      config: {},
    });
    stopGate.resolve();
    delete globalThis.__testStopGate;
    mounted.unmount();
    env.restore();
  }
});

test("useClassroom stays in idle and ignores late live events after an internal stopped clears recorder.current", async () => {
  const env = setupBrowserEnv();
  const mockChunksUrl = asModule(`
    export const instances = [];
    export class GeminiChunks {
      constructor(callbacks) {
        this.callbacks = callbacks;
        instances.push(this);
      }
      async start() {
        this.callbacks.onState("live");
      }
      async startWithMic() {
        this.callbacks.onState("live");
      }
      isCaptureActive() {
        return true;
      }
      getActiveDeviceId() {
        return "";
      }
      async stop() {
        this.callbacks.onState("stopped");
      }
      async cleanup() {
        this.callbacks.onState("stopped");
      }
    }
  `);
  const mockChunksMod = await import(mockChunksUrl);
  const classroomBase = {
    id: "cls-late-live-guard",
    title: "Late Live Guard",
    created_at: "2026-01-01T00:00:00.000Z",
    notes: "",
    revision: 1,
    segments_revision: 1,
  };

  const mounted = await mountUseClassroom({
    geminiChunksModuleUrl: mockChunksUrl,
    apiImpl: async (path, options) => {
      if (path === "/api/classrooms" && options?.method === "POST") {
        return classroomBase;
      }
      if (path === "/api/classrooms") return { classrooms: [] };
      if (path === "/api/gemini/token") {
        const err = new Error("503 Service Unavailable");
        err.status = 503;
        throw err;
      }
      return {};
    },
  });

  try {
    await mounted.current.start();
    mounted.flushRender();
    assert.equal(mounted.current.status, "live");
    assert.equal(mounted.current.fallbackActive, true);
    assert.equal(mockChunksMod.instances.length, 1);

    // Internal chunked stop emits "stopped" and clears recorder.current.
    mockChunksMod.instances[0].callbacks.onState("stopped");
    mounted.flushRender();
    assert.equal(mounted.current.status, "idle");
    assert.equal(mounted.current.fallbackActive, false);

    // Even if a stale callback attempts to emit "live" after "stopped", status must stay "idle".
    mockChunksMod.instances[0].callbacks.onState("live");
    mounted.flushRender();
    assert.equal(
      mounted.current.status,
      "idle",
      "useClassroom must ignore late live events after stopped",
    );
    assert.equal(mounted.current.fallbackActive, false);
  } finally {
    mounted.unmount();
    env.restore();
  }
});

test("Live view rename preserves local segments_revision for polling and coordinates pending notes, intentional clears, and 409 retries", async () => {
  const env = setupBrowserEnv();
  const requests = [];
  let serverClassroom = {
    id: "cls-live-rename",
    title: "Original Live Title",
    created_at: "2026-01-01T00:00:00.000Z",
    notes: "Initial live notes",
    revision: 1,
    segments_revision: 1,
  };
  let serverSegments = [
    { id: "seg-1", english: "First line", chinese: "第一行", offset_ms: 1000 },
  ];
  let readFullCalls = 0;

  const mounted = await mountUseClassroom({
    enablePollingControl: true,
    useRealNotesAutosave: true,
    readFullClassroomImpl: async () => {
      readFullCalls++;
      return {
        classroom: { ...serverClassroom },
        segments: [...serverSegments],
        analyses: [],
        nextCursor: null,
      };
    },
    apiImpl: async (path, options) => {
      const method = options?.method ?? "GET";
      const body = options?.body ? JSON.parse(options.body) : undefined;
      requests.push({ method, path, body });

      if (path === "/api/classrooms" && method === "GET") {
        return { classrooms: [{ ...serverClassroom }] };
      }
      if (path === "/api/classrooms/cls-live-rename" && method === "PATCH") {
        if (body.revision !== serverClassroom.revision) {
          const err = new Error("Conflict");
          err.status = 409;
          throw err;
        }
        serverClassroom = {
          ...serverClassroom,
          notes: body.notes,
          revision: serverClassroom.revision + 1,
        };
        return { ...serverClassroom };
      }
      if (path === "/api/classrooms/cls-live-rename" && method === "PUT") {
        if (body.revision !== serverClassroom.revision) {
          const err = new Error("Conflict");
          err.status = 409;
          throw err;
        }
        serverClassroom = {
          ...serverClassroom,
          title: body.title,
          revision: serverClassroom.revision + 1,
        };
        return { ...serverClassroom };
      }
      if (
        path === "/api/classrooms/cls-live-rename?segments=0" &&
        method === "GET"
      ) {
        return {
          classroom: { ...serverClassroom },
          segments: [],
          analyses: [],
          nextCursor: null,
        };
      }
      if (path === "/api/classrooms/cls-live-rename" && method === "GET") {
        return {
          classroom: { ...serverClassroom },
          analyses: [],
        };
      }
      return {};
    },
  });

  try {
    // Load the classroom at revision 1, segments_revision 1.
    await mounted.current.loadClassroom("cls-live-rename");
    mounted.flushRender();
    assert.equal(mounted.current.current.revision, 1);
    assert.equal(mounted.current.current.segments_revision, 1);
    assert.equal(mounted.current.notes, "Initial live notes");

    // 1. Another tab appends a segment (server segments_revision -> 3), while we edit notes during debounce and rename.
    serverClassroom = { ...serverClassroom, segments_revision: 3 };
    serverSegments = [
      ...serverSegments,
      { id: "seg-2", english: "Appended from other tab", chinese: "另一标签页追加", offset_ms: 2000 },
    ];

    mounted.current.setNotes("Draft typed during debounce");
    mounted.flushRender();
    assert.equal(mounted.current.dirty, true);

    // Coordinate rename: prepareRename flushes pending notes (rev 1 -> 2), then PUT uses rev 2 -> 3.
    const preparedRev = await mounted.current.prepareRename();
    assert.equal(preparedRev, 2);
    const putUpdated = {
      ...serverClassroom,
      title: "Renamed Live Title",
      revision: 3,
      segments_revision: 3,
    };
    serverClassroom = putUpdated;
    mounted.current.applyRenamedClassroom(putUpdated);
    mounted.flushRender();

    assert.equal(mounted.current.current.title, "Renamed Live Title");
    assert.equal(mounted.current.current.revision, 3);
    // CRITICAL: local segments_revision must stay 1 until segments actually refresh!
    assert.equal(mounted.current.current.segments_revision, 1);
    assert.equal(mounted.current.notes, "Draft typed during debounce");
    assert.equal(mounted.current.notesConflict, false);

    // Polling must now detect segments_revision 3 > local 1 and reload the unseen segment!
    const prevReadFullCalls = readFullCalls;
    await mounted.triggerPoll();
    mounted.flushRender();
    assert.equal(readFullCalls, prevReadFullCalls + 1);
    assert.equal(mounted.current.segments.length, 2);
    assert.equal(mounted.current.segments[1].english, "Appended from other tab");
    assert.equal(mounted.current.current.segments_revision, 3);

    // 2. Intentional clear during debounce + rename must preserve empty notes (never undo the clear).
    mounted.current.setNotes("");
    mounted.flushRender();
    assert.equal(mounted.current.notes, "");
    assert.equal(mounted.current.dirty, true);

    const preparedAfterClear = await mounted.current.prepareRename();
    assert.equal(preparedAfterClear, 4);
    serverClassroom = {
      ...serverClassroom,
      title: "Cleared Notes Live Title",
      revision: 5,
      segments_revision: 5, // Simulate another tab appending again
    };
    serverSegments = [
      ...serverSegments,
      { id: "seg-3", english: "Third segment", chinese: "第三段", offset_ms: 3000 },
    ];
    mounted.current.applyRenamedClassroom({ ...serverClassroom });
    mounted.flushRender();

    assert.equal(mounted.current.notes, "");
    assert.equal(mounted.current.dirty, false);
    assert.equal(mounted.current.notesConflict, false);
    // Local loaded segments_revision remains 3 until segments refresh.
    assert.equal(mounted.current.current.segments_revision, 3);

    // 3. Simulate a 409 refresh (?segments=0) while local notes are dirty:
    //    syncFromServer must advance revision without discarding draft, and segments_revision stays 3.
    mounted.current.setNotes("Draft during 409 retry");
    mounted.flushRender();
    serverClassroom = {
      ...serverClassroom,
      title: "Other Tab Title",
      revision: 6,
      segments_revision: 5,
    };
    // 409 refresh applies serverClassroom (notes still "", same as savedNotes).
    mounted.current.applyRenamedClassroom({ ...serverClassroom });
    mounted.flushRender();
    assert.equal(mounted.current.notes, "Draft during 409 retry");
    assert.equal(mounted.current.current.segments_revision, 3);

    // Flushing notes now uses revision 6 (no 409 conflict, no draft duplication).
    assert.equal(await mounted.current.flushNotes(), true);
    mounted.flushRender();
    assert.equal(mounted.current.notes, "Draft during 409 retry");
    assert.equal(mounted.current.notesConflict, false);
    assert.equal(mounted.current.current.revision, 7);

    // Polling still reloads segment 3 because segments_revision stayed 3.
    await mounted.triggerPoll();
    mounted.flushRender();
    assert.equal(mounted.current.segments.length, 3);
    assert.equal(mounted.current.current.segments_revision, 5);
  } finally {
    mounted.unmount();
    env.restore();
  }
});

test("mergeIncremental replaces revised clauses while preserving delta-streamed repeated words and parallel clauses", () => {
  // Revised dosage clause with punctuation/suffix edit replaces prior clause cleanly.
  assert.equal(
    mergeIncremental("Do not exceed 0.25.", "Do not exceed 0.25 mg."),
    "Do not exceed 0.25 mg.",
  );
  assert.equal(
    mergeIncremental("Do not exceed 0.25 grams.", "Do not exceed 0.25 mg."),
    "Do not exceed 0.25 mg.",
  );
  assert.equal(
    mergeIncremental("Give 50 milliliters.", "Give 50 ml."),
    "Give 50 ml.",
  );
  assert.equal(
    mergeIncremental("We need 5 liters.", "We need 50 liters."),
    "We need 50 liters.",
  );
  assert.equal(
    mergeIncremental("Do not exceed 0.25mg.", "Do not exceed 0.25 mg."),
    "Do not exceed 0.25 mg.",
  );
  assert.equal(
    mergeIncremental("We use gradient descent to", "We use gradient descent."),
    "We use gradient descent.",
  );
  // Stale shorter exact word-boundary prefix keeps the longer cumulative text (including completed sentences).
  assert.equal(
    mergeIncremental("Hello world today", "Hello world"),
    "Hello world today",
  );
  assert.equal(
    mergeIncremental("Hello world today.", "Hello world"),
    "Hello world today.",
  );
  // Single-word cumulative growth and punctuation revision replace cleanly.
  assert.equal(mergeIncremental("Hello", "Hello world"), "Hello world");
  assert.equal(mergeIncremental("Hello", "Hello."), "Hello.");

  // Incoming deltas with leading whitespace must always append rather than overwrite.
  assert.equal(
    mergeIncremental("We need oxygen.", " We need water."),
    "We need oxygen. We need water.",
  );
  assert.equal(
    mergeIncremental("very", " very important."),
    "very very important.",
  );
  assert.equal(
    mergeIncremental("This is a test.", " This is a drill."),
    "This is a test. This is a drill.",
  );

  // Completed sentences followed by substantially divergent clauses append regardless of shared prefix length.
  assert.equal(
    mergeIncremental("We need oxygen.", "We need water."),
    "We need oxygen. We need water.",
  );
  assert.equal(
    mergeIncremental(
      "We need more oxygen in the operating room.",
      "We need more water in the recovery area.",
    ),
    "We need more oxygen in the operating room. We need more water in the recovery area.",
  );
  assert.equal(
    mergeIncremental(
      "In the first experiment we observed rapid cooling.",
      "In the first experiment we measured high pressure.",
    ),
    "In the first experiment we observed rapid cooling. In the first experiment we measured high pressure.",
  );

  // Identical short delta repeats append cleanly instead of being dropped.
  const step1 = mergeIncremental("", "very");
  const step2 = mergeIncremental(step1, "very");
  const step3 = mergeIncremental(step2, "important.");
  assert.equal(step3, "very very important.");
  assert.equal(mergeIncremental("This is very", "very"), "This is very very");

  // Early-word negation and contraction revisions replace prior clause without duplication.
  assert.equal(
    mergeIncremental("Do exceed 0.25 mg.", "Do not exceed 0.25 mg."),
    "Do not exceed 0.25 mg.",
  );
  assert.equal(
    mergeIncremental("Do not exceed 0.25 mg.", "Do exceed 0.25 mg."),
    "Do exceed 0.25 mg.",
  );
  assert.equal(
    mergeIncremental("Don't exceed 0.25 mg.", "Do not exceed 0.25 mg."),
    "Do not exceed 0.25 mg.",
  );
  assert.equal(
    mergeIncremental("Do not exceed 0.25 mg.", "Don't exceed 0.25 mg."),
    "Don't exceed 0.25 mg.",
  );
  assert.equal(
    mergeIncremental("We won't exceed 0.25 mg.", "We will not exceed 0.25 mg."),
    "We will not exceed 0.25 mg.",
  );
  assert.equal(
    mergeIncremental("It is true.", "It is not true."),
    "It is not true.",
  );
  assert.equal(
    mergeIncremental("It is not true.", "It is true."),
    "It is true.",
  );

  // Distinct sentences with low prefix overlap (including Object.prototype property names)
  // must preserve both sentences rather than throwing or dropping the first sentence.
  assert.equal(
    mergeIncremental("The constructor is called.", "The method is called."),
    "The constructor is called. The method is called.",
  );
  assert.equal(
    mergeIncremental("The toString is called.", "The valueOf is called."),
    "The toString is called. The valueOf is called.",
  );
  assert.equal(
    mergeIncremental(
      "Oxygen is essential for life.",
      "Water is essential for life.",
    ),
    "Oxygen is essential for life. Water is essential for life.",
  );
  assert.equal(
    mergeIncremental(
      "The first sample is ready.",
      "The second sample is ready.",
    ),
    "The first sample is ready. The second sample is ready.",
  );

  // Split decimal, contraction apostrophe, and hyphenated deltas join without stray spaces.
  assert.equal(
    mergeIncremental("Do not exceed 0.", "25 mg."),
    "Do not exceed 0.25 mg.",
  );
  assert.equal(mergeIncremental("don'", "t"), "don't");
  assert.equal(mergeIncremental("state-", "of-the-art"), "state-of-the-art");
  // Non-decimal sentence-ending period before a number still keeps a space.
  assert.equal(
    mergeIncremental("First sentence.", "25 students arrived."),
    "First sentence. 25 students arrived.",
  );
});

test("GeminiLive merges revised clauses, preserves delta clauses and repetitions across finished:false -> finished:true, and promotes interim-only turns", async () => {
  const env = setupBrowserEnv();
  const finals = [];
  const interims = [];
  const live = new GeminiLive({
    token: async () => ({
      token: "live-boundary-token",
      model: "gemini-3.5-transcribe-live",
      config: {},
    }),
    onFinal: (text) => finals.push(text),
    onInterim: (text) => interims.push(text),
    onState() {},
    onLevel() {},
    onError(e) {
      throw new Error(e);
    },
  });

  try {
    await live.start();
    const ws = env.sockets[0];

    // 1. Revised cumulative dosage clause replaces without duplication.
    ws.emitMessage({
      serverContent: {
        inputTranscription: { text: "Do not exceed 0.25.", finished: false },
      },
    });
    ws.emitMessage({
      serverContent: {
        inputTranscription: { text: "Do not exceed 0.25 mg.", finished: true },
      },
    });
    await tick();
    assert.deepEqual(finals, ["Do not exceed 0.25 mg."]);

    // 2. Delta-streamed parallel clauses with shared prefix preserve both clauses (finished:false -> finished:true).
    ws.emitMessage({
      serverContent: {
        inputTranscription: { text: "We need oxygen.", finished: false },
      },
    });
    ws.emitMessage({
      serverContent: {
        inputTranscription: { text: " We need water.", finished: true },
      },
    });
    await tick();
    assert.deepEqual(finals, [
      "Do not exceed 0.25 mg.",
      "We need oxygen. We need water.",
    ]);

    // 3. Delta-streamed repeated emphasis word with leading whitespace preserves repetition (finished:false -> finished:true).
    ws.emitMessage({
      serverContent: {
        inputTranscription: { text: "very", finished: false },
      },
    });
    ws.emitMessage({
      serverContent: {
        inputTranscription: { text: " very important.", finished: true },
      },
    });
    await tick();
    assert.deepEqual(finals, [
      "Do not exceed 0.25 mg.",
      "We need oxygen. We need water.",
      "very very important.",
    ]);

    // 4. Delta-streamed repeated words without leading whitespace remain intact.
    ws.emitMessage({
      serverContent: {
        inputTranscription: { text: "very", finished: false },
      },
    });
    ws.emitMessage({
      serverContent: {
        inputTranscription: { text: "very", finished: false },
      },
    });
    ws.emitMessage({
      serverContent: {
        inputTranscription: { text: "important.", finished: true },
      },
    });
    await tick();
    assert.deepEqual(finals, [
      "Do not exceed 0.25 mg.",
      "We need oxygen. We need water.",
      "very very important.",
      "very very important.",
    ]);

    // 5. Interim-only utterance promoted on turnComplete without inputTranscription.
    ws.emitMessage({
      serverContent: {
        interimInputTranscription: { text: "Quick note." },
      },
    });
    await tick();
    assert.equal(interims.at(-1), "Quick note.");
    ws.emitMessage({
      serverContent: {
        turnComplete: true,
      },
    });
    await tick();
    assert.deepEqual(finals, [
      "Do not exceed 0.25 mg.",
      "We need oxygen. We need water.",
      "very very important.",
      "very very important.",
      "Quick note.",
    ]);
    assert.equal(interims.at(-1), "");

    // 6. Interim-only utterance promoted on empty inputTranscription with finished: true.
    ws.emitMessage({
      serverContent: {
        interimInputTranscription: { text: "Short confirmation." },
      },
    });
    ws.emitMessage({
      serverContent: {
        inputTranscription: { text: "", finished: true },
      },
    });
    await tick();
    assert.deepEqual(finals, [
      "Do not exceed 0.25 mg.",
      "We need oxygen. We need water.",
      "very very important.",
      "very very important.",
      "Quick note.",
      "Short confirmation.",
    ]);
    assert.equal(interims.at(-1), "");

    // 7. Distinct completed clauses with >= 3 shared opener words keep both clauses.
    ws.emitMessage({
      serverContent: {
        inputTranscription: {
          text: "We need more oxygen in the operating room.",
          finished: false,
        },
      },
    });
    ws.emitMessage({
      serverContent: {
        inputTranscription: {
          text: "We need more water in the recovery area.",
          finished: true,
        },
      },
    });
    await tick();
    assert.equal(
      finals.at(-1),
      "We need more oxygen in the operating room. We need more water in the recovery area.",
    );

    // 8. Stale shorter boundary prefix after a completed sentence does not duplicate.
    ws.emitMessage({
      serverContent: {
        inputTranscription: { text: "Hello world today.", finished: false },
      },
    });
    ws.emitMessage({
      serverContent: {
        inputTranscription: { text: "Hello world", finished: true },
      },
    });
    await tick();
    assert.equal(finals.at(-1), "Hello world today.");

    // 9. Unfinished-clause correction replaces cleanly.
    ws.emitMessage({
      serverContent: {
        inputTranscription: {
          text: "We use gradient descent to",
          finished: false,
        },
      },
    });
    ws.emitMessage({
      serverContent: {
        inputTranscription: {
          text: "We use gradient descent.",
          finished: true,
        },
      },
    });
    await tick();
    assert.equal(finals.at(-1), "We use gradient descent.");
  } finally {
    await live.cleanup();
    env.restore();
  }
});

test("GeminiLive teardown helpers clear timers, sockets, socketUsage, and transcript state consistently across tryFallback and performCleanup", async () => {
  const env = setupBrowserEnv();
  const states = [];
  const interims = [];
  const finals = [];
  const usageReports = [];
  const fallbacks = [];

  const live = new GeminiLive({
    token: async () => ({ token: "tok-teardown", model: "gemini-live-test" }),
    onInterim: (text) => interims.push(text),
    onFinal: (text) => finals.push(text),
    onError: () => {},
    onState: (s) => states.push(s),
    onLevel: () => {},
    onUsage: (report) => usageReports.push(report),
    onFallback: (payload) => {
      fallbacks.push(payload);
    },
  });

  try {
    // --- Case 1: performCleanup clears timers, sockets, socketUsage, and transcript state ---
    await live.start();
    const ws1 = env.sockets.at(-1);
    ws1.emitMessage({
      usageMetadata: { promptTokenCount: 12, totalTokenCount: 12 },
      serverContent: {
        interimInputTranscription: { text: "partial before cleanup" },
      },
    });
    await tick();

    // Seed draining socket, timers, pending abort/reject, ringBuffer, and transcript state.
    const drainingWs1 = new globalThis.WebSocket("wss://draining-1");
    let drainingTimerFired = false;
    const drainingTimer1 = setTimeout(() => {
      drainingTimerFired = true;
    }, 60_000);
    live.draining.set(drainingWs1, drainingTimer1);
    live.socketState.set(drainingWs1, {
      latestInterim: "stale",
      pendingInput: "stale",
      speechAt: 100,
    });
    live.socketUsage.set(drainingWs1, {
      model: "gemini-live-test",
      windowStart: 1,
      frames: 1,
      totals: {
        promptTokens: 5,
        completionTokens: null,
        totalTokens: 5,
        reasoningTokens: null,
        audioTokens: null,
      },
    });
    live.ringBuffer.push({
      packet: "{}",
      pcm: { bytes: new Uint8Array([1, 2]), rawLevel: 0.5, at: 10 },
    });
    live.deferredFinals.push({ text: "deferred", speechAt: 10 });
    live.pendingSpeechAt = 42;
    live.resumeHandle = "handle-1";
    live.lastFinalText = "prev final";
    live.dedupeUntil = 9999;
    live.speaking = true;
    live.silenceBytes = 128;
    live.preRoll = [{ bytes: new Uint8Array([3, 4]), rawLevel: 0.2 }];
    const abortController1 = new AbortController();
    live.tokenAbort = abortController1;
    let rejectedConnect1 = null;
    live.connectingReject = (err) => {
      rejectedConnect1 = err;
    };

    await live.cleanup("manual cleanup");

    assert.equal(drainingTimerFired, false);
    assert.equal(live.timer, undefined);
    assert.equal(live.usageTimer, undefined);
    assert.equal(abortController1.signal.aborted, true);
    assert.equal(rejectedConnect1?.message, "manual cleanup");
    assert.equal(ws1.closed, true);
    assert.equal(drainingWs1.closed, true);
    assert.equal(live.socket, undefined);
    assert.equal(live.draining.size, 0);
    assert.equal(live.ringBuffer.length, 0);
    assert.equal(live.socketState.size, 0);
    assert.equal(live.socketUsage.size, 0);
    assert.deepEqual(live.deferredFinals, []);
    assert.equal(live.pendingSpeechAt, null);
    assert.equal(live.resumeHandle, undefined);
    assert.equal(live.pendingInterim, "");
    assert.equal(live.lastFinalText, "");
    assert.equal(live.dedupeUntil, 0);
    assert.equal(live.speaking, false);
    assert.equal(live.silenceBytes, 0);
    assert.deepEqual(live.preRoll, []);
    assert.equal(usageReports.length, 2);
    assert.equal(interims.at(-1), "");
    assert.equal(states.at(-1), "stopped");
    assert.equal(env.activeMics, 0);

    // --- Case 2: tryFallback drains ringBuffer before clearing state, flushes & clears socketUsage, and detached cleanup preserves mic/state ---
    usageReports.length = 0;
    states.length = 0;
    interims.length = 0;

    await live.start();
    const ws2 = env.sockets.at(-1);
    ws2.emitMessage({
      usageMetadata: { promptTokenCount: 20, totalTokenCount: 20 },
      serverContent: {
        interimInputTranscription: { text: "partial before fallback" },
      },
    });
    await tick();

    const drainingWs2 = new globalThis.WebSocket("wss://draining-2");
    live.draining.set(
      drainingWs2,
      setTimeout(() => {}, 60_000),
    );
    const pcmFrame = { bytes: new Uint8Array([9, 8]), rawLevel: 0.7, at: 55 };
    live.ringBuffer.push({ packet: "{}", pcm: pcmFrame });
    live.deferredFinals.push({ text: "deferred-2", speechAt: 20 });
    live.pendingSpeechAt = 77;
    live.resumeHandle = "handle-2";
    live.lastFinalText = "prev final 2";
    live.dedupeUntil = 8888;
    live.speaking = true;
    live.silenceBytes = 64;
    live.preRoll = [{ bytes: new Uint8Array([5, 6]), rawLevel: 0.3 }];
    const abortController2 = new AbortController();
    live.tokenAbort = abortController2;
    let rejectedConnect2 = null;
    live.connectingReject = (err) => {
      rejectedConnect2 = err;
    };

    const extraPcm = { bytes: new Uint8Array([7, 7]), rawLevel: 0.8, at: 60 };
    const result = live.tryFallback("network degraded", undefined, extraPcm);
    assert.equal(result.triggered, true);
    await result.done;

    assert.equal(live.detached, true);
    assert.equal(live.active, false);
    assert.equal(live.ready, false);
    assert.equal(live.timer, undefined);
    assert.equal(live.usageTimer, undefined);
    assert.equal(abortController2.signal.aborted, true);
    assert.equal(rejectedConnect2?.message, "network degraded");
    assert.equal(ws2.closed, true);
    assert.equal(drainingWs2.closed, true);
    assert.equal(live.socket, undefined);
    assert.equal(live.draining.size, 0);
    assert.equal(live.ringBuffer.length, 0);
    assert.equal(live.socketState.size, 0);
    assert.equal(live.socketUsage.size, 0);
    assert.deepEqual(live.deferredFinals, []);
    assert.equal(live.pendingSpeechAt, null);
    assert.equal(live.resumeHandle, undefined);
    assert.equal(live.pendingInterim, "");
    assert.equal(live.lastFinalText, "");
    assert.equal(live.dedupeUntil, 0);
    assert.equal(live.speaking, false);
    assert.equal(live.silenceBytes, 0);
    assert.deepEqual(live.preRoll, []);
    assert.equal(usageReports.length, 1);
    assert.equal(fallbacks.length, 1);
    assert.equal(fallbacks[0].bufferedPcm.length, 2);
    assert.deepEqual(fallbacks[0].bufferedPcm[0], pcmFrame);
    assert.deepEqual(fallbacks[0].bufferedPcm[1], extraPcm);
    assert.ok(fallbacks[0].mic);
    assert.equal(env.activeMics, 1);

    // Calling cleanup() while detached must not release the handed-off mic or emit "stopped".
    const statesBeforeDetachedCleanup = [...states];
    const interimsBeforeDetachedCleanup = [...interims];
    await live.cleanup();
    assert.equal(env.activeMics, 1);
    assert.deepEqual(states, statesBeforeDetachedCleanup);
    assert.deepEqual(interims, interimsBeforeDetachedCleanup);

    // Release the handed-off mic explicitly so the test leaves no active tracks.
    await fallbacks[0].mic.release();
    assert.equal(env.activeMics, 0);
  } finally {
    await live.cleanup();
    env.restore();
  }
});

test("GeminiLive start and connectOnly reset session state consistently while differing only on ringBuffer.clear()", async () => {
  const env = setupBrowserEnv();
  const snapshots = [];
  const live = new GeminiLive({
    token: async () => {
      snapshots.push({
        terminalError: live.terminalError,
        active: live.active,
        detached: live.detached,
        stopping: live.stopping,
        stopSocketFinalized: live.stopSocketFinalized,
        socketStateSize: live.socketState.size,
        socketUsageSize: live.socketUsage.size,
        deferredFinals: [...live.deferredFinals],
        pendingInterim: live.pendingInterim,
        pendingSpeechAt: live.pendingSpeechAt,
        lastFinalText: live.lastFinalText,
        dedupeUntil: live.dedupeUntil,
        handoffInProgress: live.handoffInProgress,
        handoffOverlap: [...live.handoffOverlap],
        speaking: live.speaking,
        silenceBytes: live.silenceBytes,
        preRoll: [...live.preRoll],
        sessionReconnects: live.sessionReconnects,
        reconnectTimestamps: [...live.reconnectTimestamps],
        ringBufferLength: live.ringBuffer.length,
      });
      return { token: "tok-reset", model: "gemini-live-test" };
    },
    onInterim: () => {},
    onFinal: () => {},
    onError: () => {},
    onState: () => {},
    onLevel: () => {},
  });

  const dirtySessionState = () => {
    const staleWs = new globalThis.WebSocket("wss://stale");
    live.terminalError = "previous error";
    live.detached = true;
    live.stopping = true;
    live.stopSocketFinalized = true;
    live.socketState.set(staleWs, {
      latestInterim: "x",
      pendingInput: "y",
      speechAt: 1,
    });
    live.socketUsage.set(staleWs, {
      model: "stale",
      windowStart: 1,
      frames: 1,
      totals: {
        promptTokens: 1,
        completionTokens: null,
        totalTokens: 1,
        reasoningTokens: null,
        audioTokens: null,
      },
    });
    live.deferredFinals = [{ text: "stale", speechAt: 1 }];
    live.pendingInterim = "stale interim";
    live.pendingSpeechAt = 123;
    live.lastFinalText = "stale final";
    live.dedupeUntil = 5000;
    live.handoffInProgress = true;
    live.handoffOverlap = [{ packet: "{}" }];
    live.speaking = true;
    live.silenceBytes = 256;
    live.preRoll = [{ bytes: new Uint8Array([1, 2]), rawLevel: 0.4 }];
    live.sessionReconnects = 3;
    live.reconnectTimestamps = [10, 20, 30];
    live.ringBuffer.push({
      packet: JSON.stringify({ realtimeInput: { audio: { data: "AA==" } } }),
      pcm: { bytes: new Uint8Array([1, 2]), rawLevel: 0.5, at: 1 },
    });
  };

  const expectedResetBase = {
    terminalError: undefined,
    active: true,
    detached: false,
    stopping: false,
    stopSocketFinalized: false,
    socketStateSize: 0,
    socketUsageSize: 0,
    deferredFinals: [],
    pendingInterim: "",
    pendingSpeechAt: null,
    lastFinalText: "",
    dedupeUntil: 0,
    handoffInProgress: false,
    handoffOverlap: [],
    speaking: false,
    silenceBytes: 0,
    preRoll: [],
    sessionReconnects: 0,
    reconnectTimestamps: [],
  };

  try {
    // connectOnly clears ringBuffer alongside all session state before connecting.
    dirtySessionState();
    await live.connectOnly();
    assert.deepEqual(snapshots.at(-1), {
      ...expectedResetBase,
      ringBufferLength: 0,
    });
    // Only the newly opened socket should be tracked in socketUsage.
    assert.equal(live.socketUsage.size, 1);
    assert.ok(live.socketUsage.has(live.socket));
    // Pre-seeded ringBuffer packet must NOT have been flushed to the new socket.
    const connectOnlySocket = env.sockets.at(-1);
    assert.equal(
      connectOnlySocket.sent.some((m) => m.realtimeInput),
      false,
    );

    await live.cleanup();

    // start resets the same session state but preserves pre-existing ringBuffer entries (which flush on connect).
    dirtySessionState();
    await live.start();
    assert.deepEqual(snapshots.at(-1), {
      ...expectedResetBase,
      ringBufferLength: 1,
    });
    assert.equal(live.socketUsage.size, 1);
    assert.ok(live.socketUsage.has(live.socket));
    const startSocket = env.sockets.at(-1);
    assert.equal(
      startSocket.sent.some((m) => m.realtimeInput),
      true,
    );
  } finally {
    await live.cleanup();
    env.restore();
  }
});

test("GeminiLive.connect() rejects within connectTimeoutMs when callbacks.token never resolves and aborts the token signal", async () => {
  const env = setupBrowserEnv();
  let capturedSignal;
  const states = [];
  const live = new GeminiLive(
    {
      token: (signal) => {
        capturedSignal = signal;
        return new Promise(() => {});
      },
      onFinal() {},
      onInterim() {},
      onState: (s) => states.push(s),
      onLevel() {},
      onError() {},
    },
    { connectTimeoutMs: 40 },
  );

  try {
    const startedAt = performance.now();
    await assert.rejects(
      () => live.start(),
      (err) => err instanceof Error && /令牌获取超时/.test(err.message),
    );
    const elapsed = performance.now() - startedAt;
    assert.ok(
      elapsed < 1000,
      `expected token fetch timeout promptly, got ${elapsed}ms`,
    );
    assert.equal(
      capturedSignal?.aborted,
      true,
      "expected fetchToken timeout to abort the token AbortSignal",
    );
    assert.equal(env.sockets.length, 0, "must not open WebSocket after timeout");
    assert.equal(states.at(-1), "stopped");
  } finally {
    await live.cleanup();
    env.restore();
  }
});

test("goAway handoff aborts stalled standby token fetch within connectTimeoutMs, clears handoffInProgress, runs reconnect(), and triggers fallback", async () => {
  const env = setupBrowserEnv();
  const tokenSignals = [];
  const states = [];
  const fallbacks = [];
  let tokenCall = 0;

  const live = new GeminiLive(
    {
      token: (signal) => {
        tokenCall++;
        tokenSignals.push(signal);
        if (tokenCall === 1) {
          return Promise.resolve({
            token: "tok-primary",
            model: "gemini-3.5-transcribe-live",
            config: {},
          });
        }
        // Second (standby) and subsequent (reconnect) token calls stall indefinitely.
        return new Promise(() => {});
      },
      onFinal() {},
      onInterim() {},
      onState: (s) => states.push(s),
      onLevel() {},
      onError() {},
      onFallback: (handoff) => {
        fallbacks.push(handoff);
      },
    },
    {
      connectTimeoutMs: 35,
      reconnectBudgetMs: 180,
      reconnectBaseDelayMs: 5,
      reconnectMaxDelayMs: 10,
      handoffDrainMs: 20,
    },
  );

  try {
    await live.start();
    assert.equal(env.sockets.length, 1);
    const primary = env.sockets[0];

    // Server sends goAway -> triggers startProactiveHandoff() -> stalled tokenCall #2.
    primary.emitMessage({ goAway: { timeLeft: "5s" } });
    await tick();
    assert.equal(tokenCall, 2);
    assert.equal(live.handoffInProgress, true);

    // Primary socket drops abruptly (1006) while handoff token fetch is stalled.
    primary.readyState = 3;
    primary.onclose?.({ code: 1006 });
    await tick();
    assert.equal(states.at(-1), "reconnecting");

    // Wait for standby token timeout + reconnect attempts + fallback trigger.
    const deadline = performance.now() + 2000;
    while (fallbacks.length === 0 && performance.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }

    assert.equal(
      tokenSignals[1]?.aborted,
      true,
      "standby token signal must be aborted on connectTimeoutMs",
    );
    assert.equal(
      live.handoffInProgress,
      false,
      "handoffInProgress must be cleared after standby token timeout",
    );
    assert.ok(
      tokenCall >= 3,
      `expected reconnect() to run after handoff release, saw ${tokenCall} token calls`,
    );
    assert.equal(
      fallbacks.length,
      1,
      "expected chunked fallback after reconnect budget expires",
    );
    assert.match(fallbacks[0].reason, /令牌获取超时/);
  } finally {
    for (const h of fallbacks) {
      await h.mic?.release();
    }
    await live.cleanup();
    env.restore();
  }
});

test("abortStandby() clears handoffInProgress and starts reconnect() if active and primary socket is closed", async () => {
  const env = setupBrowserEnv();
  let tokenCall = 0;
  const standbySignals = [];
  const live = new GeminiLive(
    {
      token: (signal) => {
        tokenCall++;
        if (tokenCall === 1) {
          return Promise.resolve({
            token: "tok-1",
            model: "gemini-3.5-transcribe-live",
            config: {},
          });
        }
        if (tokenCall === 2) {
          standbySignals.push(signal);
          return new Promise(() => {});
        }
        return Promise.resolve({
          token: `tok-${tokenCall}`,
          model: "gemini-3.5-transcribe-live",
          config: {},
        });
      },
      onFinal() {},
      onInterim() {},
      onState() {},
      onLevel() {},
      onError() {},
    },
    { connectTimeoutMs: 5000, reconnectBaseDelayMs: 5, reconnectMaxDelayMs: 10 },
  );

  try {
    await live.start();
    const primary = env.sockets[0];
    primary.emitMessage({ goAway: { timeLeft: "5s" } });
    await tick();
    assert.equal(live.handoffInProgress, true);

    // Primary closes while standby is pending.
    primary.readyState = 3;
    primary.onclose?.({ code: 1006 });
    await tick();

    // Explicitly abort standby while session is still active.
    live.abortStandby();
    assert.equal(live.handoffInProgress, false);
    assert.equal(standbySignals[0]?.aborted, true);

    const deadline = performance.now() + 1000;
    while (env.sockets.length < 2 && performance.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(
      env.sockets.length,
      2,
      "expected reconnect() to open a replacement socket after abortStandby()",
    );
  } finally {
    await live.cleanup();
    env.restore();
  }
});

test("useClassroom cancels stale exports on classroom switch and unmount, and binds explicit fallback snapshots to the original classroom", async () => {
  const classroomA = {
    id: "cls-a",
    title: "Course A",
    notes: "Notes A",
    created_at: "2026-01-01T00:00:00Z",
    revision: 1,
    segments_revision: 1,
  };
  const classroomB = {
    id: "cls-b",
    title: "Course B",
    notes: "Notes B",
    created_at: "2026-01-02T00:00:00Z",
    revision: 1,
    segments_revision: 1,
  };
  const classroomC = {
    id: "cls-c",
    title: "Course C",
    notes: "",
    created_at: "2026-01-03T00:00:00Z",
    revision: 1,
    segments_revision: 0,
  };
  const dataById = {
    "cls-a": {
      classroom: classroomA,
      segments: [
        { id: "a1", offset_ms: 1000, english: "Alpha", chinese: "甲" },
      ],
      analyses: [
        {
          id: "an-a",
          classroom_id: "cls-a",
          title: "Analysis A",
          content: "Only in A",
          created_at: "2026-01-01T00:05:00Z",
        },
      ],
      nextCursor: null,
    },
    "cls-b": {
      classroom: classroomB,
      segments: [
        { id: "b1", offset_ms: 2000, english: "Beta", chinese: "乙" },
      ],
      analyses: [
        {
          id: "an-b",
          classroom_id: "cls-b",
          title: "Analysis B",
          content: "Only in B",
          created_at: "2026-01-02T00:05:00Z",
        },
      ],
      nextCursor: null,
    },
  };

  const pendingRefreshes = [];
  const downloads = [];
  const dialogPayloads = [];

  const harness = await mountUseClassroom({
    apiImpl: async (path, options) => {
      if (path === "/api/classrooms" && options?.method === "POST") {
        return classroomC;
      }
      if (path === "/api/classrooms") {
        return { classrooms: [classroomA, classroomB] };
      }
      throw new Error("unexpected api path: " + path);
    },
    readFullClassroomImpl: async (id) => {
      const found = dataById[id];
      if (!found) throw new Error("missing classroom: " + id);
      return structuredClone(found);
    },
    refreshClassroomIfStaleImpl: ({ classroom, signal }) =>
      new Promise((resolve, reject) => {
        pendingRefreshes.push({ classroomId: classroom.id, signal, resolve, reject });
      }),
    downloadClassroomImpl: (data, options) => {
      downloads.push({ data, options });
    },
  });

  try {
    await harness.current.loadClassroom("cls-a");
    await tick(2);
    assert.equal(harness.current.current?.id, "cls-a");

    // 1. Start dialog export on A, switch to B, then reject A's refresh request.
    const exportAPromise = harness.current.exportClassroom((payload) => {
      dialogPayloads.push(payload);
    });
    await tick();
    assert.equal(pendingRefreshes.length, 1);
    assert.equal(pendingRefreshes[0].classroomId, "cls-a");
    assert.equal(pendingRefreshes[0].signal?.aborted, false);

    const switched = await harness.current.loadClassroom("cls-b");
    await tick(2);
    assert.equal(switched, true);
    assert.equal(harness.current.current?.id, "cls-b");
    assert.equal(
      pendingRefreshes[0].signal?.aborted,
      true,
      "switching to B must abort A's in-flight export request",
    );

    pendingRefreshes[0].reject(new Error("network failed"));
    const staleResult = await exportAPromise;
    await tick();
    assert.equal(
      staleResult,
      null,
      "stale export for A must resolve to null instead of returning B's analyses under A's title",
    );
    assert.equal(dialogPayloads.length, 0);
    assert.equal(harness.current.exportError, null);
    assert.equal(harness.current.exportLocalSnapshot(), false);

    // 2. Start exportClassroom() on B, switch to newClassroom("Course C"), reject B's refresh.
    const downloadBPromise = harness.current.exportClassroom();
    await tick();
    assert.equal(pendingRefreshes.length, 2);
    assert.equal(pendingRefreshes[1].classroomId, "cls-b");

    await harness.current.newClassroom("Course C");
    await tick(2);
    assert.equal(harness.current.current?.id, "cls-c");
    assert.equal(
      pendingRefreshes[1].signal?.aborted,
      true,
      "newClassroom must abort B's in-flight export request",
    );

    pendingRefreshes[1].reject(new Error("timeout"));
    await downloadBPromise;
    assert.equal(
      downloads.length,
      0,
      "cancelled exportClassroom must not trigger a download",
    );

    // 3. Switch back to B, stay on B, reject refresh -> requires explicit confirmation via exportLocalSnapshot.
    await harness.current.loadClassroom("cls-b");
    await tick(2);
    const fallbackBPromise = harness.current.exportClassroom((payload) => {
      dialogPayloads.push(payload);
    });
    await tick();
    assert.equal(pendingRefreshes.length, 3);
    assert.equal(pendingRefreshes[2].classroomId, "cls-b");

    pendingRefreshes[2].reject(new Error("offline"));
    const failedResult = await fallbackBPromise;
    await tick();
    assert.equal(failedResult, null, "refresh failure must not silently deliver stale data");
    assert.equal(dialogPayloads.length, 0, "dialog must not open without explicit stale confirmation");
    assert.ok(harness.current.exportError, "exportError must be set so user can retry or confirm local snapshot");

    assert.equal(harness.current.exportLocalSnapshot(), true);
    await tick();
    assert.equal(dialogPayloads.length, 1);
    const fallbackB = dialogPayloads[0];
    assert.equal(fallbackB.data.classroom.title, "Course B");
    assert.equal(fallbackB.options?.stale, true);
    assert.deepEqual(
      fallbackB.data.segments.map((s) => s.id),
      ["b1"],
    );
    assert.deepEqual(
      fallbackB.data.analyses.map((a) => a.title),
      ["Analysis B"],
    );

    // 4. Start export on B, then unmount -> must abort in-flight signal.
    const unmountPromise = harness.current.exportClassroom();
    await tick();
    assert.equal(pendingRefreshes.length, 4);
    assert.equal(pendingRefreshes[3].signal?.aborted, false);
    harness.unmount();
    assert.equal(
      pendingRefreshes[3].signal?.aborted,
      true,
      "unmount must abort in-flight export request",
    );
    pendingRefreshes[3].reject(new Error("aborted"));
    await unmountPromise;
    assert.equal(downloads.length, 0);
  } finally {
    harness.unmount();
  }
});

test("useClassroom scopes export recovery to classroom across newClassroom switch, late completion, and reusable delivery", async () => {
  const downloads = [];
  let refreshMode = "fail";
  let pendingRefreshResolve = null;
  let pendingRefreshReject = null;
  let nextClassroomNum = 0;

  const h = await mountUseClassroom({
    apiImpl: async (path, options) => {
      if (path === "/api/classrooms" && options?.method === "POST") {
        const body = JSON.parse(options.body);
        nextClassroomNum += 1;
        return {
          id: `cls-${nextClassroomNum}`,
          title: body.title,
          notes: "",
          created_at: "2026-01-01T00:00:00Z",
          revision: 1,
          segments_revision: 0,
        };
      }
      if (path === "/api/classrooms") {
        return { classrooms: [] };
      }
      return {};
    },
    downloadImpl: (data, options) => {
      downloads.push({ data, options });
    },
    refreshImpl: async ({ classroom, segments, analyses }) => {
      if (refreshMode === "fail") {
        const err = new Error("Gateway Timeout");
        err.status = 504;
        throw err;
      }
      if (refreshMode === "pending-resolve") {
        return await new Promise((resolve) => {
          pendingRefreshResolve = () =>
            resolve({
              changed: false,
              segmentsReloaded: false,
              classroom,
              segments,
              analyses,
            });
        });
      }
      if (refreshMode === "pending-reject") {
        return await new Promise((_, reject) => {
          pendingRefreshReject = () => {
            const err = new Error("Late 504");
            err.status = 504;
            reject(err);
          };
        });
      }
      return {
        changed: false,
        segmentsReloaded: false,
        classroom,
        segments,
        analyses,
      };
    },
  });

  try {
    await tick();

    // 1. Create CourseA and fail its export
    await h.current.newClassroom("CourseA");
    await tick();
    assert.equal(h.current.current?.title, "CourseA");

    refreshMode = "fail";
    await h.current.exportClassroom();
    await tick();
    assert.equal(downloads.length, 0);
    assert.equal(h.current.exportError?.status, 504);

    // 2. Switch via newClassroom("CourseB") -> stale exportError clears immediately
    await h.current.newClassroom("CourseB");
    await tick();
    assert.equal(h.current.current?.title, "CourseB");
    assert.equal(h.current.exportError, null);

    // Invoking exportLocalSnapshot() or retryExport() after switch must NOT download CourseB
    assert.equal(h.current.exportLocalSnapshot(), false);
    assert.equal(await h.current.retryExport(), null);
    await tick();
    assert.equal(downloads.length, 0);

    // 3. Fail export on CourseB with custom deliver (reusable by #86), then fallback
    const customDelivered = [];
    await h.current.exportClassroom((payload) => customDelivered.push(payload));
    await tick();
    assert.equal(h.current.exportError?.status, 504);
    assert.equal(customDelivered.length, 0);
    assert.equal(h.current.exportLocalSnapshot(), true);
    await tick();
    assert.equal(customDelivered.length, 1);
    assert.equal(customDelivered[0].data.classroom.title, "CourseB");
    assert.equal(customDelivered[0].options?.stale, true);
    assert.equal(h.current.exportError, null);

    // 4. Late completion (resolve): start export on CourseB, switch to CourseC, resolve CourseB late
    refreshMode = "pending-resolve";
    const lateResolvePromise = h.current.exportClassroom();
    await tick();
    assert.equal(h.current.exporting, true);

    await h.current.newClassroom("CourseC");
    await tick();
    assert.equal(h.current.current?.title, "CourseC");
    assert.equal(h.current.exporting, false);

    pendingRefreshResolve();
    await lateResolvePromise;
    await tick();
    assert.equal(downloads.length, 0);
    assert.equal(h.current.exportError, null);

    // 5. Late completion (reject): start export on CourseC, switch to demo, reject CourseC late
    refreshMode = "pending-reject";
    const lateRejectPromise = h.current.exportClassroom();
    await tick();
    assert.equal(h.current.exporting, true);

    await h.current.showDemo();
    await tick();
    assert.equal(h.current.demo, true);
    assert.equal(h.current.exporting, false);

    pendingRefreshReject();
    await lateRejectPromise;
    await tick();
    assert.equal(h.current.exportError, null);
    assert.equal(downloads.length, 0);
  } finally {
    h.unmount();
  }
});

test("useClassroom keeps leave guard active on preview/filtered exports, unlocks on full backup of latest pending revision, and re-locks on newer edits", async () => {
  const env = setupBrowserEnv();
  const downloads = [];
  const liveStubUrl = asModule(`
    let latestCallbacks = null;
    export function __emitFinal(text, speechAt) {
      latestCallbacks?.onFinal?.(text, speechAt);
    }
    export class GeminiLive {
      constructor(callbacks) {
        latestCallbacks = callbacks;
      }
      async start() {
        latestCallbacks?.onState?.("live");
      }
      getActiveDeviceId() {
        return "";
      }
      async stop() {
        latestCallbacks?.onState?.("stopped");
      }
      async cleanup() {
        latestCallbacks?.onState?.("stopped");
      }
    }
  `);
  const liveStub = await import(liveStubUrl);

  const classroomA = {
    id: "cls-guard",
    title: "Guard Course",
    notes: "My important notes",
    created_at: "2026-01-01T00:00:00Z",
    revision: 1,
    segments_revision: 0,
  };

  const h = await mountUseClassroom({
    geminiLiveModuleUrl: liveStubUrl,
    apiImpl: async (path, options) => {
      if (path === "/api/classrooms" && options?.method === "POST") {
        return classroomA;
      }
      if (path === "/api/classrooms") {
        return { classrooms: [classroomA] };
      }
      if (path === "/api/gemini/token") {
        return { token: "tok-guard", model: "gemini-live-test" };
      }
      return {};
    },
    downloadImpl: (data, options) => {
      downloads.push({ data, options });
    },
    refreshImpl: async ({ classroom, segments, analyses }) => ({
      changed: false,
      segmentsReloaded: false,
      classroom,
      segments,
      analyses,
    }),
    flushSegmentBatchImpl: async () => ({
      ok: false,
      pauseSync: true,
      classroomId: classroomA.id,
      quarantinedCount: 0,
    }),
  });

  try {
    await tick();
    await h.current.newClassroom("Guard Course");
    await tick();

    // Start recording and emit a memory-only paused revision
    h.current.setSettings({
      ...h.current.settings,
      geminiKey: "test-gemini-key",
      mode: "live",
    });
    h.flushRender();
    await h.current.start();
    await tick();
    h.flushRender();

    liveStub.__emitFinal("First paused utterance.", 1000);
    await tick();
    await h.current.drainPendingSaves();
    await tick();
    h.flushRender();

    assert.equal(h.current.activeUnsaved, 1);
    assert.equal(h.current.activeSyncPaused, true);
    assert.equal(
      h.current.blockingUnsaved,
      1,
      "memory-only paused revision must activate leave guard",
    );

    // 1. No-op preview callback (opening/closing preview dialog) must NOT clear blockingUnsaved
    let previewPayloadV1 = null;
    await h.current.exportClassroom((payload) => {
      previewPayloadV1 = payload;
    });
    await tick();
    h.flushRender();
    assert.ok(previewPayloadV1);
    assert.equal(downloads.length, 0);
    assert.equal(
      h.current.blockingUnsaved,
      1,
      "preview callback must keep leave guard active",
    );

    // 2. Direct full backup download (recovery drawer / storage banner) unlocks leave guard
    await h.current.exportClassroom();
    await tick();
    h.flushRender();
    assert.equal(downloads.length, 1);
    assert.equal(
      h.current.blockingUnsaved,
      0,
      "full backup download of latest pending revision must unlock leave guard",
    );

    // 3. A newer edit while still paused must immediately re-lock the leave guard
    liveStub.__emitFinal("Second paused utterance.", 2000);
    await tick();
    h.flushRender();
    assert.equal(h.current.activeUnsaved, 2);
    assert.equal(
      h.current.blockingUnsaved,
      2,
      "newer edit after backup must re-lock the leave guard",
    );

    // 4. Stale markBackupExported from v1 preview must NOT unlock v2
    previewPayloadV1.markBackupExported?.();
    await tick();
    h.flushRender();
    assert.equal(
      h.current.blockingUnsaved,
      2,
      "marking an older revision exported must not unlock a newer pending revision",
    );

    // 5. Previewing v2 keeps leave guard active until explicit complete durable download marks it
    let previewPayloadV2 = null;
    await h.current.exportClassroom((payload) => {
      previewPayloadV2 = payload;
    });
    await tick();
    h.flushRender();
    assert.ok(previewPayloadV2);
    assert.equal(
      h.current.blockingUnsaved,
      2,
      "opening v2 preview must keep leave guard active",
    );

    // Explicit complete durable backup download from dialog unlocks v2
    previewPayloadV2.markBackupExported?.();
    await tick();
    h.flushRender();
    assert.equal(
      h.current.blockingUnsaved,
      0,
      "complete durable backup of v2 must unlock leave guard",
    );
  } finally {
    h.unmount();
    env.restore();
  }
});

test("useClassroom stale local fallback after delivery error marks only captured v1 and keeps v2 blocking", async () => {
  const env = setupBrowserEnv();
  const downloads = [];
  let shouldThrowOnDownload = false;
  let resolveRefresh = null;

  const liveStubUrl = asModule(`
    let latestCallbacks = null;
    export function __emitFinal(text, speechAt) {
      latestCallbacks?.onFinal?.(text, speechAt);
    }
    export class GeminiLive {
      constructor(callbacks) {
        latestCallbacks = callbacks;
      }
      async start() {
        latestCallbacks?.onState?.("live");
      }
      getActiveDeviceId() {
        return "";
      }
      async stop() {
        latestCallbacks?.onState?.("stopped");
      }
      async cleanup() {
        latestCallbacks?.onState?.("stopped");
      }
    }
  `);
  const liveStub = await import(liveStubUrl);

  const classroomA = {
    id: "cls-stale-fallback",
    title: "Stale Fallback Course",
    notes: "Draft notes",
    created_at: "2026-01-01T00:00:00Z",
    revision: 1,
    segments_revision: 0,
  };

  const h = await mountUseClassroom({
    geminiLiveModuleUrl: liveStubUrl,
    apiImpl: async (path, options) => {
      if (path === "/api/classrooms" && options?.method === "POST") {
        return classroomA;
      }
      if (path === "/api/classrooms") {
        return { classrooms: [classroomA] };
      }
      if (path === "/api/gemini/token") {
        return { token: "tok-stale", model: "gemini-live-test" };
      }
      return {};
    },
    downloadImpl: (data, options) => {
      if (shouldThrowOnDownload) {
        shouldThrowOnDownload = false;
        throw new Error("Simulated download failure");
      }
      downloads.push({ data, options });
    },
    refreshImpl: async ({ classroom, segments, analyses }) => {
      if (resolveRefresh === "pending") {
        await new Promise((resolve) => {
          resolveRefresh = resolve;
        });
      }
      return {
        changed: false,
        segmentsReloaded: false,
        classroom,
        segments,
        analyses,
      };
    },
    flushSegmentBatchImpl: async () => ({
      ok: false,
      pauseSync: true,
      classroomId: classroomA.id,
      quarantinedCount: 0,
    }),
  });

  try {
    await tick();
    await h.current.newClassroom("Stale Fallback Course");
    await tick();

    h.current.setSettings({
      ...h.current.settings,
      geminiKey: "test-gemini-key",
      mode: "live",
    });
    h.flushRender();
    await h.current.start();
    await tick();
    h.flushRender();

    // Start with v1 pending & paused
    liveStub.__emitFinal("Version 1 utterance.", 1000);
    await tick();
    await h.current.drainPendingSaves();
    await tick();
    h.flushRender();

    assert.equal(h.current.activeUnsaved, 1);
    assert.equal(h.current.blockingUnsaved, 1);

    // Start exportClassroom while refresh is held open, and make the refreshed delivery throw
    resolveRefresh = "pending";
    shouldThrowOnDownload = true;
    const exportPromise = h.current.exportClassroom();
    await tick();

    // Queue v2 while refresh is in-flight
    liveStub.__emitFinal("Version 2 utterance.", 2000);
    await tick();
    h.flushRender();
    assert.equal(h.current.activeUnsaved, 2);
    assert.equal(h.current.blockingUnsaved, 2);

    // Let refresh succeed, then download throws so controller enters recovery with captured v1 fallback
    assert.equal(typeof resolveRefresh, "function");
    resolveRefresh();
    await exportPromise;
    await tick();
    h.flushRender();

    assert.equal(downloads.length, 0);
    assert.ok(h.current.exportError);
    assert.equal(
      h.current.blockingUnsaved,
      2,
      "failed delivery must keep leave guard active for v2",
    );

    // Explicitly choose local fallback (which only contains captured v1)
    const exportedFallback = h.current.exportLocalSnapshot();
    await tick();
    h.flushRender();

    assert.equal(exportedFallback, true);
    assert.equal(downloads.length, 1);
    assert.equal(downloads[0].options?.stale, true);
    assert.equal(
      downloads[0].data.segments.some((s) => s.english === "Version 1 utterance."),
      true,
      "local fallback backup should include v1",
    );
    assert.equal(
      downloads[0].data.segments.some((s) => s.english === "Version 2 utterance."),
      false,
      "local fallback backup should not include v2 queued after capture",
    );
    assert.equal(
      h.current.blockingUnsaved,
      2,
      "v2 must still block leaving after exporting a captured v1 local fallback",
    );

    // Exporting a fresh full backup that includes v2 unlocks the leave guard
    resolveRefresh = null;
    await h.current.exportClassroom();
    await tick();
    h.flushRender();

    assert.equal(downloads.length, 2);
    assert.equal(
      downloads[1].data.segments.some((s) => s.english === "Version 2 utterance."),
      true,
    );
    assert.equal(
      h.current.blockingUnsaved,
      0,
      "full backup containing v1 and v2 must unlock the leave guard",
    );
  } finally {
    h.unmount();
    env.restore();
  }
});
