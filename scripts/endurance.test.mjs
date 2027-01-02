import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SIMULATION_LABEL = "ACCELERATED SIMULATION";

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

async function awaitWithClock(
  clock,
  promise,
  { stepMs = 100, maxVirtualMs = 120_000 } = {},
) {
  let settled = false;
  let value;
  let error;
  let rejected = false;
  const wrapped = Promise.resolve(promise).then(
    (res) => {
      settled = true;
      value = res;
    },
    (err) => {
      settled = true;
      rejected = true;
      error = err;
    },
  );
  await clock.flushMicrotasks(12);
  let advanced = 0;
  while (!settled && advanced < maxVirtualMs) {
    await clock.advance(stepMs);
    advanced += stepMs;
  }
  if (!settled) {
    throw new Error(
      `Timed out waiting for async operation after ${maxVirtualMs}ms of virtual time`,
    );
  }
  await wrapped;
  if (rejected) throw error;
  return value;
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
  const abortableSleepUrl = asDataUrl(await compileTs("lib/abortable-sleep.ts"));
  const providerUsageUrl = asDataUrl(await compileTs("lib/provider-usage.ts"));
  const retryAfterUrl = asDataUrl(await compileTs("lib/retry-after.ts"));
  const semanticUrl = asDataUrl(await compileTs("lib/semantic-translation.ts"));
  const translationKeyPoolUrl = asDataUrl(
    (await compileTs("lib/translation-key-pool.ts"))
      .replaceAll('"./retry-after"', JSON.stringify(retryAfterUrl))
      .replaceAll("'./retry-after'", JSON.stringify(retryAfterUrl)),
  );
  const idbHelpersUrl = asDataUrl(await compileTs("lib/idb-helpers.ts"));
  const segmentJournalUrl = asDataUrl(
    (await compileTs("lib/segment-journal.ts"))
      .replaceAll('"./idb-helpers"', JSON.stringify(idbHelpersUrl))
      .replaceAll("'./idb-helpers'", JSON.stringify(idbHelpersUrl))
      .replaceAll('"./semantic-translation"', JSON.stringify(semanticUrl))
      .replaceAll("'./semantic-translation'", JSON.stringify(semanticUrl)),
  );

  const classroomTypesUrl = asDataUrl(await compileTs("lib/classroom-types.ts"));
  const geminiLiveUrl = asDataUrl(
    (await compileTs("lib/gemini-live.ts"))
      .replaceAll('"./mic-capture"', JSON.stringify(micUrl))
      .replaceAll('"./provider-usage"', JSON.stringify(providerUsageUrl))
      .replaceAll('"./semantic-translation"', JSON.stringify(semanticUrl)),
  );
  const geminiChunksUrl = asDataUrl(
    (await compileTs("lib/gemini-chunks.ts"))
      .replaceAll('"./abortable-sleep"', JSON.stringify(abortableSleepUrl))
      .replaceAll('"./classroom-types"', JSON.stringify(classroomTypesUrl))
      .replaceAll('"./mic-capture"', JSON.stringify(micUrl))
      .replaceAll('"./retry-after"', JSON.stringify(retryAfterUrl)),
  );
  const geminiFailoverCode = (await compileTs("lib/gemini-failover.ts"))
    .replaceAll('"./abortable-sleep"', JSON.stringify(abortableSleepUrl))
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
    .replaceAll('"./classroom-types"', JSON.stringify(classroomTypesUrl))
    .replaceAll("'./classroom-types'", JSON.stringify(classroomTypesUrl))
    .replaceAll('"./semantic-translation"', JSON.stringify(semanticUrl))
    .replaceAll("'./semantic-translation'", JSON.stringify(semanticUrl));

  const [
    { GeminiLive },
    { GeminiChunks },
    { GeminiFailoverController },
    { TranslationKeyPool },
    {
      collectRefinedSegmentIds,
      createSegmentJournal,
      filterQuarantinedForClassroom,
      findSupersededPendingEntries,
      groupOrphanedQuarantined,
      journalKey,
      mergePendingSegments,
    },
    { displaySegments, validateGroups },
    {
      FastTranslator,
      applyRefinement,
      hasCompleteSentenceEnding,
      isStandaloneSentence,
      snapshotMatches,
    },
    {
      clampSegmentOffset,
      drainSaves,
      flushSegmentBatch,
      normalizeSegmentForSave,
    },
    store,
  ] = await Promise.all([
    import(geminiLiveUrl),
    import(geminiChunksUrl),
    import(asDataUrl(geminiFailoverCode)),
    import(translationKeyPoolUrl),
    import(segmentJournalUrl),
    import(semanticUrl),
    import(asDataUrl(fastTranslationCode)),
    import(asDataUrl(saveQueueCode)),
    import(asDataUrl(storeCode)),
  ]);

  return {
    GeminiLive,
    GeminiChunks,
    GeminiFailoverController,
    TranslationKeyPool,
    collectRefinedSegmentIds,
    createSegmentJournal,
    filterQuarantinedForClassroom,
    findSupersededPendingEntries,
    groupOrphanedQuarantined,
    journalKey,
    mergePendingSegments,
    displaySegments,
    validateGroups,
    FastTranslator,
    applyRefinement,
    hasCompleteSentenceEnding,
    isStandaloneSentence,
    snapshotMatches,
    clampSegmentOffset,
    drainSaves,
    flushSegmentBatch,
    normalizeSegmentForSave,
    store,
  };
}

const modules = await loadModules();

// ---------------------------------------------------------------------------
// node:sqlite D1 adapter + disposable file-backed SQLite reopen harness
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
            const rows = sqlite.prepare(s._sql).all(...s._params);
            results.push({ results: rows });
          } else {
            const info = sqlite.prepare(s._sql).run(...s._params);
            results.push({ meta: { changes: Number(info.changes) } });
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

let cachedMigrationSqls = null;
async function loadMigrationSqls() {
  if (cachedMigrationSqls) return cachedMigrationSqls;
  const dir = path.join(root, "drizzle");
  const files = (await readdir(dir))
    .filter((f) => f.endsWith(".sql"))
    .sort();
  const statements = [];
  for (const file of files) {
    const sql = await readFile(path.join(dir, file), "utf8");
    for (const stmt of sql.split("--> statement-breakpoint")) {
      const trimmed = stmt.trim();
      if (trimmed) statements.push(trimmed);
    }
  }
  cachedMigrationSqls = statements;
  return statements;
}

async function createDisposableSqliteSession(label = "scenario") {
  const safeLabel = label.replace(/[^a-z0-9_-]+/gi, "-").slice(0, 32);
  const tmpDir = await mkdtemp(
    path.join(os.tmpdir(), `lectureflow-endurance-${safeLabel}-`),
  );
  const dbPath = path.join(tmpDir, "lectureflow.sqlite");
  let writerDb = new DatabaseSync(dbPath);
  let writerClosed = false;
  let readerDb = null;
  let readerClosed = false;

  try {
    writerDb.exec("PRAGMA foreign_keys = ON;");
    writerDb.exec("PRAGMA journal_mode = WAL;");
    writerDb.exec("PRAGMA synchronous = NORMAL;");
    const migrations = await loadMigrationSqls();
    for (const stmt of migrations) {
      writerDb.exec(stmt);
    }
  } catch (err) {
    if (!writerClosed) {
      writerClosed = true;
      writerDb.close();
    }
    await rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    throw err;
  }

  return {
    tmpDir,
    dbPath,
    writerDb,
    writerD1: createD1Adapter(writerDb),
    closeWriter() {
      if (!writerClosed && writerDb) {
        writerClosed = true;
        writerDb.close();
        writerDb = null;
      }
    },
    openFreshReader() {
      if (!writerClosed) {
        throw new Error(
          "Writer SQLite handle must be closed before opening fresh reopen reader",
        );
      }
      if (!readerDb || readerClosed) {
        readerDb = new DatabaseSync(dbPath);
        readerDb.exec("PRAGMA foreign_keys = ON;");
        readerClosed = false;
      }
      return {
        readerDb,
        readerD1: createD1Adapter(readerDb),
      };
    },
    async cleanup() {
      activeDb = undefined;
      if (!readerClosed && readerDb) {
        readerClosed = true;
        try {
          readerDb.close();
        } catch {
          // ignore close errors during cleanup
        }
        readerDb = null;
      }
      if (!writerClosed && writerDb) {
        writerClosed = true;
        try {
          writerDb.close();
        } catch {
          // ignore close errors during cleanup
        }
        writerDb = null;
      }
      await rm(tmpDir, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 50,
      });
    },
  };
}

async function verifyFreshSqliteReopenParity({
  sqliteSession,
  owner,
  classroomId,
  captured,
  acknowledgedById,
  expectedUnsavedIds = new Set(),
  expectedUntranslatedIds = new Set(),
}) {
  sqliteSession.closeWriter();
  const { readerDb, readerD1 } = sqliteSession.openFreshReader();
  activeDb = readerD1;

  const dbRows = readerDb
    .prepare(
      "SELECT seq, id, offset_ms, english, chinese, translation_group, translation_anchor_id FROM segments WHERE classroom_id = ? AND owner = ? ORDER BY seq ASC",
    )
    .all(classroomId, owner);

  const countRow = readerDb
    .prepare(
      "SELECT COUNT(*) AS total, COUNT(DISTINCT id) AS distinct_ids FROM segments WHERE classroom_id = ? AND owner = ?",
    )
    .get(classroomId, owner);

  // Also verify fresh client read through production classroom-store paginated API
  let cursor = 0;
  const paginatedRows = [];
  while (true) {
    const page = await modules.store.readClassroom(
      owner,
      classroomId,
      cursor,
      250,
      cursor === 0,
    );
    paginatedRows.push(...page.segments);
    if (page.nextCursor === null) break;
    cursor = page.nextCursor;
  }

  const mismatches = [];
  const reopenedById = new Map();
  let duplicateIdsCount = 0;
  for (const row of dbRows) {
    if (reopenedById.has(row.id)) duplicateIdsCount++;
    reopenedById.set(row.id, row);
  }

  if (paginatedRows.length !== dbRows.length) {
    mismatches.push(
      `paginated readClassroom count ${paginatedRows.length} !== direct SQLite count ${dbRows.length}`,
    );
  }

  const expectedPersistedCaptured = captured.filter(
    (seg) => !expectedUnsavedIds.has(seg.id),
  );
  let missingIdsCount = 0;

  for (const seg of expectedPersistedCaptured) {
    const row = reopenedById.get(seg.id);
    if (!row) {
      missingIdsCount++;
      mismatches.push(`captured segment ${seg.id} missing after SQLite reopen`);
      continue;
    }
    if (row.offset_ms !== seg.offset_ms) {
      mismatches.push(
        `offset_ms mismatch for ${seg.id}: captured=${seg.offset_ms}, reopened=${row.offset_ms}`,
      );
    }
    if (row.english !== seg.english) {
      mismatches.push(`english mismatch for ${seg.id} after SQLite reopen`);
    }
    const ack = acknowledgedById.get(seg.id);
    if (!ack) {
      mismatches.push(`segment ${seg.id} persisted without acknowledgment record`);
    } else {
      if (ack.offset_ms !== row.offset_ms) {
        mismatches.push(
          `ack offset_ms mismatch for ${seg.id}: ack=${ack.offset_ms}, reopened=${row.offset_ms}`,
        );
      }
      if (
        !expectedUntranslatedIds.has(seg.id) &&
        ack.chinese &&
        !row.chinese &&
        !row.translation_anchor_id
      ) {
        mismatches.push(
          `acknowledged translation missing for ${seg.id} after SQLite reopen`,
        );
      }
    }
  }

  for (const id of acknowledgedById.keys()) {
    if (!reopenedById.has(id)) {
      mismatches.push(`acknowledged segment ${id} missing after SQLite reopen`);
    }
  }

  return {
    ok: mismatches.length === 0 && missingIdsCount === 0 && duplicateIdsCount === 0,
    mismatches,
    readerDb,
    dbRows,
    paginatedRows,
    sqliteTotalRows: Number(countRow.total),
    sqliteDistinctIds: Number(countRow.distinct_ids),
    missingIdsCount,
    duplicateIdsCount,
  };
}

// ---------------------------------------------------------------------------
// Spec-compatible in-memory IDBFactory for real createSegmentJournal testing
// ---------------------------------------------------------------------------
function createFakeIndexedDB() {
  const databases = new Map();
  const clone = (val) => structuredClone(val);

  return {
    open(name, version = 1) {
      const req = {
        result: null,
        error: null,
        onupgradeneeded: null,
        onsuccess: null,
        onerror: null,
      };
      queueMicrotask(() => {
        let state = databases.get(name);
        const needsUpgrade = !state || state.version < version;
        if (!state) {
          state = { version, stores: new Map() };
          databases.set(name, state);
        } else {
          state.version = version;
        }
        const db = {
          objectStoreNames: {
            contains: (storeName) => state.stores.has(storeName),
          },
          createObjectStore(storeName, opts = {}) {
            const storeState = {
              keyPath: opts.keyPath,
              rows: new Map(),
              indexes: new Map(),
            };
            state.stores.set(storeName, storeState);
            return {
              createIndex(indexName, keyPath) {
                storeState.indexes.set(indexName, keyPath);
              },
            };
          },
          transaction(storeNames) {
            const names = Array.isArray(storeNames) ? storeNames : [storeNames];
            const snapshots = new Map();
            for (const storeName of names) {
              const s = state.stores.get(storeName);
              snapshots.set(storeName, new Map(s ? s.rows : []));
            }
            const tx = {
              oncomplete: null,
              onerror: null,
              onabort: null,
              error: null,
              _aborted: false,
              _pending: 0,
              _finished: false,
              abort() {
                if (this._aborted || this._finished) return;
                this._aborted = true;
                this._finished = true;
                for (const [storeName, snap] of snapshots.entries()) {
                  const s = state.stores.get(storeName);
                  if (s) s.rows = snap;
                }
                queueMicrotask(() => this.onabort?.());
              },
              _schedule(fn) {
                this._pending++;
                const r = { result: undefined, error: null, onsuccess: null, onerror: null };
                queueMicrotask(() => {
                  if (this._aborted) return;
                  try {
                    r.result = fn();
                    r.onsuccess?.();
                  } catch (err) {
                    r.error = err;
                    this.error = err;
                    r.onerror?.();
                    this.abort();
                    return;
                  }
                  this._pending--;
                  if (this._pending === 0 && !this._aborted && !this._finished) {
                    this._finished = true;
                    queueMicrotask(() => this.oncomplete?.());
                  }
                });
                return r;
              },
              objectStore(storeName) {
                const s = state.stores.get(storeName);
                return {
                  put(val) {
                    return tx._schedule(() => {
                      const copy = clone(val);
                      s.rows.set(copy[s.keyPath], copy);
                      return copy[s.keyPath];
                    });
                  },
                  get(key) {
                    return tx._schedule(() => {
                      const v = s.rows.get(key);
                      return v === undefined ? undefined : clone(v);
                    });
                  },
                  delete(key) {
                    return tx._schedule(() => {
                      s.rows.delete(key);
                    });
                  },
                  getAll() {
                    return tx._schedule(() => [...s.rows.values()].map(clone));
                  },
                  index(indexName) {
                    const keyPath = s.indexes.get(indexName);
                    return {
                      getAll(val) {
                        return tx._schedule(() =>
                          [...s.rows.values()]
                            .filter((row) => row[keyPath] === val)
                            .map(clone),
                        );
                      },
                    };
                  },
                };
              },
            };
            return tx;
          },
          close() {},
        };
        req.result = db;
        if (needsUpgrade) req.onupgradeneeded?.();
        req.onsuccess?.();
      });
      return req;
    },
  };
}

// ---------------------------------------------------------------------------
// Fake browser audio + WebSocket harness for GeminiLive & GeminiChunks
// ---------------------------------------------------------------------------
function installFakeMediaAndWebSocket(options = {}) {
  const rate = options.rate ?? 16000;
  const sockets = [];
  let audioContextsCreated = 0;
  let audioContextsClosed = 0;
  let activeAudioContexts = 0;
  let maxConcurrentAudioContexts = 0;
  let currentCapture = null;
  let currentTrack = null;

  class FakeAudioContext {
    constructor() {
      audioContextsCreated++;
      activeAudioContexts++;
      if (activeAudioContexts > maxConcurrentAudioContexts) {
        maxConcurrentAudioContexts = activeAudioContexts;
      }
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
        activeAudioContexts = Math.max(0, activeAudioContexts - 1);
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
      activeAudioContexts,
      maxConcurrentAudioContexts,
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
  if (report.reopenParityOk === false) {
    violations.push("reopenParityOk is false (fresh SQLite reopen mismatch)");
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
// TEST 1: Full 2.5-hour (~2,000-segment) accelerated simulated endurance run
// ---------------------------------------------------------------------------
test(`[${SIMULATION_LABEL}] 2.5-hour (~2,000-segment) simulated endurance run on real failover, key-pool, journal, save-queue, and file-backed SQLite`, async () => {
  const seed = Number(process.env.LECTUREFLOW_ENDURANCE_SEED || 0x5eed2500);
  const rng = createSeededRng(seed);
  const TOTAL_SEGMENTS = DEFAULT_BUDGETS.expectedSegments; // 2,000 segments

  const clock = installVirtualClock();
  const wallStartMs = clock.realNow();
  const sqliteSession = await createDisposableSqliteSession("endurance-2.5h");
  activeDb = sqliteSession.writerD1;

  let networkDown = false;
  const fake = installFakeMediaAndWebSocket({
    shouldFailConnect: () => networkDown,
  });

  const owner = "endurance-owner";
  const classroom = await modules.store.createClassroom(
    owner,
    "CS229 2.5h Accelerated Simulated Endurance Lecture",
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

  // Application state: segments, real segment journal + flushSegmentBatch, real TranslationKeyPool
  let segments = [];
  const captured = [];
  const acknowledgedById = new Map();
  const saveQueue = new Map();
  const fakeIdb = createFakeIndexedDB();
  const journal = modules.createSegmentJournal(fakeIdb);
  let nextVersion = 0;
  let nextSeq = 0;
  let saveInFlight = null;
  let saveFlushAttempts = 0;
  let transientSaveFailuresRecovered = 0;
  let refinementDrainSaveRetries = 0;
  let maxSaveBacklog = 0;
  let maxDraftBacklog = 0;
  let maxRefinementBacklog = 0;
  let draftCount = 0;
  let translationKeyPoolRetries = 0;
  let refinementRuns = 0;
  let saveSegmentsGroupedCommits = 0;
  let refineTranslationsCommits = 0;

  // Real TranslationKeyPool with 4 keys, concurrency 4, deterministic virtual-clock sleep/now
  const keyPool = new modules.TranslationKeyPool(
    ["sim-key-1", "sim-key-2", "sim-key-3", "sim-key-4"],
    4,
    10_000,
    {
      backoffBaseMs: 50,
      backoffMaxMs: 400,
      retryAfterMaxMs: 2_000,
      now: () => Date.now(),
      random: () => rng.next(),
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    },
  );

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
    const normalized = modules.normalizeSegmentForSave({
      id: segment.id,
      english: segment.english,
      chinese: segment.chinese,
      offset_ms: segment.offset_ms,
      translation_group: segment.translation_group,
    });
    const version = ++nextVersion;
    const seq = ++nextSeq;
    const key = modules.journalKey(classroom.id, normalized.id);
    saveQueue.set(normalized.id, {
      classroomId: classroom.id,
      segment: normalized,
      version,
      seq,
    });
    if (saveQueue.size > maxSaveBacklog) {
      maxSaveBacklog = saveQueue.size;
    }
    void journal
      .putPending({
        key,
        classroomId: classroom.id,
        segment: normalized,
        version,
        seq,
        updatedAt: Date.now(),
      })
      .catch(() => undefined);
  }

  async function flushSaves({ allowFault = true } = {}) {
    if (saveInFlight) return saveInFlight;
    if (!saveQueue.size) return true;
    const task = (async () => {
      saveFlushAttempts++;
      const result = await modules.flushSegmentBatch({
        queue: saveQueue,
        postBatch: async (classroomId, batchSegments) => {
          if (allowFault && shouldFailSaveFlush()) {
            transientSaveFailuresRecovered++;
            const err = new Error("Simulated transient 503 save failure");
            err.status = 503;
            throw err;
          }
          await modules.store.saveSegments(owner, classroomId, batchSegments);
        },
        onAck: async (item) => {
          await journal.ackPending(
            item.classroomId,
            item.segment.id,
            item.version,
          );
          if (saveQueue.get(item.segment.id)?.version === item.version) {
            saveQueue.delete(item.segment.id);
          }
          acknowledgedById.set(item.segment.id, item.segment);
        },
        onQuarantine: async () => false,
      });
      return result.ok;
    })().finally(() => {
      saveInFlight = null;
    });
    saveInFlight = task;
    return task;
  }

  const translatorErrors = [];
  let translateCallSeq = 0;
  const translator = new modules.FastTranslator(
    {
      concurrency: () => keyPool.concurrency,
      snapshot: () => segments,
      translate: async (fragment) => {
        return keyPool.run(async (key) => {
          translateCallSeq++;
          // Inject occasional single-key transient 429/500 error so TranslationKeyPool rotates keys & backs off
          if (translateCallSeq % 137 === 0) {
            translationKeyPoolRetries++;
            const err = new Error(`Simulated transient 429 on ${key}`);
            err.status = 429;
            err.retryAfterMs = 150;
            throw err;
          }
          if (translateCallSeq % 211 === 0) {
            translationKeyPoolRetries++;
            const err = new Error(`Simulated transient 503 on ${key}`);
            err.status = 503;
            throw err;
          }
          // Non-zero simulated provider latency (25-65ms virtual time)
          await new Promise((resolve) => setTimeout(resolve, 25 + (translateCallSeq % 40)));
          draftCount++;
          return `初译：${fragment.text.slice(0, 48)}`;
        });
      },
      refine: async (window) => {
        return keyPool.run(async () => {
          await new Promise((resolve) => setTimeout(resolve, 35));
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
        });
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
        // Keep save faults enabled during refinement drains (retry on transient 503)
        let drained = false;
        for (let attempt = 0; attempt < 4 && !drained; attempt++) {
          drained = await modules.drainSaves(
            () => saveQueue,
            () => flushSaves({ allowFault: true }),
            () => !!saveInFlight,
            included,
          );
          if (!drained) {
            refinementDrainSaveRetries++;
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
        }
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
        const updatedById = new Map(segments.map((row) => [row.id, row]));
        for (const r of window.expected) {
          const updatedRow = updatedById.get(r.id);
          if (updatedRow) {
            acknowledgedById.set(r.id, modules.normalizeSegmentForSave(updatedRow));
          }
        }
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

  // Live audio session controller via real GeminiFailoverController
  let tokenCount = 0;
  let goAwayReconnects = 0;
  let networkOutagesRecovered = 0;
  let sleepClockJumps = 0;
  let liveErrors = [];
  let liveStates = [];
  let modeChanges = [];
  let segSeq = 0;

  function createFailoverSession() {
    return new modules.GeminiFailoverController(
      {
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
        transcribe: async () => "",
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
          captured.push({
            id: segment.id,
            offset_ms: segment.offset_ms,
            english: segment.english,
          });
          segments = [...segments, segment];
          enqueueSave(segment);
          translator.append({ id: segment.id, text: segment.english });
        },
        onInterim: () => {},
        onState: (s) => liveStates.push(s),
        onLevel: () => {},
        onError: (msg) => liveErrors.push(msg),
        onModeChange: (state) => modeChanges.push(state),
      },
      {
        preferredMode: "live",
        maxProbes: 3,
        probeIntervalsMs: [1_000, 2_000, 4_000],
      },
    );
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

  async function stopSessionCleanly(instance) {
    await awaitWithClock(clock, instance.stop(), { stepMs: 250, maxVirtualMs: 15_000 });
  }

  let controller = createFailoverSession();
  try {
    beginRecordingClock(undefined);
    await controller.start();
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
          // Retry after brief virtual backoff with faults still enabled
          await clock.advance(500);
          await flushSaves({ allowFault: true });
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
          `GeminiFailoverController should seamlessly reconnect after goAway #${goAwayReconnects + 1}`,
        );
        goAwayReconnects++;
      }

      // 3. 15s to 60s network outages: exercises GeminiFailoverController fallback & live probe recovery
      const outageMs = outageSchedule.get(i + 1);
      if (outageMs) {
        const activeWs = fake.activeSocket();
        networkDown = true;
        activeWs.close();
        // Push 40 PCM frames during the outage (~5.1s of audio)
        for (let frame = 0; frame < 40; frame++) {
          await clock.advance(128);
          fake.emitFrame(0.2);
        }
        await clock.flushMicrotasks(12);

        // Wait out remaining outage duration while disconnected
        const remainingOutage = Math.max(0, outageMs - 40 * 128);
        await clock.advance(remainingOutage);
        await clock.flushMicrotasks(12);
        networkDown = false;

        // Allow Live reconnect backoff or FailoverController probe loop to recover to Live mode
        if (controller.isFallbackActive) {
          await clock.advance(8_000);
          await clock.flushMicrotasks(16);
          if (controller.isFallbackActive) {
            await awaitWithClock(clock, controller.retryLiveNow(), {
              stepMs: 100,
              maxVirtualMs: 10_000,
            });
          }
        } else if (liveStates.at(-1) === "reconnecting") {
          await clock.advance(6_000);
          await clock.flushMicrotasks(16);
        }
        if (liveStates.at(-1) === "stopped") {
          finalizeRecordingClock();
          controller = createFailoverSession();
          beginRecordingClock(segments.at(-1)?.offset_ms);
          await controller.start();
          await clock.flushMicrotasks(12);
        }
        assert.equal(
          controller.isFallbackActive,
          false,
          `GeminiFailoverController should recover back to live after ${outageMs}ms network outage`,
        );
        assert.equal(
          liveStates.at(-1),
          "live",
          `GeminiFailoverController should be live after ${outageMs}ms network outage`,
        );
        networkOutagesRecovered++;
      }

      // 4. Simulated OS sleep clock jump (pause -> OS sleep wall-clock jump -> resume)
      const sleepMs = sleepSchedule.get(i + 1);
      if (sleepMs) {
        await stopSessionCleanly(controller);
        finalizeRecordingClock();
        // OS suspends and wall clock jumps forward by sleepMs
        clock.jumpClock(sleepMs);
        sleepClockJumps++;

        // Resume recording after wake; elapsed time must not include OS sleep duration
        controller = createFailoverSession();
        beginRecordingClock(segments.at(-1)?.offset_ms);
        await controller.start();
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

    // Session teardown: stop failover controller, finish all translations/refinements, drain save queue
    await stopSessionCleanly(controller);
    finalizeRecordingClock();
    await awaitWithClock(clock, translator.finish(), {
      stepMs: 250,
      maxVirtualMs: 60_000,
    });
    await clock.advance(2_000);
    await clock.flushMicrotasks(16);

    let finalDrained = false;
    for (let attempt = 0; attempt < 4 && !finalDrained; attempt++) {
      finalDrained = await modules.drainSaves(
        () => saveQueue,
        () => flushSaves({ allowFault: true }),
        () => !!saveInFlight,
      );
      if (!finalDrained) {
        await clock.advance(200);
      }
    }
    assert.equal(finalDrained, true, "Final save queue drain must complete");
    assert.equal(saveQueue.size, 0, "Save queue must be empty at session end");
    const pendingJournalAtStop = (
      await journal.listPendingForClassroom(classroom.id)
    ).length;
    assert.equal(
      pendingJournalAtStop,
      0,
      "SegmentJournal pending store must be empty after final drain",
    );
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
    // Fresh-client file-backed SQLite reopen parity verification
    // -----------------------------------------------------------------------
    const reopen = await verifyFreshSqliteReopenParity({
      sqliteSession,
      owner,
      classroomId: classroom.id,
      captured,
      acknowledgedById,
    });
    assert.equal(
      reopen.ok,
      true,
      `Fresh SQLite reopen parity failed: ${reopen.mismatches.slice(0, 5).join("; ")}`,
    );

    const { dbRows, sqliteTotalRows, sqliteDistinctIds, missingIdsCount, duplicateIdsCount } =
      reopen;

    let prevSeq = 0;
    let prevOffset = -1;
    const byId = new Map();
    const indexById = new Map();

    for (let idx = 0; idx < dbRows.length; idx++) {
      const row = dbRows[idx];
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
      translationKeyPoolRetries > 0,
      "TranslationKeyPool key-rotation retry path must be exercised",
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
    assert.equal(reopen.paginatedRows.length, TOTAL_SEGMENTS);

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
    assert.equal(
      mediaStats.maxConcurrentAudioContexts,
      1,
      "Single capture ownership must hold (maxConcurrentAudioContexts === 1)",
    );

    const report = {
      simulationMode: "accelerated-virtual-clock",
      seed,
      wallDurationMs,
      virtualElapsedMs: elapsedOffsetMs,
      expectedActiveMs,
      elapsedDriftMs,
      maxHeapDeltaBytes,
      maxSaveBacklog,
      maxDraftBacklog,
      maxRefinementBacklog,
      capturedSegments: captured.length,
      acknowledgedSegments: acknowledgedById.size,
      reopenedSqliteSegments: sqliteTotalRows,
      sqliteTotalRows,
      sqliteDistinctIds,
      missingIdsCount,
      duplicateIdsCount,
      reopenParityOk: reopen.ok,
      pendingJournalAtStop,
      groupedAnchors,
      draftCount,
      translationKeyPoolRetries,
      refinementDrainSaveRetries,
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
      failedTranslations: translatorErrors.length,
      failedRecoveries: 0,
      tokensIssued: tokenCount,
      socketsCreated: mediaStats.socketsCreated,
      modeChanges: modeChanges.length,
      saveFlushAttempts,
      checkpoints,
    };

    assertEnduranceBudgets(report, DEFAULT_BUDGETS);

    console.log(
      `PASS [${SIMULATION_LABEL}] 2.5h endurance (captured=${report.capturedSegments} ack=${report.acknowledgedSegments} reopened=${report.reopenedSqliteSegments}, ${Math.round(report.virtualElapsedMs / 60000)} virtual min) in ${report.wallDurationMs}ms | ` +
        `standaloneSkipped=${report.standaloneSkippedCount} mergedPairs=${report.mergedPairGroups} refineRuns=${report.refinementRuns} ` +
        `keyPoolRetries=${report.translationKeyPoolRetries} goAway=${report.goAwayReconnects} outages=${report.networkOutagesRecovered} sleepJumps=${report.sleepClockJumps} ` +
        `saveRetries=${report.transientSaveFailuresRecovered} heapDelta=${(report.maxHeapDeltaBytes / (1024 * 1024)).toFixed(2)}MiB ` +
        `peakSaveQ=${report.maxSaveBacklog} peakDraftQ=${report.maxDraftBacklog} peakRefineQ=${report.maxRefinementBacklog} ` +
        `failedTranslations=${report.failedTranslations} failedRecoveries=${report.failedRecoveries} reopenParity=${report.reopenParityOk} drift=${report.elapsedDriftMs}ms`,
    );
  } finally {
    translator.dispose();
    journal.close();
    await controller.cleanup();
    fake.restore();
    await sqliteSession.cleanup();
    clock.restore();
  }
});

// ---------------------------------------------------------------------------
// TEST 2: GeminiChunks multi-hour resilience (retries, outage recovery, sleep)
// ---------------------------------------------------------------------------
test(`[${SIMULATION_LABEL}] GeminiChunks recovers from transient failures, prolonged outages, and OS sleep clock jumps`, async () => {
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
test(`[${SIMULATION_LABEL}] Endurance budget evaluator fails cleanly when elapsed time, heap, backlogs, or SQLite invariants breach limits`, () => {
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
    reopenParityOk: true,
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

  // Fresh SQLite reopen parity failure
  assert.throws(
    () =>
      assertEnduranceBudgets({
        ...passingReport,
        reopenParityOk: false,
      }),
    /reopenParityOk/,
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
test(`[${SIMULATION_LABEL}] Same-recorder Live-to-Chunked failover keeps continuous monotonic segment offsets across wall-clock jumps and preserves Retry-After wall clock`, async () => {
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

// ---------------------------------------------------------------------------
// Simulated Interruption-Matrix Harness (Clean Baseline + 5 Isolated Faults)
// ---------------------------------------------------------------------------
async function createSimulatedMatrixScenario({
  name,
  seed = 0x1001,
  translationKeys = ["sim-key-1", "sim-key-2", "sim-key-3"],
  translationConcurrency = 2,
  translationCooldownMs = 30_000,
  translateHandler,
  refineHandler,
  postBatchWrapper,
  transcribeHandler,
  failoverOptions = {},
  shouldFailConnect = () => false,
  shouldFailToken = () => false,
  failOnRefinedDrain = false,
}) {
  const rng = createSeededRng(seed);
  const clock = installVirtualClock();
  const wallStartMs = clock.realNow();
  const sqliteSession = await createDisposableSqliteSession(`matrix-${name}`);
  activeDb = sqliteSession.writerD1;

  const fake = installFakeMediaAndWebSocket({
    shouldFailConnect,
  });

  const owner = `matrix-${name}-owner`;
  const classroom = await modules.store.createClassroom(
    owner,
    `[${SIMULATION_LABEL}] Matrix Scenario: ${name}`,
  );

  const fakeIdb = createFakeIndexedDB();
  const journal = modules.createSegmentJournal(fakeIdb);

  let segments = [];
  const captured = [];
  const acknowledgedById = new Map();
  const saveQueue = new Map();
  let quarantined = [];
  let nextVersion = 0;
  let nextSeq = 0;
  let flushing = null;
  let syncPaused = false;
  let pauseSyncCount = 0;
  let peakQueueDepth = 0;
  let peakDraftBacklog = 0;
  let saveAttempts = 0;
  let saveFailures = 0;
  let quarantinedCountTotal = 0;
  let tokenCount = 0;
  let segSeq = 0;

  const translatorErrors = [];
  const modeChanges = [];
  const states = [];
  const liveErrors = [];

  const startedAt = performance.now();
  let lastOffset = 0;

  const keyPool = new modules.TranslationKeyPool(
    translationKeys,
    translationConcurrency,
    translationCooldownMs,
    {
      backoffBaseMs: 100,
      backoffMaxMs: 600,
      retryAfterMaxMs: 5_000,
      now: () => Date.now(),
      random: () => rng.next(),
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    },
  );

  function enqueue(segment, targetClassroomId = classroom.id) {
    const normalized = modules.normalizeSegmentForSave({
      id: segment.id,
      english: segment.english,
      chinese: segment.chinese,
      offset_ms: segment.offset_ms,
      translation_group: segment.translation_group,
    });
    const version = ++nextVersion;
    const seq = ++nextSeq;
    const key = modules.journalKey(targetClassroomId, normalized.id);
    saveQueue.set(normalized.id, {
      classroomId: targetClassroomId,
      segment: normalized,
      version,
      seq,
    });
    if (saveQueue.size > peakQueueDepth) {
      peakQueueDepth = saveQueue.size;
    }
    quarantined = quarantined.filter((item) => item.key !== key);
    void journal
      .putPending({
        key,
        classroomId: targetClassroomId,
        segment: normalized,
        version,
        seq,
        updatedAt: Date.now(),
      })
      .catch(() => undefined);
  }

  async function flush() {
    if (flushing) return flushing;
    if (syncPaused) return false;
    if (!saveQueue.size) return true;
    const task = (async () => {
      saveAttempts++;
      const result = await modules.flushSegmentBatch({
        queue: saveQueue,
        postBatch: async (classroomId, batchSegments) => {
          const runSave = () =>
            modules.store.saveSegments(owner, classroomId, batchSegments);
          if (postBatchWrapper) {
            await postBatchWrapper({
              classroomId,
              batchSegments,
              runSave,
              attempt: saveAttempts,
            });
          } else {
            await runSave();
          }
        },
        onAck: async (item) => {
          await journal.ackPending(
            item.classroomId,
            item.segment.id,
            item.version,
          );
          if (saveQueue.get(item.segment.id)?.version === item.version) {
            saveQueue.delete(item.segment.id);
          }
          if (item.classroomId === classroom.id) {
            acknowledgedById.set(item.segment.id, item.segment);
          }
        },
        onQuarantine: async (item, statusCode, reason) => {
          if (saveQueue.get(item.segment.id)?.version !== item.version) {
            return false;
          }
          const entry = {
            key: modules.journalKey(item.classroomId, item.segment.id),
            classroomId: item.classroomId,
            segment: item.segment,
            status: statusCode,
            reason,
            quarantinedAt: Date.now(),
          };
          const moved = await journal.quarantinePending(entry, item.version);
          if (!moved) return false;
          if (saveQueue.get(item.segment.id)?.version === item.version) {
            saveQueue.delete(item.segment.id);
          }
          quarantined = [
            ...quarantined.filter((q) => q.key !== entry.key),
            entry,
          ];
          quarantinedCountTotal++;
          return true;
        },
      });
      if (result.pauseSync) {
        syncPaused = true;
        pauseSyncCount++;
        saveFailures++;
        return false;
      }
      if (!result.ok) {
        saveFailures++;
      }
      return result.ok;
    })().finally(() => {
      flushing = null;
    });
    flushing = task;
    return task;
  }

  async function drainAllSaves(targets) {
    return modules.drainSaves(
      () => saveQueue,
      flush,
      () => !!flushing,
      targets,
    );
  }

  async function requeueQuarantined(transformSegment) {
    const targets = [...quarantined];
    for (const item of targets) {
      const nextSeg = transformSegment
        ? transformSegment(item.segment)
        : item.segment;
      const normalized = modules.normalizeSegmentForSave(nextSeg);
      const version = ++nextVersion;
      const seq = ++nextSeq;
      const pendingEntry = {
        key: modules.journalKey(item.classroomId, normalized.id),
        classroomId: item.classroomId,
        segment: normalized,
        version,
        seq,
        updatedAt: Date.now(),
      };
      const res = await journal.restoreQuarantined(pendingEntry);
      if (res.restored) {
        saveQueue.set(normalized.id, {
          classroomId: pendingEntry.classroomId,
          segment: pendingEntry.segment,
          version: pendingEntry.version,
          seq: pendingEntry.seq,
        });
        if (saveQueue.size > peakQueueDepth) {
          peakQueueDepth = saveQueue.size;
        }
      }
      quarantined = quarantined.filter((q) => q.key !== item.key);
    }
  }

  const translator = new modules.FastTranslator(
    {
      concurrency: () => keyPool.concurrency,
      snapshot: () => segments,
      translate: async (fragment, context, lookback) => {
        return keyPool.run(async (key) => {
          if (translateHandler) {
            return translateHandler({ fragment, context, lookback, key });
          }
          await new Promise((resolve) => setTimeout(resolve, 40));
          return `初译：${fragment.text.slice(0, 48)}`;
        });
      },
      refine: async (window) => {
        return keyPool.run(async (key) => {
          if (refineHandler) {
            return refineHandler({ window, key });
          }
          await new Promise((resolve) => setTimeout(resolve, 40));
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
        });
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
        if (updated) {
          enqueue(updated);
          void flush();
        }
      },
      onRefined: async (window, groups) => {
        if (!modules.snapshotMatches(segments, window.expected)) return false;
        const included = new Set(window.expected.map((r) => r.id));
        const drained = await drainAllSaves(included);
        if (!drained) {
          if (failOnRefinedDrain) {
            throw new Error("初译尚未保存，保留现有译文，请先重试同步。");
          }
          return false;
        }
        if (!modules.snapshotMatches(segments, window.expected)) return false;
        await modules.store.refineTranslations(
          owner,
          classroom.id,
          window.expected,
          groups,
        );
        segments = modules.applyRefinement(segments, window.expected, groups);
        const updatedById = new Map(segments.map((row) => [row.id, row]));
        for (const r of window.expected) {
          const updatedRow = updatedById.get(r.id);
          if (updatedRow) {
            acknowledgedById.set(r.id, modules.normalizeSegmentForSave(updatedRow));
          }
        }
        return true;
      },
      onPending: (drafts) => {
        if (drafts > peakDraftBacklog) peakDraftBacklog = drafts;
      },
      onError: (message, ids, stage) => {
        translatorErrors.push({ message, ids, stage, at: Date.now() });
        segments = segments.map((s) =>
          ids.includes(s.id)
            ? {
                ...s,
                ...(stage === "draft"
                  ? { translationError: true }
                  : { refinementError: true }),
              }
            : s,
        );
      },
    },
    { debounce: 1500, maxWait: 6000 },
  );

  const controller = new modules.GeminiFailoverController(
    {
      token: async () => {
        if (shouldFailToken()) {
          throw new Error("Simulated token fetch failure");
        }
        return {
          token: `tok-${name}-${++tokenCount}`,
          model: "gemini-3.5-transcribe-live",
          config: {},
        };
      },
      transcribe: async (audio, prev) => {
        if (transcribeHandler) return transcribeHandler(audio, prev);
        return "";
      },
      onFinal: (text, at) => {
        if (!text.trim()) return;
        const id = `seg-${String(++segSeq).padStart(4, "0")}`;
        const deltaMs = Math.max(0, (at ?? performance.now()) - startedAt);
        const offsetMs = modules.clampSegmentOffset(
          Math.max(lastOffset, Math.round(deltaMs)),
        );
        lastOffset = offsetMs;
        const segment = {
          id,
          offset_ms: offsetMs,
          english: text.trim(),
          chinese: "",
        };
        captured.push({
          id: segment.id,
          offset_ms: segment.offset_ms,
          english: segment.english,
        });
        segments = [...segments, segment];
        enqueue(segment);
        void flush();
        translator.append({ id: segment.id, text: segment.english });
      },
      onInterim: () => {},
      onState: (s) => states.push(s),
      onLevel: () => {},
      onError: (msg) => liveErrors.push(msg),
      onModeChange: (state) => modeChanges.push(state),
    },
    {
      preferredMode: "live",
      maxProbes: 3,
      probeIntervalsMs: [1_000, 2_000, 4_000],
      ...failoverOptions,
    },
  );

  function logMatrixReport(report) {
    console.log(
      `PASS [${SIMULATION_LABEL}] matrix=${report.scenario} wall=${report.wallDurationMs}ms | ` +
        `captured=${report.capturedSegments} ack=${report.acknowledgedSegments} reopened=${report.reopenedSqliteSegments} ` +
        `gaps=${report.gapsPerExpectedFinalizedSegment} peakSaveQ=${report.peakQueueDepth} peakDraftQ=${report.peakDraftBacklog} ` +
        `reconnectMs=${report.reconnectRecoveryMs ?? "n/a"} failedTranslations=${report.failedTranslations} ` +
        `failedRecoveries=${report.failedRecoveries} quarantined=${report.quarantinedSegments} ` +
        `pendingJournal=${report.pendingJournalAtStop} reopenParity=${report.reopenParityOk}`,
    );
  }

  return {
    rng,
    clock,
    wallStartMs,
    sqliteSession,
    fake,
    owner,
    classroom,
    fakeIdb,
    journal,
    keyPool,
    translator,
    controller,
    captured,
    acknowledgedById,
    saveQueue,
    translatorErrors,
    modeChanges,
    states,
    liveErrors,
    getSegments: () => segments,
    getQuarantined: () => quarantined,
    getSyncPaused: () => syncPaused,
    setSyncPaused: (val) => {
      syncPaused = val;
    },
    getMetrics: () => ({
      wallDurationMs: clock.realNow() - wallStartMs,
      peakQueueDepth,
      peakDraftBacklog,
      saveAttempts,
      saveFailures,
      pauseSyncCount,
      quarantinedCountTotal,
    }),
    enqueue,
    flush,
    drainAllSaves,
    requeueQuarantined,
    logMatrixReport,
    async cleanup() {
      translator.dispose();
      keyPool.dispose();
      journal.close();
      await controller.cleanup();
      fake.restore();
      await sqliteSession.cleanup();
      clock.restore();
    },
  };
}

// ---------------------------------------------------------------------------
// MATRIX 0 (Clean Baseline): No injected faults
// ---------------------------------------------------------------------------
test(`[${SIMULATION_LABEL}] Interruption Matrix 0 (Clean Baseline): zero faults, clean finalization, and full file-backed SQLite reopen parity`, async () => {
  const ctx = await createSimulatedMatrixScenario({
    name: "clean-baseline",
    seed: 0x2000,
  });

  try {
    await ctx.controller.start();
    await ctx.clock.flushMicrotasks(12);

    const EXPECTED_SEGMENTS = 24;
    for (let i = 0; i < EXPECTED_SEGMENTS; i++) {
      await ctx.clock.advance(1_200);
      ctx.fake.emitFrame(0.35);
      const utterance = makeUtterance(i, ctx.rng);
      ctx.fake.activeSocket().receive({
        serverContent: { inputTranscription: { text: utterance.text } },
      });
      await ctx.clock.flushMicrotasks(12);
    }

    await awaitWithClock(ctx.clock, ctx.controller.stop(), { stepMs: 200 });
    await awaitWithClock(ctx.clock, ctx.translator.finish(), { stepMs: 200 });
    await ctx.clock.advance(2_000);
    const drained = await ctx.drainAllSaves();
    assert.equal(drained, true, "Clean baseline save queue must drain completely");

    const pendingJournalAtStop = (
      await ctx.journal.listPendingForClassroom(ctx.classroom.id)
    ).length;
    const reopen = await verifyFreshSqliteReopenParity({
      sqliteSession: ctx.sqliteSession,
      owner: ctx.owner,
      classroomId: ctx.classroom.id,
      captured: ctx.captured,
      acknowledgedById: ctx.acknowledgedById,
    });
    const mediaStats = ctx.fake.stats();
    const metrics = ctx.getMetrics();

    const report = {
      scenario: "clean-baseline",
      simulationMode: "accelerated-virtual-clock",
      wallDurationMs: metrics.wallDurationMs,
      capturedSegments: ctx.captured.length,
      acknowledgedSegments: ctx.acknowledgedById.size,
      reopenedSqliteSegments: reopen.sqliteTotalRows,
      gapsPerExpectedFinalizedSegment: EXPECTED_SEGMENTS - reopen.sqliteTotalRows,
      peakQueueDepth: metrics.peakQueueDepth,
      peakDraftBacklog: metrics.peakDraftBacklog,
      reconnectRecoveryMs: null,
      failedTranslations: ctx.translatorErrors.length,
      failedRecoveries: reopen.ok ? 0 : 1,
      quarantinedSegments: metrics.quarantinedCountTotal,
      pendingJournalAtStop,
      reopenParityOk: reopen.ok,
    };

    assert.equal(report.capturedSegments, EXPECTED_SEGMENTS);
    assert.equal(report.acknowledgedSegments, EXPECTED_SEGMENTS);
    assert.equal(report.reopenedSqliteSegments, EXPECTED_SEGMENTS);
    assert.equal(report.gapsPerExpectedFinalizedSegment, 0);
    assert.equal(report.failedTranslations, 0);
    assert.equal(report.failedRecoveries, 0);
    assert.equal(report.pendingJournalAtStop, 0);
    assert.equal(report.reopenParityOk, true, reopen.mismatches.join("; "));
    assert.equal(mediaStats.maxConcurrentAudioContexts, 1);
    assert.equal(mediaStats.audioContextsCreated, mediaStats.audioContextsClosed);

    ctx.logMatrixReport(report);
  } finally {
    await ctx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// MATRIX 1 (Fault 1): Isolated transient disconnect during speech
// ---------------------------------------------------------------------------
test(`[${SIMULATION_LABEL}] Interruption Matrix 1 (Fault: Transient Disconnect): single capture ownership, failover/reconnect recovery, and durable post-reconnect latency`, async () => {
  let networkDown = false;
  let chunkCalls = 0;

  const ctx = await createSimulatedMatrixScenario({
    name: "transient-disconnect",
    seed: 0x2001,
    shouldFailConnect: () => networkDown,
    shouldFailToken: () => networkDown,
    transcribeHandler: async () => {
      chunkCalls++;
      return `Fallback chunk segment ${chunkCalls} captured during live disconnect.`;
    },
    failoverOptions: {
      preferredMode: "live",
      maxProbes: 3,
      probeIntervalsMs: [1_000, 2_000, 4_000],
    },
  });

  try {
    await ctx.controller.start();
    await ctx.clock.flushMicrotasks(12);

    // Emit 4 live segments before disconnect
    for (let i = 0; i < 4; i++) {
      await ctx.clock.advance(1_000);
      ctx.fake.emitFrame(0.35);
      ctx.fake.activeSocket().receive({
        serverContent: {
          inputTranscription: {
            text: `Pre-disconnect segment ${i + 1} explains matrix decomposition.`,
          },
        },
      });
      await ctx.clock.flushMicrotasks(12);
    }
    const preDisconnectCount = ctx.captured.length;
    assert.equal(preDisconnectCount, 4);

    // Inject transient network drop during active speech -> trigger failover to chunks
    const disconnectAtMs = performance.now();
    networkDown = true;
    ctx.fake.activeSocket().close();
    for (let f = 0; f < 100 && !ctx.controller.isFallbackActive; f++) {
      await ctx.clock.advance(128);
      ctx.fake.emitFrame(0.3, 4096);
      await ctx.clock.flushMicrotasks(8);
    }
    await ctx.clock.flushMicrotasks(16);

    assert.equal(
      ctx.controller.isFallbackActive,
      true,
      "GeminiFailoverController must enter chunked fallback during live disconnect",
    );
    assert.equal(
      ctx.fake.stats().maxConcurrentAudioContexts,
      1,
      "Single capture ownership must hold across live-to-chunks handoff",
    );

    // Restore network and allow probe loop to hand back to Live mode
    networkDown = false;
    await ctx.clock.advance(3_000);
    await ctx.clock.flushMicrotasks(16);
    assert.equal(
      ctx.controller.isFallbackActive,
      false,
      "GeminiFailoverController probe loop must recover back to Live mode",
    );
    assert.equal(
      ctx.fake.stats().maxConcurrentAudioContexts,
      1,
      "Single capture ownership must hold across chunks-to-live handoff",
    );

    // Emit first post-reconnect segment on the recovered Live socket and measure time to durable ACK
    const postReconnectText =
      "First post-reconnect segment after live recovery.";
    ctx.fake.activeSocket().receive({
      serverContent: { inputTranscription: { text: postReconnectText } },
    });
    await ctx.clock.flushMicrotasks(12);
    await ctx.drainAllSaves();

    const postSeg = ctx.captured.find((s) => s.english === postReconnectText);
    assert.ok(postSeg, "Post-reconnect segment must be captured");
    assert.ok(
      ctx.acknowledgedById.has(postSeg.id),
      "Post-reconnect segment must be durably acknowledged",
    );
    const reconnectRecoveryMs = Math.round(performance.now() - disconnectAtMs);
    assert.ok(reconnectRecoveryMs > 0, "reconnectRecoveryMs must be positive");

    // Emit 3 more post-reconnect segments
    for (let i = 0; i < 3; i++) {
      await ctx.clock.advance(1_000);
      ctx.fake.emitFrame(0.35);
      ctx.fake.activeSocket().receive({
        serverContent: {
          inputTranscription: {
            text: `Post-reconnect segment ${i + 2} continues the proof cleanly.`,
          },
        },
      });
      await ctx.clock.flushMicrotasks(12);
    }

    await awaitWithClock(ctx.clock, ctx.controller.stop(), { stepMs: 200 });
    await awaitWithClock(ctx.clock, ctx.translator.finish(), { stepMs: 200 });
    await ctx.clock.advance(2_000);
    assert.equal(await ctx.drainAllSaves(), true);

    const pendingJournalAtStop = (
      await ctx.journal.listPendingForClassroom(ctx.classroom.id)
    ).length;
    const reopen = await verifyFreshSqliteReopenParity({
      sqliteSession: ctx.sqliteSession,
      owner: ctx.owner,
      classroomId: ctx.classroom.id,
      captured: ctx.captured,
      acknowledgedById: ctx.acknowledgedById,
    });
    const mediaStats = ctx.fake.stats();
    const metrics = ctx.getMetrics();

    const report = {
      scenario: "transient-disconnect",
      simulationMode: "accelerated-virtual-clock",
      wallDurationMs: metrics.wallDurationMs,
      capturedSegments: ctx.captured.length,
      acknowledgedSegments: ctx.acknowledgedById.size,
      reopenedSqliteSegments: reopen.sqliteTotalRows,
      gapsPerExpectedFinalizedSegment: ctx.captured.length - reopen.sqliteTotalRows,
      peakQueueDepth: metrics.peakQueueDepth,
      peakDraftBacklog: metrics.peakDraftBacklog,
      reconnectRecoveryMs,
      failedTranslations: ctx.translatorErrors.length,
      failedRecoveries: reopen.ok && !ctx.controller.isFallbackActive ? 0 : 1,
      quarantinedSegments: metrics.quarantinedCountTotal,
      pendingJournalAtStop,
      reopenParityOk: reopen.ok,
    };

    assert.ok(
      report.capturedSegments >= 8,
      `Expected >=8 segments across pre-disconnect, fallback, and post-reconnect, got ${report.capturedSegments}`,
    );
    assert.equal(report.gapsPerExpectedFinalizedSegment, 0);
    assert.equal(report.failedRecoveries, 0);
    assert.equal(report.pendingJournalAtStop, 0);
    assert.equal(report.reopenParityOk, true, reopen.mismatches.join("; "));
    assert.equal(mediaStats.maxConcurrentAudioContexts, 1);
    assert.equal(mediaStats.audioContextsCreated, mediaStats.audioContextsClosed);

    ctx.logMatrixReport(report);
  } finally {
    await ctx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// MATRIX 2 (Fault 2): Isolated slow translation burst (2-5s latency)
// ---------------------------------------------------------------------------
test(`[${SIMULATION_LABEL}] Interruption Matrix 2 (Fault: Slow Translation Burst 2-5s): tracks real draft backlog growth and drains cleanly`, async () => {
  let translateIdx = 0;

  const ctx = await createSimulatedMatrixScenario({
    name: "slow-translation-burst",
    seed: 0x2002,
    translationKeys: ["slow-key-1", "slow-key-2"],
    translationConcurrency: 2,
    translateHandler: async ({ fragment }) => {
      translateIdx++;
      // Deterministic 2,000ms - 5,000ms slow translation latency during burst
      const delayMs = 2_000 + ((translateIdx * 750) % 3_001);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      return `慢译：${fragment.text.slice(0, 40)}`;
    },
  });

  try {
    await ctx.controller.start();
    await ctx.clock.flushMicrotasks(12);

    // Emit a rapid burst of 20 utterances spaced 350ms apart while translations take 2-5s
    const BURST_SEGMENTS = 20;
    for (let i = 0; i < BURST_SEGMENTS; i++) {
      await ctx.clock.advance(350);
      ctx.fake.emitFrame(0.35);
      ctx.fake.activeSocket().receive({
        serverContent: {
          inputTranscription: {
            text: `Slow burst segment ${i + 1}: Analyzing queue depth under provider latency.`,
          },
        },
      });
      await ctx.clock.flushMicrotasks(8);
    }

    await awaitWithClock(ctx.clock, ctx.controller.stop(), { stepMs: 250 });
    await awaitWithClock(ctx.clock, ctx.translator.finish(), {
      stepMs: 250,
      maxVirtualMs: 120_000,
    });
    await ctx.clock.advance(2_000);
    assert.equal(await ctx.drainAllSaves(), true);

    const pendingJournalAtStop = (
      await ctx.journal.listPendingForClassroom(ctx.classroom.id)
    ).length;
    const reopen = await verifyFreshSqliteReopenParity({
      sqliteSession: ctx.sqliteSession,
      owner: ctx.owner,
      classroomId: ctx.classroom.id,
      captured: ctx.captured,
      acknowledgedById: ctx.acknowledgedById,
    });
    const metrics = ctx.getMetrics();

    const report = {
      scenario: "slow-translation-burst",
      simulationMode: "accelerated-virtual-clock",
      wallDurationMs: metrics.wallDurationMs,
      capturedSegments: ctx.captured.length,
      acknowledgedSegments: ctx.acknowledgedById.size,
      reopenedSqliteSegments: reopen.sqliteTotalRows,
      gapsPerExpectedFinalizedSegment: BURST_SEGMENTS - reopen.sqliteTotalRows,
      peakQueueDepth: metrics.peakQueueDepth,
      peakDraftBacklog: metrics.peakDraftBacklog,
      reconnectRecoveryMs: null,
      failedTranslations: ctx.translatorErrors.length,
      failedRecoveries: reopen.ok ? 0 : 1,
      quarantinedSegments: metrics.quarantinedCountTotal,
      pendingJournalAtStop,
      reopenParityOk: reopen.ok,
    };

    assert.equal(report.capturedSegments, BURST_SEGMENTS);
    assert.equal(report.reopenedSqliteSegments, BURST_SEGMENTS);
    assert.equal(report.gapsPerExpectedFinalizedSegment, 0);
    assert.ok(
      report.peakDraftBacklog >= 10,
      `Slow 2-5s burst must build observable draft backlog (>=10), got ${report.peakDraftBacklog}`,
    );
    assert.ok(
      report.peakDraftBacklog <= DEFAULT_BUDGETS.maxDraftBacklog,
      `Peak draft backlog ${report.peakDraftBacklog} exceeded budget ${DEFAULT_BUDGETS.maxDraftBacklog}`,
    );
    assert.equal(report.failedTranslations, 0);
    assert.equal(report.failedRecoveries, 0);
    assert.equal(report.pendingJournalAtStop, 0);
    assert.equal(report.reopenParityOk, true, reopen.mismatches.join("; "));
    assert.ok(
      reopen.dbRows.every((row) => row.chinese.startsWith("慢译：")),
      "Every segment must have its persisted slow-burst translation after reopen",
    );

    ctx.logMatrixReport(report);
  } finally {
    await ctx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// MATRIX 3 (Fault 3): Isolated HTTP 429 and 500 translation error burst
// ---------------------------------------------------------------------------
test(`[${SIMULATION_LABEL}] Interruption Matrix 3 (Fault: HTTP 429 & 500 Translation Burst): exercises TranslationKeyPool rotation, transient cooldown recovery without terminal error, and budget-exceeded error visibility`, async () => {
  // Part 1: Transient cooldown within wait/drain budget recovers automatically without a terminal draft error.
  let injectBurstErrors = true;
  let error429Injected = 0;
  let error500Injected = 0;

  const ctx = await createSimulatedMatrixScenario({
    name: "translation-429-500-burst",
    seed: 0x2003,
    translationKeys: ["burst-key-1", "burst-key-2"],
    translationConcurrency: 2,
    translationCooldownMs: 10_000,
    translateHandler: async ({ fragment, key }) => {
      if (injectBurstErrors) {
        if (key === "burst-key-1") {
          error429Injected++;
          const err = new Error("Simulated HTTP 429 rate limit");
          err.status = 429;
          err.headers = { "Retry-After": "2" };
          throw err;
        }
        error500Injected++;
        const err = new Error("Simulated HTTP 500 upstream error");
        err.status = 500;
        throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, 60));
      return `恢复译文：${fragment.text.slice(0, 40)}`;
    },
  });

  try {
    await ctx.controller.start();
    await ctx.clock.flushMicrotasks(12);

    // Phase A: Both keys hit 429/500 during transient burst -> TranslationKeyPool cools down
    // and FastTranslator retries automatically without surfacing a premature terminal draft error.
    const TOTAL_SEGMENTS = 12;
    for (let i = 0; i < 6; i++) {
      await ctx.clock.advance(400);
      ctx.fake.emitFrame(0.35);
      ctx.fake.activeSocket().receive({
        serverContent: {
          inputTranscription: {
            text: `Error burst segment ${i + 1}: Testing key pool 429 and 500 handling.`,
          },
        },
      });
      await ctx.clock.flushMicrotasks(12);
    }

    assert.ok(error429Injected >= 1, "HTTP 429 must be injected into TranslationKeyPool");
    assert.ok(error500Injected >= 1, "HTTP 500 must be injected into TranslationKeyPool");
    assert.equal(
      ctx.translatorErrors.filter((e) => e.stage === "draft").length,
      0,
      "Transient cooldown within wait/retry budget must not surface a premature terminal draft error",
    );

    // Phase B: Provider recovers and cooldown expires -> queued/retrying segments recover automatically
    // and post-burst segments translate cleanly without terminal errors.
    injectBurstErrors = false;
    await ctx.clock.advance(3_000);
    await ctx.clock.flushMicrotasks(16);
    for (let i = 6; i < TOTAL_SEGMENTS; i++) {
      await ctx.clock.advance(500);
      ctx.fake.emitFrame(0.35);
      ctx.fake.activeSocket().receive({
        serverContent: {
          inputTranscription: {
            text: `Post-burst segment ${i + 1}: Provider recovered after cooldown window.`,
          },
        },
      });
      await ctx.clock.flushMicrotasks(12);
    }

    await awaitWithClock(ctx.clock, ctx.controller.stop(), { stepMs: 200 });
    await awaitWithClock(ctx.clock, ctx.translator.finish(), {
      stepMs: 200,
      maxVirtualMs: 30_000,
    });
    await ctx.clock.advance(2_000);
    assert.equal(await ctx.drainAllSaves(), true);

    const transientDraftErrors = ctx.translatorErrors.filter(
      (e) => e.stage === "draft",
    ).length;
    const pendingJournalAtStop = (
      await ctx.journal.listPendingForClassroom(ctx.classroom.id)
    ).length;
    const reopen = await verifyFreshSqliteReopenParity({
      sqliteSession: ctx.sqliteSession,
      owner: ctx.owner,
      classroomId: ctx.classroom.id,
      captured: ctx.captured,
      acknowledgedById: ctx.acknowledgedById,
    });
    const untranslatedAfterRecovery = reopen.dbRows.filter(
      (row) => !row.chinese.trim(),
    ).length;
    const metrics = ctx.getMetrics();

    const report = {
      scenario: "translation-429-500-burst",
      simulationMode: "accelerated-virtual-clock",
      wallDurationMs: metrics.wallDurationMs,
      capturedSegments: ctx.captured.length,
      acknowledgedSegments: ctx.acknowledgedById.size,
      reopenedSqliteSegments: reopen.sqliteTotalRows,
      gapsPerExpectedFinalizedSegment: TOTAL_SEGMENTS - reopen.sqliteTotalRows,
      peakQueueDepth: metrics.peakQueueDepth,
      peakDraftBacklog: metrics.peakDraftBacklog,
      reconnectRecoveryMs: null,
      failedTranslations: transientDraftErrors,
      failedRecoveries: untranslatedAfterRecovery + (reopen.ok ? 0 : 1),
      quarantinedSegments: metrics.quarantinedCountTotal,
      pendingJournalAtStop,
      reopenParityOk: reopen.ok,
    };

    assert.equal(report.capturedSegments, TOTAL_SEGMENTS);
    assert.equal(report.reopenedSqliteSegments, TOTAL_SEGMENTS);
    assert.equal(report.gapsPerExpectedFinalizedSegment, 0);
    assert.equal(
      report.failedTranslations,
      0,
      "Transient cooldown recovery must succeed without reporting a terminal draft error",
    );
    assert.equal(
      report.failedRecoveries,
      0,
      "All transient 429/500 drafts must recover automatically after cooldown expires",
    );
    assert.ok(
      reopen.dbRows.every(
        (row) =>
          row.chinese.startsWith("恢复译文：") ||
          row.chinese.startsWith("润色"),
      ),
      "Every segment must persist its recovered translation after transient cooldown",
    );
    assert.equal(report.pendingJournalAtStop, 0);
    assert.equal(report.reopenParityOk, true, reopen.mismatches.join("; "));

    ctx.logMatrixReport(report);
  } finally {
    await ctx.cleanup();
  }

  // Part 2: Cooldown exceeding wait/drain budget must still surface a real draft translation error.
  let budget429Injected = 0;
  let budget503Injected = 0;
  const budgetCtx = await createSimulatedMatrixScenario({
    name: "translation-cooldown-budget-exceeded",
    seed: 0x20031,
    translationKeys: ["budget-key-1", "budget-key-2"],
    translationConcurrency: 2,
    translationCooldownMs: 30_000,
    translateHandler: async ({ key }) => {
      if (key === "budget-key-1") {
        budget429Injected++;
        const err = new Error("Simulated prolonged HTTP 429 rate limit");
        err.status = 429;
        err.headers = { "Retry-After": "25" };
        throw err;
      }
      budget503Injected++;
      const err = new Error("Simulated prolonged HTTP 503 outage");
      err.status = 503;
      err.headers = { "Retry-After": "25" };
      throw err;
    },
  });

  try {
    await budgetCtx.controller.start();
    await budgetCtx.clock.flushMicrotasks(12);

    const BUDGET_SEGMENTS = 4;
    for (let i = 0; i < BUDGET_SEGMENTS; i++) {
      await budgetCtx.clock.advance(400);
      budgetCtx.fake.emitFrame(0.35);
      budgetCtx.fake.activeSocket().receive({
        serverContent: {
          inputTranscription: {
            text: `Cooldown budget segment ${i + 1}: Provider Retry-After exceeds wait and finish drain budgets.`,
          },
        },
      });
      await budgetCtx.clock.flushMicrotasks(12);
    }

    await awaitWithClock(budgetCtx.clock, budgetCtx.controller.stop(), {
      stepMs: 200,
    });
    await awaitWithClock(budgetCtx.clock, budgetCtx.translator.finish(), {
      stepMs: 200,
      maxVirtualMs: 30_000,
    });
    await budgetCtx.clock.advance(1_000);
    assert.equal(await budgetCtx.drainAllSaves(), true);

    const exhaustedDraftErrors = budgetCtx.translatorErrors.filter(
      (e) => e.stage === "draft",
    );
    const failedSegmentCount = budgetCtx
      .getSegments()
      .filter((s) => s.translationError === true).length;
    const reopen = await verifyFreshSqliteReopenParity({
      sqliteSession: budgetCtx.sqliteSession,
      owner: budgetCtx.owner,
      classroomId: budgetCtx.classroom.id,
      captured: budgetCtx.captured,
      acknowledgedById: budgetCtx.acknowledgedById,
    });

    assert.ok(budget429Injected >= 1, "HTTP 429 must be injected in budget-exceeded scenario");
    assert.ok(budget503Injected >= 1, "HTTP 503 must be injected in budget-exceeded scenario");
    assert.ok(
      exhaustedDraftErrors.length >= 1,
      "Cooldown exceeding wait/drain budget must surface real draft translation errors instead of masking them",
    );
    assert.ok(
      exhaustedDraftErrors.some((e) => e.ids.length > 0 && Boolean(e.message)),
      "Surfaced draft error must include affected segment IDs and a non-empty message",
    );
    assert.equal(
      failedSegmentCount,
      BUDGET_SEGMENTS,
      "All untranslated segments exceeding cooldown budget must be marked with translationError: true",
    );
    assert.equal(reopen.sqliteTotalRows, BUDGET_SEGMENTS);
    assert.equal(reopen.ok, true, reopen.mismatches.join("; "));
  } finally {
    await budgetCtx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// MATRIX 4 (Fault 4): Save failure + HTTP 404 quarantine + 400/409/422 quarantine
// ---------------------------------------------------------------------------
test(`[${SIMULATION_LABEL}] Interruption Matrix 4 (Fault: Save 503, 404 Quarantine, & 400/409/422 Quarantine): verifies journal durability, split isolation, refinement drain fault handling, and quarantine restore`, async () => {
  let injectTransient503 = false;
  let inject404ClassroomId = null;
  let rejectBadPayloadId = null;
  let reject409GroupOnceId = null;
  let transient503Hits = 0;
  let status404Hits = 0;
  let status422Hits = 0;
  let status409Hits = 0;

  const ctx = await createSimulatedMatrixScenario({
    name: "save-fault-404-quarantine",
    seed: 0x2004,
    failOnRefinedDrain: true,
    postBatchWrapper: async ({ classroomId, batchSegments, runSave }) => {
      if (inject404ClassroomId && classroomId === inject404ClassroomId) {
        status404Hits++;
        const err = new Error("Classroom not found (simulated 404)");
        err.status = 404;
        throw err;
      }
      if (injectTransient503) {
        transient503Hits++;
        injectTransient503 = false;
        const err = new Error("Simulated transient 503 save failure");
        err.status = 503;
        throw err;
      }
      if (
        rejectBadPayloadId &&
        batchSegments.some((s) => s.id === rejectBadPayloadId)
      ) {
        status422Hits++;
        const err = new Error("Simulated 422 invalid segment payload");
        err.status = 422;
        throw err;
      }
      if (
        reject409GroupOnceId &&
        batchSegments.some(
          (s) => s.id === reject409GroupOnceId && s.translation_group?.length,
        )
      ) {
        status409Hits++;
        reject409GroupOnceId = null;
        const err = new Error("Simulated 409 grouped segment conflict");
        err.status = 409;
        throw err;
      }
      await runSave();
    },
  });

  try {
    await ctx.controller.start();
    await ctx.clock.flushMicrotasks(12);

    // 1. Inject HTTP 404 on ctx.classroom while an unrelated live classroom also has pending saves ->
    //    verify flushSegmentBatch quarantines the missing classroom's batch across reopening,
    //    does not pause global sync, prevents wrong-classroom replay/export, and uploads the unrelated classroom.
    const unrelatedClassroom = await modules.store.createClassroom(
      ctx.owner,
      `[${SIMULATION_LABEL}] Unrelated Live Classroom`,
    );
    inject404ClassroomId = ctx.classroom.id;
    ctx.setSyncPaused(true);
    await ctx.clock.advance(500);
    ctx.fake.activeSocket().receive({
      serverContent: {
        inputTranscription: {
          text: "Segment 1 captured while classroom returns 404 quarantine.",
        },
      },
    });
    await ctx.clock.advance(300);
    await ctx.clock.flushMicrotasks(16);

    ctx.enqueue(
      {
        id: "unrelated-seg-1",
        english: "Unrelated live classroom segment should upload despite 404.",
        chinese: "无关在线课堂字幕应在 404 隔离后继续上传。",
        offset_ms: 1000,
      },
      unrelatedClassroom.id,
    );
    await ctx.clock.flushMicrotasks(12);

    ctx.setSyncPaused(false);
    assert.equal(await ctx.drainAllSaves(), true);

    assert.ok(status404Hits >= 1, "HTTP 404 fault must be hit");
    assert.equal(
      ctx.getSyncPaused(),
      false,
      "HTTP 404 must quarantine the missing classroom without pausing global sync",
    );
    assert.equal(
      ctx.saveQueue.size,
      0,
      "Save queue must drain completely once 404 classroom is quarantined and unrelated classroom uploads",
    );

    const unrelatedPersisted = await modules.store.readClassroom(
      ctx.owner,
      unrelatedClassroom.id,
    );
    assert.deepEqual(
      unrelatedPersisted.segments.map((s) => s.id),
      ["unrelated-seg-1"],
      "Unrelated live classroom must continue uploading while deleted classroom is quarantined",
    );

    // Reopen journal against the same IndexedDB to verify quarantine durability and classroom isolation
    const reopenedJournal = modules.createSegmentJournal(ctx.fakeIdb);
    try {
      const reopenedDeletedPending =
        await reopenedJournal.listPendingForClassroom(ctx.classroom.id);
      const reopenedUnrelatedPending =
        await reopenedJournal.listPendingForClassroom(unrelatedClassroom.id);
      const reopenedDeletedQuarantined =
        await reopenedJournal.listQuarantinedForClassroom(ctx.classroom.id);
      const reopenedUnrelatedQuarantined =
        await reopenedJournal.listQuarantinedForClassroom(unrelatedClassroom.id);
      const reopenedAllQuarantined =
        await reopenedJournal.listAllQuarantined();

      assert.equal(
        reopenedDeletedPending.length,
        0,
        "Quarantined 404 segment must not remain in pending after reopening",
      );
      assert.equal(
        reopenedUnrelatedPending.length,
        0,
        "Unrelated classroom must have no leftover pending segments after upload",
      );
      assert.equal(
        reopenedDeletedQuarantined.length,
        1,
        "HTTP 404 segment must persist in quarantine across reopening",
      );
      assert.equal(reopenedDeletedQuarantined[0].segment.id, "seg-0001");
      assert.equal(reopenedDeletedQuarantined[0].status, 404);
      assert.equal(
        reopenedUnrelatedQuarantined.length,
        0,
        "Unrelated classroom must not receive deleted classroom quarantined entries",
      );
      assert.deepEqual(
        modules.filterQuarantinedForClassroom(
          reopenedAllQuarantined,
          unrelatedClassroom.id,
        ),
        [],
        "Export filter for unrelated classroom must exclude deleted classroom 404 entries",
      );
      const orphanedGroups = modules.groupOrphanedQuarantined(
        reopenedAllQuarantined,
        unrelatedClassroom.id,
      );
      assert.equal(orphanedGroups.length, 1);
      assert.equal(orphanedGroups[0].classroomId, ctx.classroom.id);
      assert.deepEqual(
        orphanedGroups[0].items.map((item) => item.segment.id),
        ["seg-0001"],
      );
      const unrelatedReplayed = modules.mergePendingSegments(
        unrelatedPersisted.segments,
        reopenedUnrelatedPending,
      );
      assert.deepEqual(
        unrelatedReplayed.map((s) => s.id),
        ["unrelated-seg-1"],
        "Deleted classroom 404 segments must not replay into unrelated classroom",
      );
    } finally {
      reopenedJournal.close();
    }

    // Clear 404 (simulate classroom restoration) and retry quarantined segment 1 -> persists cleanly
    inject404ClassroomId = null;
    await ctx.requeueQuarantined();
    assert.equal(await ctx.drainAllSaves(), true);
    assert.equal(
      (await ctx.journal.listQuarantinedForClassroom(ctx.classroom.id)).length,
      0,
      "Quarantine store must be empty after restoring 404 classroom segment",
    );
    assert.ok(ctx.acknowledgedById.has("seg-0001"));

    // 2. Inject splittable 422 on one segment inside a multi-segment batch ->
    //    verify flushSegmentBatch binary-splits, acknowledges healthy siblings, and quarantines only the bad segment
    ctx.setSyncPaused(true); // Batch 3 segments together before flushing
    for (let i = 2; i <= 4; i++) {
      await ctx.clock.advance(400);
      ctx.fake.activeSocket().receive({
        serverContent: {
          inputTranscription: {
            text: `Batch segment ${i} testing binary split and quarantine isolation.`,
          },
        },
      });
      await ctx.clock.flushMicrotasks(12);
    }
    await ctx.clock.advance(500);
    rejectBadPayloadId = "seg-0003";
    ctx.setSyncPaused(false);
    assert.equal(await ctx.drainAllSaves(), true);

    assert.ok(status422Hits >= 2, "422 must trigger binary split + single-segment probe");
    assert.ok(
      ctx.acknowledgedById.has("seg-0002") && ctx.acknowledgedById.has("seg-0004"),
      "Healthy siblings seg-0002 and seg-0004 must be acknowledged despite seg-0003 422",
    );
    const quarantinedRows = await ctx.journal.listQuarantinedForClassroom(
      ctx.classroom.id,
    );
    assert.equal(quarantinedRows.length, 1);
    assert.equal(quarantinedRows[0].segment.id, "seg-0003");
    assert.equal(quarantinedRows[0].status, 422);

    // Restore quarantined segment after payload repair and verify it flushes cleanly
    rejectBadPayloadId = null;
    await ctx.requeueQuarantined();
    assert.equal(await ctx.drainAllSaves(), true);
    assert.equal(
      (await ctx.journal.listQuarantinedForClassroom(ctx.classroom.id)).length,
      0,
      "Quarantine store must be empty after restoreQuarantined + flush",
    );
    assert.ok(ctx.acknowledgedById.has("seg-0003"));

    // 3. Inject splittable HTTP 409 on a grouped segment -> flushSegmentBatch strips translation_group and retries
    reject409GroupOnceId = "seg-0004";
    const seg4 = ctx.getSegments().find((s) => s.id === "seg-0004");
    ctx.enqueue({
      ...seg4,
      translation_group: ["seg-0004", "seg-missing"],
    });
    assert.equal(await ctx.drainAllSaves(), true);
    assert.equal(status409Hits, 1, "HTTP 409 must trigger stripped-group single-segment retry");

    // 4. Keep save faults enabled during refinement drainSaves:
    //    Emit an unfinished fragment pair, inject transient 503 during refinement drain, then retry refinement
    ctx.setSyncPaused(true);
    await ctx.clock.advance(400);
    ctx.fake.activeSocket().receive({
      serverContent: {
        inputTranscription: {
          text: "In segment 5 we analyze save faults during refinement because",
        },
      },
    });
    await ctx.clock.advance(400);
    ctx.fake.activeSocket().receive({
      serverContent: {
        inputTranscription: {
          text: "refinement drains must not silently bypass save fault handling.",
        },
      },
    });
    await ctx.clock.advance(300);
    // Unpause sync but arm a transient 503 so refinement drainSaves hits it
    ctx.setSyncPaused(false);
    injectTransient503 = true;
    await ctx.clock.advance(2_000);
    await ctx.clock.flushMicrotasks(16);

    assert.ok(
      transient503Hits >= 1,
      "Transient 503 must be hit during refinement drainSaves",
    );
    // Retry refinement after transient 503 cleared
    ctx.translator.retryRefinements(["seg-0005", "seg-0006"]);
    await awaitWithClock(ctx.clock, ctx.controller.stop(), { stepMs: 200 });
    await awaitWithClock(ctx.clock, ctx.translator.finish(), { stepMs: 200 });
    await ctx.clock.advance(2_000);
    assert.equal(await ctx.drainAllSaves(), true);

    const pendingJournalAtStop = (
      await ctx.journal.listPendingForClassroom(ctx.classroom.id)
    ).length;
    const reopen = await verifyFreshSqliteReopenParity({
      sqliteSession: ctx.sqliteSession,
      owner: ctx.owner,
      classroomId: ctx.classroom.id,
      captured: ctx.captured,
      acknowledgedById: ctx.acknowledgedById,
    });
    const metrics = ctx.getMetrics();

    const report = {
      scenario: "save-fault-404-quarantine",
      simulationMode: "accelerated-virtual-clock",
      wallDurationMs: metrics.wallDurationMs,
      capturedSegments: ctx.captured.length,
      acknowledgedSegments: ctx.acknowledgedById.size,
      reopenedSqliteSegments: reopen.sqliteTotalRows,
      gapsPerExpectedFinalizedSegment: ctx.captured.length - reopen.sqliteTotalRows,
      peakQueueDepth: metrics.peakQueueDepth,
      peakDraftBacklog: metrics.peakDraftBacklog,
      reconnectRecoveryMs: null,
      failedTranslations: ctx.translatorErrors.filter((e) => e.stage === "draft").length,
      failedRecoveries: reopen.ok ? 0 : 1,
      quarantinedSegments: metrics.quarantinedCountTotal,
      pendingJournalAtStop,
      reopenParityOk: reopen.ok,
    };

    assert.equal(report.capturedSegments, 6);
    assert.equal(report.reopenedSqliteSegments, 6);
    assert.equal(report.gapsPerExpectedFinalizedSegment, 0);
    assert.equal(report.quarantinedSegments, 2);
    assert.equal(report.failedRecoveries, 0);
    assert.equal(report.pendingJournalAtStop, 0);
    assert.equal(report.reopenParityOk, true, reopen.mismatches.join("; "));

    ctx.logMatrixReport(report);
  } finally {
    await ctx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// MATRIX 5 (Fault 5): Stop while last segment and translation are pending
// ---------------------------------------------------------------------------
test(`[${SIMULATION_LABEL}] Interruption Matrix 5 (Fault: Stop While Last Segment & Translation Pending): verifies finalization boundary, unsaved journal visibility, and clean reopen parity`, async () => {
  const ctx = await createSimulatedMatrixScenario({
    name: "stop-while-pending",
    seed: 0x2005,
    translationKeys: ["stop-key-1"],
    translationConcurrency: 1,
    translateHandler: async ({ fragment }) => {
      // Make the final segment's translation slow (3,500ms) so stop occurs while it is still pending
      const delayMs = fragment.id === "seg-0005" ? 3_500 : 80;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      return `终态译文：${fragment.text.slice(0, 40)}`;
    },
  });

  try {
    await ctx.controller.start();
    await ctx.clock.flushMicrotasks(12);

    // Emit 4 normal segments first
    for (let i = 1; i <= 4; i++) {
      await ctx.clock.advance(500);
      ctx.fake.emitFrame(0.35);
      ctx.fake.activeSocket().receive({
        serverContent: {
          inputTranscription: {
            text: `Pre-stop segment ${i} finishes translating before stop.`,
          },
        },
      });
      await ctx.clock.flushMicrotasks(12);
    }
    await ctx.clock.advance(500);
    assert.equal(await ctx.drainAllSaves(), true);

    // Pause save sync right before emitting the final segment so both save & translation are pending at stop()
    ctx.setSyncPaused(true);
    await ctx.clock.advance(300);
    ctx.fake.activeSocket().receive({
      serverContent: {
        inputTranscription: {
          text: "Final segment 5 emitted immediately before user clicks stop.",
        },
      },
    });
    await ctx.clock.flushMicrotasks(8);

    // Trigger stop immediately while seg-0005 translation (3.5s) AND save are still pending
    await awaitWithClock(ctx.clock, ctx.controller.stop(), { stepMs: 100 });

    // Boundary check 1: Immediately after controller.stop() while sync is still paused:
    // - seg-0005 is NOT yet acknowledged in SQLite, AND is visible in createSegmentJournal pending store
    // - mergePendingSegments() exposes the unsaved segment to a fresh client view
    const pendingAtStopBoundary = await ctx.journal.listPendingForClassroom(
      ctx.classroom.id,
    );
    assert.ok(
      pendingAtStopBoundary.some((e) => e.segment.id === "seg-0005"),
      "Unsaved final segment must be visible in createSegmentJournal immediately at stop boundary",
    );
    const serverBeforeDrain = await modules.store.readClassroom(
      ctx.owner,
      ctx.classroom.id,
      0,
      50,
      true,
    );
    assert.equal(
      serverBeforeDrain.segments.some((s) => s.id === "seg-0005"),
      false,
      "Blocked final segment must not yet be in SQLite before drain",
    );
    const mergedClientView = modules.mergePendingSegments(
      serverBeforeDrain.segments,
      pendingAtStopBoundary,
    );
    assert.equal(
      mergedClientView.length,
      5,
      "mergePendingSegments must keep unsaved final segment visible to the client",
    );

    // Boundary check 2: Resume sync, complete translator.finish(), and drain final saves
    ctx.setSyncPaused(false);
    await awaitWithClock(ctx.clock, ctx.translator.finish(), {
      stepMs: 250,
      maxVirtualMs: 20_000,
    });
    await ctx.clock.advance(1_000);
    assert.equal(await ctx.drainAllSaves(), true);

    const pendingJournalAtStop = (
      await ctx.journal.listPendingForClassroom(ctx.classroom.id)
    ).length;
    const reopen = await verifyFreshSqliteReopenParity({
      sqliteSession: ctx.sqliteSession,
      owner: ctx.owner,
      classroomId: ctx.classroom.id,
      captured: ctx.captured,
      acknowledgedById: ctx.acknowledgedById,
    });
    const metrics = ctx.getMetrics();

    const report = {
      scenario: "stop-while-pending",
      simulationMode: "accelerated-virtual-clock",
      wallDurationMs: metrics.wallDurationMs,
      capturedSegments: ctx.captured.length,
      acknowledgedSegments: ctx.acknowledgedById.size,
      reopenedSqliteSegments: reopen.sqliteTotalRows,
      gapsPerExpectedFinalizedSegment: 5 - reopen.sqliteTotalRows,
      peakQueueDepth: metrics.peakQueueDepth,
      peakDraftBacklog: metrics.peakDraftBacklog,
      reconnectRecoveryMs: null,
      failedTranslations: ctx.translatorErrors.length,
      failedRecoveries: reopen.ok ? 0 : 1,
      quarantinedSegments: metrics.quarantinedCountTotal,
      pendingJournalAtStop,
      reopenParityOk: reopen.ok,
    };

    assert.equal(report.capturedSegments, 5);
    assert.equal(report.acknowledgedSegments, 5);
    assert.equal(report.reopenedSqliteSegments, 5);
    assert.equal(report.gapsPerExpectedFinalizedSegment, 0);
    assert.equal(report.failedTranslations, 0);
    assert.equal(report.failedRecoveries, 0);
    assert.equal(report.pendingJournalAtStop, 0);
    assert.equal(report.reopenParityOk, true, reopen.mismatches.join("; "));
    const finalRow = reopen.dbRows.find((r) => r.id === "seg-0005");
    assert.ok(
      finalRow && finalRow.chinese.startsWith("终态译文："),
      "Final segment translation must persist cleanly after stop finalization and SQLite reopen",
    );

    ctx.logMatrixReport(report);
  } finally {
    await ctx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// REGRESSION: Quick stop-and-resume during slow saves must not abort active 429 retries
// ---------------------------------------------------------------------------
test(`[${SIMULATION_LABEL}] Stop-and-resume during slow saves: start() awaits stopPromiseRef, stale stop skips finish(), and active 20s 429 retry completes cleanly`, async () => {
  let seg2Attempts = 0;
  const ctx = await createSimulatedMatrixScenario({
    name: "stop-resume-slow-saves",
    seed: 0x2006,
    translationKeys: ["resume-key-1"],
    translationConcurrency: 2,
    translateHandler: async ({ fragment }) => {
      if (fragment.id === "seg-0002") {
        seg2Attempts++;
        if (seg2Attempts === 1) {
          const err = new Error("HTTP 429 Too Many Requests");
          err.status = 429;
          err.retryAfterMs = 20_000;
          throw err;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 60));
      return `恢复译文：${fragment.text.slice(0, 40)}`;
    },
  });

  try {
    await ctx.controller.start();
    await ctx.clock.flushMicrotasks(12);

    // Emit seg-0001 and seg-0002 (seg-0002 hits a 20s 429 retry > 15s finishDrainBudgetMs)
    await ctx.clock.advance(400);
    ctx.fake.emitFrame(0.35);
    ctx.fake.activeSocket().receive({
      serverContent: {
        inputTranscription: {
          text: "When atmospheric pressure drops across high terrain",
        },
      },
    });
    await ctx.clock.flushMicrotasks(12);

    await ctx.clock.advance(400);
    ctx.fake.activeSocket().receive({
      serverContent: {
        inputTranscription: {
          text: "the boiling point of water falls below one hundred degrees.",
        },
      },
    });
    await ctx.clock.advance(150);
    assert.equal(seg2Attempts, 1, "seg-0002 should enter 20s 429 recovery");

    // Simulate slow drainAllSaves() during manual stop() followed by immediate start()
    let startRunId = 1;
    let status = "live";
    let stopPromise = null;
    let finishCalls = 0;
    let releaseSlowDrain;
    const slowDrainGate = new Promise((resolve) => {
      releaseSlowDrain = resolve;
    });

    const stopRunId = startRunId;
    const activeTranslator = ctx.translator;
    status = "idle";
    const stopRun = (async () => {
      await slowDrainGate;
      await ctx.drainAllSaves();
      if (
        startRunId === stopRunId &&
        ctx.translator === activeTranslator &&
        status === "idle"
      ) {
        finishCalls++;
        void activeTranslator.finish().finally(() => void ctx.drainAllSaves());
      }
    })().finally(() => {
      if (stopPromise === stopRun) stopPromise = null;
    });
    stopPromise = stopRun;

    // Immediate start() increments runId, awaits stopPromise, then resumes translator
    const startRun = (async () => {
      const runId = ++startRunId;
      while (stopPromise) {
        await stopPromise;
        if (startRunId !== runId) return;
      }
      status = "live";
      ctx.translator.resume();
    })();

    // Release slow drain: stale stop must skip finish() and clear stopPromise
    releaseSlowDrain();
    await awaitWithClock(ctx.clock, startRun, { stepMs: 100 });
    assert.equal(stopPromise, null);
    assert.equal(
      finishCalls,
      0,
      "stale stop must skip finish() after start() advances startRunId",
    );

    // Advance virtual clock past the 20s retry-after window (beyond 15s finishDrainBudgetMs)
    await ctx.clock.advance(22_000);
    assert.equal(
      seg2Attempts,
      2,
      "seg-0002 20s 429 retry must succeed without being aborted by stale finish()",
    );
    assert.equal(
      ctx.translatorErrors.filter((e) => e.stage === "draft").length,
      0,
      "no draft translation error should occur when stale stop is suppressed",
    );

    // Clean stop on the active run epoch
    status = "idle";
    await awaitWithClock(ctx.clock, ctx.controller.stop(), { stepMs: 100 });
    await awaitWithClock(ctx.clock, ctx.translator.finish(), {
      stepMs: 250,
      maxVirtualMs: 20_000,
    });
    assert.equal(await ctx.drainAllSaves(), true);

    const reopen = await verifyFreshSqliteReopenParity({
      sqliteSession: ctx.sqliteSession,
      owner: ctx.owner,
      classroomId: ctx.classroom.id,
      captured: ctx.captured,
      acknowledgedById: ctx.acknowledgedById,
    });
    assert.equal(reopen.ok, true, reopen.mismatches.join("; "));
    assert.equal(reopen.sqliteTotalRows, 2);
    assert.equal(
      (await ctx.journal.listPendingForClassroom(ctx.classroom.id)).length,
      0,
    );
  } finally {
    await ctx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// REGRESSION: Unplanned onState("stopped") tail-save draining and unload/transition guards
// ---------------------------------------------------------------------------
test(`[${SIMULATION_LABEL}] Unplanned onState("stopped") drains tail saves and blocks unload/transitions while stop or audio finalization is active`, async () => {
  const ctx = await createSimulatedMatrixScenario({
    name: "unplanned-stop-tail-saves",
    seed: 0x2007,
    translationKeys: ["unplanned-key-1"],
    translationConcurrency: 1,
    translateHandler: async ({ fragment }) => {
      await new Promise((resolve) => setTimeout(resolve, 600));
      return `意外停止译文：${fragment.text.slice(0, 40)}`;
    },
  });

  try {
    await ctx.controller.start();
    await ctx.clock.flushMicrotasks(12);

    ctx.setSyncPaused(true);
    await ctx.clock.advance(300);
    ctx.fake.emitFrame(0.35);
    ctx.fake.activeSocket().receive({
      serverContent: {
        inputTranscription: {
          text: "Segment captured right before an unplanned stream stop.",
        },
      },
    });
    await ctx.clock.flushMicrotasks(8);

    // Mirror use-classroom.ts unplanned onState("stopped") lifecycle + guards
    const runId = 1;
    const startRunId = 1;
    const status = "idle";
    let stopPromise = null;
    let releaseAudioStop;
    let audioStopPromise = new Promise((resolve) => {
      releaseAudioStop = resolve;
    }).finally(() => {
      audioStopPromise = null;
    });

    const isUnloadBlocked = () =>
      Boolean(stopPromise || audioStopPromise || ctx.saveQueue.size);
    const isTransitionBlocked = () =>
      status !== "idle" ||
      Boolean(stopPromise) ||
      Boolean(audioStopPromise) ||
      ctx.saveQueue.size > 0;

    let tailDrainPromise = null;
    let releaseFirstDrain;
    const firstDrainGate = new Promise((resolve) => {
      releaseFirstDrain = resolve;
    });

    const unplannedRun = (async () => {
      await firstDrainGate;
      await ctx.drainAllSaves();
      if (startRunId === runId && status === "idle") {
        tailDrainPromise = ctx.translator
          .finish()
          .finally(() => ctx.drainAllSaves());
      }
    })().finally(() => {
      if (stopPromise === unplannedRun) stopPromise = null;
    });
    stopPromise = unplannedRun;

    // While stopPromise & audioStopPromise are active, both unload and transition must be blocked
    assert.equal(
      isUnloadBlocked(),
      true,
      "beforeunload must be blocked while stopPromise or audioStopPromise is active",
    );
    assert.equal(
      isTransitionBlocked(),
      true,
      "classroom transition must be blocked while stopPromise or audioStopPromise is active",
    );

    // Resume sync and allow initial drain + translator.finish() + tail drain to run
    ctx.setSyncPaused(false);
    releaseFirstDrain();
    await awaitWithClock(ctx.clock, unplannedRun, { stepMs: 100 });
    assert.equal(stopPromise, null);
    assert.ok(tailDrainPromise, "unplanned stop must invoke guarded translator.finish()");

    // Even after stopPromise clears, active audioStopPromise still blocks unload & transition
    assert.equal(
      isUnloadBlocked(),
      true,
      "beforeunload must remain blocked while audioStopPromise is active",
    );
    assert.equal(
      isTransitionBlocked(),
      true,
      "classroom transition must remain blocked while audioStopPromise is active",
    );

    await awaitWithClock(ctx.clock, tailDrainPromise, {
      stepMs: 100,
      maxVirtualMs: 20_000,
    });
    releaseAudioStop();
    await ctx.clock.flushMicrotasks(12);

    assert.equal(isUnloadBlocked(), false);
    assert.equal(isTransitionBlocked(), false);

    const reopen = await verifyFreshSqliteReopenParity({
      sqliteSession: ctx.sqliteSession,
      owner: ctx.owner,
      classroomId: ctx.classroom.id,
      captured: ctx.captured,
      acknowledgedById: ctx.acknowledgedById,
    });
    assert.equal(reopen.ok, true, reopen.mismatches.join("; "));
    assert.equal(reopen.sqliteTotalRows, 1);
    assert.ok(
      reopen.dbRows[0].chinese.startsWith("意外停止译文："),
      'tail save after unplanned onState("stopped") translator.finish() must persist to SQLite',
    );
    assert.equal(
      (await ctx.journal.listPendingForClassroom(ctx.classroom.id)).length,
      0,
    );
  } finally {
    await ctx.cleanup();
  }
});

