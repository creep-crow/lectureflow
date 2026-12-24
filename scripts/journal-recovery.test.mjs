import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFile, readdir } from "node:fs/promises";
import ts from "typescript";

const asModule = (code) =>
  "data:text/javascript;base64," + Buffer.from(code).toString("base64");

async function compileTs(relativePath, replacements = []) {
  let source = await readFile(new URL(relativePath, import.meta.url), "utf8");
  for (const [pattern, replacement] of replacements) {
    source = source.replace(pattern, replacement);
  }
  return ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ES2022,
    },
  }).outputText;
}

const typesUrl = asModule(await compileTs("../lib/classroom-types.ts"));
const semanticUrl = asModule(
  await compileTs("../lib/semantic-translation.ts", [
    [/from\s+"\.\/classroom-types"/g, `from ${JSON.stringify(typesUrl)}`],
  ]),
);
const journalUrl = asModule(
  await compileTs("../lib/segment-journal.ts", [
    [
      /from\s+"\.\/semantic-translation"/g,
      `from ${JSON.stringify(semanticUrl)}`,
    ],
  ]),
);
const {
  collectRefinedSegmentIds,
  createSegmentJournal,
  findSupersededPendingEntries,
  journalKey,
  mergePendingSegments,
} = await import(journalUrl);

const saveQueueUrl = asModule(await compileTs("../lib/save-queue.ts"));
const {
  MAX_SEGMENT_OFFSET_MS,
  clampSegmentOffset,
  drainSaves,
  flushSegmentBatch,
} = await import(saveQueueUrl);

const navGuardUrl = asModule(await compileTs("../lib/navigation-guard.ts"));
const { guardClassroomLeave } = await import(navGuardUrl);

const pollingUrl = asModule(
  await compileTs("../lib/classroom-polling.ts", [
    [/from\s+"\.\/classroom-types"/g, `from ${JSON.stringify(typesUrl)}`],
  ]),
);

const clientUrl = asModule(
  await compileTs("../lib/classroom-client.ts", [
    [/from\s+"\.\/classroom-types"/g, `from ${JSON.stringify(typesUrl)}`],
    [/from\s+"\.\/classroom-polling"/g, `from ${JSON.stringify(pollingUrl)}`],
    [
      /from\s+"\.\/semantic-translation"/g,
      `from ${JSON.stringify(semanticUrl)}`,
    ],
  ]),
);
const { api, ApiError, computeResumeBase, isLocalOrigin } =
  await import(clientUrl);

const retryAfterUrl = asModule(await compileTs("../lib/retry-after.ts"));
const fastTranslationUrl = asModule(
  await compileTs("../lib/fast-translation.ts", [
    [/from\s+"\.\/classroom-types"/g, `from ${JSON.stringify(typesUrl)}`],
    [
      /from\s+"\.\/semantic-translation"/g,
      `from ${JSON.stringify(semanticUrl)}`,
    ],
    [/from\s+"\.\/retry-after"/g, `from ${JSON.stringify(retryAfterUrl)}`],
  ]),
);
const { FastTranslator } = await import(fastTranslationUrl);

/** Spec-compatible in-memory IDBFactory with atomic transaction rollback and fault injection. */
function createFakeIndexedDB() {
  const databases = new Map();
  const transactions = [];
  const pendingFaults = [];
  const clone = (val) => structuredClone(val);

  return {
    transactions,
    failNext(storeName, op, error) {
      pendingFaults.push({ storeName, op, error });
    },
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
          transaction(storeNames, mode = "readonly") {
            const scope = Array.isArray(storeNames)
              ? [...storeNames]
              : [storeNames];
            const scopeSet = new Set(scope);
            const snapshots = new Map();
            for (const storeName of scope) {
              const s = state.stores.get(storeName);
              if (!s) throw new Error(`Missing store ${storeName}`);
              snapshots.set(
                storeName,
                new Map([...s.rows.entries()].map(([k, v]) => [k, clone(v)])),
              );
            }

            const record = { storeNames: scope, mode, status: "active" };
            transactions.push(record);

            let pendingOps = 0;
            let settled = false;
            let finishScheduled = false;

            const rollback = () => {
              for (const [storeName, snap] of snapshots.entries()) {
                state.stores.get(storeName).rows = snap;
              }
            };

            const finalizeAbort = (err) => {
              if (settled) return;
              settled = true;
              rollback();
              record.status = "aborted";
              tx.error = err ?? tx.error ?? new Error("Transaction aborted");
              queueMicrotask(() => {
                tx.onerror?.({ target: tx });
                tx.onabort?.({ target: tx });
              });
            };

            const scheduleFinishCheck = () => {
              if (finishScheduled || settled) return;
              finishScheduled = true;
              setTimeout(() => {
                finishScheduled = false;
                if (settled) return;
                if (pendingOps === 0) {
                  settled = true;
                  record.status = "committed";
                  tx.oncomplete?.({ target: tx });
                } else {
                  scheduleFinishCheck();
                }
              }, 0);
            };

            const takeFault = (storeName, op) => {
              const idx = pendingFaults.findIndex(
                (f) => f.storeName === storeName && f.op === op,
              );
              if (idx === -1) return null;
              return pendingFaults.splice(idx, 1)[0].error;
            };

            const makeTxRequest = (storeName, op, run) => {
              pendingOps++;
              const r = {
                result: undefined,
                error: null,
                onsuccess: null,
                onerror: null,
              };
              queueMicrotask(() => {
                try {
                  if (settled) return;
                  const injected = takeFault(storeName, op);
                  if (injected) throw injected;
                  r.result = run();
                  r.onsuccess?.({ target: r });
                } catch (err) {
                  r.error = err;
                  r.onerror?.({ target: r });
                  finalizeAbort(err);
                } finally {
                  pendingOps--;
                  scheduleFinishCheck();
                }
              });
              scheduleFinishCheck();
              return r;
            };

            const tx = {
              oncomplete: null,
              onerror: null,
              onabort: null,
              error: null,
              abort() {
                finalizeAbort(tx.error ?? new Error("Transaction aborted"));
              },
              objectStore(targetName) {
                if (!scopeSet.has(targetName)) {
                  throw new Error(
                    `Store ${targetName} is not in transaction scope [${scope.join(", ")}]`,
                  );
                }
                const s = state.stores.get(targetName);
                return {
                  put(value) {
                    if (mode !== "readwrite") {
                      throw new Error("Transaction is readonly");
                    }
                    const copy = clone(value);
                    return makeTxRequest(targetName, "put", () => {
                      s.rows.set(copy[s.keyPath], copy);
                      return copy[s.keyPath];
                    });
                  },
                  get(key) {
                    return makeTxRequest(targetName, "get", () => {
                      const found = s.rows.get(key);
                      return found ? clone(found) : undefined;
                    });
                  },
                  delete(key) {
                    if (mode !== "readwrite") {
                      throw new Error("Transaction is readonly");
                    }
                    return makeTxRequest(targetName, "delete", () => {
                      s.rows.delete(key);
                      return undefined;
                    });
                  },
                  getAll() {
                    return makeTxRequest(targetName, "getAll", () =>
                      [...s.rows.values()].map((r) => clone(r)),
                    );
                  },
                  index(indexName) {
                    const keyPath = s.indexes.get(indexName);
                    return {
                      getAll(query) {
                        return makeTxRequest(targetName, "index.getAll", () =>
                          [...s.rows.values()]
                            .filter(
                              (r) =>
                                query === undefined || r[keyPath] === query,
                            )
                            .map((r) => clone(r)),
                        );
                      },
                    };
                  },
                };
              },
            };
            scheduleFinishCheck();
            return tx;
          },
          close() {},
        };
        req.result = db;
        if (needsUpgrade) {
          req.onupgradeneeded?.({ target: req });
        }
        req.onsuccess?.({ target: req });
      });
      return req;
    },
  };
}

test("IndexedDB write-ahead journal persists across simulated reload, merges without duplicates, and deletes only acknowledged versions", async () => {
  const fakeIdb = createFakeIndexedDB();

  // Session 1: write two segments to journal before tab crash/reload
  const journal1 = createSegmentJournal(fakeIdb);
  await journal1.putPending({
    key: journalKey("cls-1", "seg-1"),
    classroomId: "cls-1",
    segment: { id: "seg-1", offset_ms: 1000, english: "Hello", chinese: "" },
    version: 1,
    seq: 1,
    updatedAt: 100,
  });
  await journal1.putPending({
    key: journalKey("cls-1", "seg-2"),
    classroomId: "cls-1",
    segment: {
      id: "seg-2",
      offset_ms: 2000,
      english: "World",
      chinese: "世界",
    },
    version: 2,
    seq: 2,
    updatedAt: 200,
  });
  // Update seg-1 with a draft translation (version 3)
  await journal1.putPending({
    key: journalKey("cls-1", "seg-1"),
    classroomId: "cls-1",
    segment: {
      id: "seg-1",
      offset_ms: 1000,
      english: "Hello",
      chinese: "你好",
    },
    version: 3,
    seq: 3,
    updatedAt: 300,
  });
  // Acknowledging stale version 1 must NOT delete version 3
  await journal1.ackPending("cls-1", "seg-1", 1);
  journal1.close();

  // Session 2 (simulated reload): open fresh journal against same IndexedDB
  const journal2 = createSegmentJournal(fakeIdb);
  const replayed = await journal2.listPendingForClassroom("cls-1");
  assert.equal(replayed.length, 2);
  assert.deepEqual(
    replayed.map((r) => [r.segment.id, r.segment.chinese, r.version, r.seq]),
    [
      ["seg-1", "你好", 3, 1],
      ["seg-2", "世界", 2, 2],
    ],
  );

  // Merge with server segments where seg-1 already exists without translation
  const merged = mergePendingSegments(
    [
      {
        id: "seg-0",
        offset_ms: 500,
        english: "Intro",
        chinese: "介绍",
      },
      {
        id: "seg-1",
        offset_ms: 1000,
        english: "Hello",
        chinese: "",
      },
    ],
    replayed,
  );
  assert.equal(merged.length, 3);
  assert.deepEqual(
    merged.map((s) => [s.id, s.chinese]),
    [
      ["seg-0", "介绍"],
      ["seg-1", "你好"],
      ["seg-2", "世界"],
    ],
  );

  // Acknowledge exact versions after POST /api/classrooms/cls-1/segments succeeds
  await journal2.ackPending("cls-1", "seg-1", 3);
  await journal2.ackPending("cls-1", "seg-2", 2);
  assert.deepEqual(await journal2.listAllPending(), []);
  journal2.close();
});

test("IndexedDB journal degrades gracefully to in-memory storage when indexedDB is blocked", async () => {
  const blockedIdb = {
    open() {
      throw new Error("SecurityError: IndexedDB is disabled");
    },
  };
  const journal = createSegmentJournal(blockedIdb);
  await journal.putPending({
    key: journalKey("cls-1", "seg-1"),
    classroomId: "cls-1",
    segment: { id: "seg-1", offset_ms: 0, english: "Fallback", chinese: "" },
    version: 1,
    seq: 1,
    updatedAt: 10,
  });
  const pending = await journal.listAllPending();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].segment.english, "Fallback");
  await journal.ackPending("cls-1", "seg-1", 1);
  assert.equal((await journal.listAllPending()).length, 0);
});

test("55 queued segments with one invalid segment (400/413/422) saves 54 valid segments in order and quarantines only the invalid one", async () => {
  for (const status of [400, 413, 422]) {
    const queue = new Map();
    for (let i = 1; i <= 55; i++) {
      const id = `seg-${String(i).padStart(2, "0")}`;
      queue.set(id, {
        classroomId: "cls-1",
        segment: {
          id,
          offset_ms: i * 1000,
          english: i === 23 ? "POISON_PILL" : `Sentence ${i}`,
          chinese: "",
        },
        version: i,
        seq: i,
      });
    }
    const savedIds = [];
    const quarantined = [];

    const drained = await drainSaves(
      () => queue,
      async () => {
        const result = await flushSegmentBatch({
          queue,
          postBatch: async (_classroomId, batch) => {
            if (batch.some((s) => s.english === "POISON_PILL")) {
              throw new ApiError(status, `Invalid segment (${status})`);
            }
            for (const s of batch) savedIds.push(s.id);
          },
          onAck: (item) => {
            if (queue.get(item.segment.id)?.version === item.version) {
              queue.delete(item.segment.id);
            }
          },
          onQuarantine: (item, code, reason) => {
            queue.delete(item.segment.id);
            quarantined.push({ id: item.segment.id, code, reason });
          },
        });
        return result.ok;
      },
      () => false,
    );

    assert.equal(drained, true, `status ${status} should drain cleanly`);
    assert.equal(queue.size, 0);
    assert.equal(savedIds.length, 54);
    assert.deepEqual(
      quarantined.map((q) => [q.id, q.code]),
      [["seg-23", status]],
    );
    // Strict ascending order preserved across binary splits
    const expectedIds = Array.from({ length: 55 }, (_, i) => i + 1)
      .filter((i) => i !== 23)
      .map((i) => `seg-${String(i).padStart(2, "0")}`);
    assert.deepEqual(savedIds, expectedIds);
  }
});

test("409 on a grouped segment strips conflicting translation_group on retry without blocking subsequent segments", async () => {
  const queue = new Map([
    [
      "s1",
      {
        classroomId: "cls-1",
        segment: { id: "s1", offset_ms: 1000, english: "One", chinese: "一" },
        version: 1,
        seq: 1,
      },
    ],
    [
      "s2",
      {
        classroomId: "cls-1",
        segment: {
          id: "s2",
          offset_ms: 2000,
          english: "Two",
          chinese: "二和三",
          translation_group: ["s2", "missing-s3"],
        },
        version: 2,
        seq: 2,
      },
    ],
    [
      "s4",
      {
        classroomId: "cls-1",
        segment: {
          id: "s4",
          offset_ms: 99_999_999, // Above 86,400,000 -> must be clamped
          english: "Four",
          chinese: "四",
        },
        version: 3,
        seq: 3,
      },
    ],
  ]);

  const saved = [];
  const quarantined = [];

  const result = await flushSegmentBatch({
    queue,
    postBatch: async (_classroomId, batch) => {
      for (const s of batch) {
        assert.ok(s.offset_ms <= MAX_SEGMENT_OFFSET_MS);
      }
      if (batch.some((s) => s.translation_group?.includes("missing-s3"))) {
        throw new ApiError(409, "原文尚未全部同步，翻译分组将稍后重试。");
      }
      saved.push(...batch);
    },
    onAck: (item) => queue.delete(item.segment.id),
    onQuarantine: (item) => {
      queue.delete(item.segment.id);
      quarantined.push(item.segment.id);
    },
  });

  assert.equal(result.ok, true);
  assert.equal(queue.size, 0);
  assert.equal(quarantined.length, 0);
  assert.deepEqual(
    saved.map((s) => s.id),
    ["s1", "s2", "s4"],
  );
  assert.equal(saved[1].translation_group, undefined);
  assert.equal(saved[1].chinese, "二和三");
  assert.equal(saved[2].offset_ms, MAX_SEGMENT_OFFSET_MS);
  assert.equal(clampSegmentOffset(90_000_000), MAX_SEGMENT_OFFSET_MS);
  assert.equal(clampSegmentOffset(-500), 0);
});

test("stop() drains more than 50 queued segments across multiple batches", async () => {
  const queue = new Map();
  for (let i = 1; i <= 125; i++) {
    const id = `seg-${i}`;
    queue.set(id, {
      classroomId: "cls-1",
      segment: { id, offset_ms: i * 100, english: `Line ${i}`, chinese: "" },
      version: i,
      seq: i,
    });
  }
  const batchSizes = [];
  const saved = await drainSaves(
    () => queue,
    async () => {
      const res = await flushSegmentBatch({
        queue,
        postBatch: async (_cid, batch) => {
          batchSizes.push(batch.length);
        },
        onAck: (item) => queue.delete(item.segment.id),
        onQuarantine: () => {},
      });
      return res.ok;
    },
    () => false,
  );
  assert.equal(saved, true);
  assert.equal(queue.size, 0);
  assert.deepEqual(batchSizes, [50, 50, 25]);
});

test("guardClassroomLeave blocks active recording, blocks pending translations, and drains unsaved segments before navigating", async () => {
  const blockedMessages = [];

  // 1. Active recording -> blocks immediately
  assert.equal(
    guardClassroomLeave({
      recording: true,
      unsaved: 0,
      translationPending: 0,
      hasPendingNotes: () => false,
      flushSaves: async () => true,
      flushNotes: async () => true,
      onBlocked: (m) => blockedMessages.push(m),
    }),
    false,
  );
  assert.match(blockedMessages.at(-1), /停止听讲/);

  // 2. Active translation -> blocks immediately
  assert.equal(
    guardClassroomLeave({
      recording: false,
      unsaved: 0,
      translationPending: 2,
      hasPendingNotes: () => false,
      flushSaves: async () => true,
      flushNotes: async () => true,
      onBlocked: (m) => blockedMessages.push(m),
    }),
    false,
  );

  // 3. Unsaved segments -> drains before allowing leave
  let saveFlushes = 0;
  let noteFlushes = 0;
  const allowOk = await guardClassroomLeave({
    recording: false,
    unsaved: 3,
    translationPending: 0,
    hasPendingNotes: () => true,
    flushSaves: async () => {
      saveFlushes++;
      return true;
    },
    flushNotes: async () => {
      noteFlushes++;
      return true;
    },
  });
  assert.equal(allowOk, true);
  assert.equal(saveFlushes, 1);
  assert.equal(noteFlushes, 1);

  // 4. Unsaved drain failure -> blocks navigation without leaving
  const allowFail = await guardClassroomLeave({
    recording: false,
    unsaved: 3,
    translationPending: 0,
    hasPendingNotes: () => false,
    flushSaves: async () => false,
    flushNotes: async () => true,
    onBlocked: (m) => blockedMessages.push(m),
  });
  assert.equal(allowFail, false);
  assert.match(blockedMessages.at(-1), /未保存/);
});

test("Manual retry re-runs both failed draft translations (translationError) and failed refinements (refinementError)", async () => {
  const segments = [
    {
      id: "d1",
      offset_ms: 1000,
      english: "Draft failed earlier.",
      chinese: "",
      translationError: true,
    },
    {
      id: "r1",
      offset_ms: 2000,
      english: "Refinement failed earlier.",
      chinese: "初译内容",
      refinementError: true,
    },
  ];
  const translated = [];
  const refined = [];

  const translator = new FastTranslator(
    {
      concurrency: () => 2,
      snapshot: () => segments,
      translate: async (fragment) => {
        translated.push(fragment.id);
        return "恢复的初译";
      },
      refine: async (window) => {
        refined.push(window.fragments.map((f) => f.id));
        return window.fragments.map((f) => ({
          ids: [f.id],
          translation: "润色后的译文",
        }));
      },
      onDraft: (fragment, text) => {
        const row = segments.find((s) => s.id === fragment.id);
        if (row) {
          row.chinese = text;
          row.translationError = false;
        }
      },
      onRefined: async (_window, groups) => {
        for (const g of groups) {
          const row = segments.find((s) => s.id === g.ids[0]);
          if (row) {
            row.chinese = g.translation;
            row.refinementError = false;
          }
        }
      },
      onPending: () => {},
      onError: () => {},
    },
    { debounce: 5, maxWait: 10 },
  );

  // Mirror retrySync logic from hooks/use-classroom.ts
  const failedDrafts = segments.filter((s) => !s.chinese && s.translationError);
  const failedRefinements = segments
    .filter((s) => s.chinese && s.refinementError)
    .map((s) => s.id);
  for (const seg of failedDrafts) {
    seg.translationError = false;
    if (!translator.has(seg.id)) {
      translator.append({ id: seg.id, text: seg.english });
    }
  }
  const finishPromise = translator.finish();
  if (failedRefinements.length) {
    translator.retryRefinements(failedRefinements);
  }
  await finishPromise;
  translator.dispose();

  assert.deepEqual(translated, ["d1"]);
  assert.ok(
    refined.some((ids) => ids.includes("r1")),
    "Expected failed refinement r1 to be retried",
  );
  assert.equal(segments[0].translationError, false);
  assert.equal(segments[1].refinementError, false);
});

test("api() auto-recovers from 401 in local mode via /signin-with-chatgpt and refuses on non-local origins", async () => {
  const origFetch = globalThis.fetch;
  const origLocation = globalThis.location;

  try {
    // 1. Local mode (http://127.0.0.1:5173): 401 -> refresh -> retry succeeds
    Object.defineProperty(globalThis, "location", {
      configurable: true,
      value: { protocol: "http:", hostname: "127.0.0.1" },
    });
    assert.equal(isLocalOrigin(), true);

    const calls = [];
    let authed = false;
    globalThis.fetch = async (url, opts) => {
      calls.push({ url: String(url), credentials: opts?.credentials });
      if (String(url) === "/signin-with-chatgpt?return_to=%2F") {
        authed = true;
        return new Response(null, { status: 302 });
      }
      if (!authed) {
        return Response.json({ error: "请先打开本地课堂。" }, { status: 401 });
      }
      return Response.json({ ok: true });
    };

    const data = await api("/api/classrooms/cls-1/segments", {
      method: "POST",
      body: JSON.stringify({ segments: [] }),
    });
    assert.deepEqual(data, { ok: true });
    assert.deepEqual(
      calls.map((c) => c.url),
      [
        "/api/classrooms/cls-1/segments",
        "/signin-with-chatgpt?return_to=%2F",
        "/api/classrooms/cls-1/segments",
      ],
    );
    assert.equal(calls[1].credentials, "same-origin");

    // 2. Non-local origin (https://lectureflow.example.com): 401 must NOT trigger local signin
    Object.defineProperty(globalThis, "location", {
      configurable: true,
      value: { protocol: "https:", hostname: "lectureflow.example.com" },
    });
    assert.equal(isLocalOrigin(), false);

    const remoteCalls = [];
    globalThis.fetch = async (url) => {
      remoteCalls.push(String(url));
      return Response.json({ error: "Unauthorized" }, { status: 401 });
    };
    await assert.rejects(
      () => api("/api/classrooms"),
      (err) => err instanceof ApiError && err.status === 401,
    );
    assert.deepEqual(remoteCalls, ["/api/classrooms"]);
  } finally {
    globalThis.fetch = origFetch;
    Object.defineProperty(globalThis, "location", {
      configurable: true,
      value: origLocation,
    });
  }
});

test("Source wiring connects IndexedDB journal, stop() drainAllSaves, beforeNavigate guard, and draft+refinement retry", async () => {
  const [hookSource, pageSource] = await Promise.all([
    readFile(new URL("../hooks/use-classroom.ts", import.meta.url), "utf8"),
    readFile(new URL("../app/page.tsx", import.meta.url), "utf8"),
  ]);

  assert.match(hookSource, /createSegmentJournal\(/);
  assert.match(hookSource, /flushSegmentBatch\(/);
  assert.match(hookSource, /mergePendingSegments\(/);
  assert.match(hookSource, /applyReloadTranslationErrors\(data\.segments\)/);
  assert.match(hookSource, /translationStageOptions\(/);
  assert.match(hookSource, /await drainAllSaves\(\);/);
  assert.match(
    hookSource,
    /semantic\.current\?\.finish\(\)\.finally\(\(\) => void drainAllSaves\(\)\)/,
  );
  assert.match(hookSource, /!s\.chinese && s\.translationError/);
  assert.match(hookSource, /requeueQuarantined/);
  assert.match(hookSource, /journal\.quarantinePending\(/);
  assert.match(hookSource, /journal\.restoreQuarantined\(/);
  assert.match(pageSource, /guardClassroomLeave\(/);
  assert.match(
    pageSource,
    /async function openRecords\(\)[\s\S]*?guardClassroomLeave\(/,
  );
});

test("Atomic quarantinePending rolls back on target quarantine write failure and preserves pending copy across reload", async () => {
  const fakeIdb = createFakeIndexedDB();
  const journal1 = createSegmentJournal(fakeIdb);

  const seg = { id: "seg-1", offset_ms: 1000, english: "Bad row", chinese: "" };
  const key = journalKey("cls-1", "seg-1");
  await journal1.putPending({
    key,
    classroomId: "cls-1",
    segment: seg,
    version: 1,
    seq: 1,
    updatedAt: 100,
  });

  const queue = new Map([
    ["seg-1", { classroomId: "cls-1", segment: seg, version: 1, seq: 1 }],
  ]);
  let quarantined = [];

  // Inject target store write failure (e.g., storage quota exceeded)
  const quotaErr = new Error("QuotaExceededError: storage full");
  fakeIdb.failNext("quarantine", "put", quotaErr);
  const txStart = fakeIdb.transactions.length;

  await assert.rejects(
    () =>
      flushSegmentBatch({
        queue,
        postBatch: async () => {
          throw new ApiError(400, "Invalid payload");
        },
        onAck: () => {},
        onQuarantine: async (item, statusCode, reason) => {
          if (queue.get(item.segment.id)?.version !== item.version) {
            return false;
          }
          const entry = {
            key: journalKey(item.classroomId, item.segment.id),
            classroomId: item.classroomId,
            segment: item.segment,
            status: statusCode,
            reason,
            quarantinedAt: 200,
          };
          const moved = await journal1.quarantinePending(entry, item.version);
          if (!moved) return false;
          if (queue.get(item.segment.id)?.version === item.version) {
            queue.delete(item.segment.id);
          }
          quarantined = [
            ...quarantined.filter((q) => q.key !== entry.key),
            entry,
          ];
          return true;
        },
      }),
    /QuotaExceededError/,
  );

  // Must have attempted a single cross-store readwrite transaction that aborted
  const quarantineTxs = fakeIdb.transactions.slice(txStart);
  assert.equal(quarantineTxs.length, 1);
  assert.deepEqual(quarantineTxs[0].storeNames, ["pending", "quarantine"]);
  assert.equal(quarantineTxs[0].mode, "readwrite");
  assert.equal(quarantineTxs[0].status, "aborted");

  // In-memory state must NOT have been mutated because commit failed
  assert.equal(queue.has("seg-1"), true);
  assert.equal(quarantined.length, 0);
  journal1.close();

  // Simulated reload: pending store must still contain seg-1 (no data loss)
  const journal2 = createSegmentJournal(fakeIdb);
  const pendingAfterReload = await journal2.listPendingForClassroom("cls-1");
  const quarantinedAfterReload =
    await journal2.listQuarantinedForClassroom("cls-1");
  assert.equal(pendingAfterReload.length, 1);
  assert.equal(pendingAfterReload[0].segment.id, "seg-1");
  assert.equal(quarantinedAfterReload.length, 0);

  // Retry once storage is available: commits atomically in one cross-store tx
  const txStart2 = fakeIdb.transactions.length;
  const moved = await journal2.quarantinePending(
    {
      key,
      classroomId: "cls-1",
      segment: seg,
      status: 400,
      reason: "Invalid payload",
      quarantinedAt: 300,
    },
    1,
  );
  assert.equal(moved, true);
  const commitTxs = fakeIdb.transactions.slice(txStart2);
  assert.equal(commitTxs.length, 1);
  assert.deepEqual(commitTxs[0].storeNames, ["pending", "quarantine"]);
  assert.equal(commitTxs[0].status, "committed");
  journal2.close();

  const journal3 = createSegmentJournal(fakeIdb);
  assert.deepEqual(await journal3.listPendingForClassroom("cls-1"), []);
  const qRows = await journal3.listQuarantinedForClassroom("cls-1");
  assert.equal(qRows.length, 1);
  assert.equal(qRows[0].segment.id, "seg-1");
  journal3.close();
});

test("Atomic restoreQuarantined rolls back on target pending write failure and preserves quarantined copy across reload", async () => {
  const fakeIdb = createFakeIndexedDB();
  const journal1 = createSegmentJournal(fakeIdb);

  const seg = {
    id: "seg-1",
    offset_ms: 1500,
    english: "Quarantined sentence",
    chinese: "隔离句",
  };
  const key = journalKey("cls-1", "seg-1");
  await journal1.putQuarantined({
    key,
    classroomId: "cls-1",
    segment: seg,
    status: 422,
    reason: "Validation error",
    quarantinedAt: 100,
  });

  // Inject failure when writing to pending store during restore
  fakeIdb.failNext("pending", "put", new Error("QuotaExceededError: disk full"));
  const txStart = fakeIdb.transactions.length;

  await assert.rejects(
    () =>
      journal1.restoreQuarantined({
        key,
        classroomId: "cls-1",
        segment: seg,
        version: 2,
        seq: 2,
        updatedAt: 200,
      }),
    /QuotaExceededError/,
  );

  const restoreTxs = fakeIdb.transactions.slice(txStart);
  assert.equal(restoreTxs.length, 1);
  assert.deepEqual(restoreTxs[0].storeNames, ["quarantine", "pending"]);
  assert.equal(restoreTxs[0].mode, "readwrite");
  assert.equal(restoreTxs[0].status, "aborted");
  journal1.close();

  // Reload: quarantined record must still be intact because delete rolled back
  const journal2 = createSegmentJournal(fakeIdb);
  const qAfterFail = await journal2.listQuarantinedForClassroom("cls-1");
  const pAfterFail = await journal2.listPendingForClassroom("cls-1");
  assert.equal(qAfterFail.length, 1);
  assert.equal(qAfterFail[0].segment.chinese, "隔离句");
  assert.equal(pAfterFail.length, 0);

  // Restore succeeds once target write is healthy
  const txStart2 = fakeIdb.transactions.length;
  const restored = await journal2.restoreQuarantined({
    key,
    classroomId: "cls-1",
    segment: seg,
    version: 3,
    seq: 3,
    updatedAt: 300,
  });
  assert.equal(restored.restored, true);
  assert.equal(restored.pending?.version, 3);
  const commitTxs = fakeIdb.transactions.slice(txStart2);
  assert.equal(commitTxs.length, 1);
  assert.deepEqual(commitTxs[0].storeNames, ["quarantine", "pending"]);
  assert.equal(commitTxs[0].status, "committed");
  journal2.close();

  // Reload: seg-1 is now durably in pending and removed from quarantine
  const journal3 = createSegmentJournal(fakeIdb);
  const pAfterRestore = await journal3.listPendingForClassroom("cls-1");
  const qAfterRestore = await journal3.listQuarantinedForClassroom("cls-1");
  assert.equal(pAfterRestore.length, 1);
  assert.equal(pAfterRestore[0].segment.chinese, "隔离句");
  assert.equal(pAfterRestore[0].version, 3);
  assert.equal(qAfterRestore.length, 0);
  journal3.close();
});

test("Stale request failing after newer translation is enqueued does not quarantine or erase newer pending copy across reload", async () => {
  const fakeIdb = createFakeIndexedDB();
  const journal1 = createSegmentJournal(fakeIdb);
  const key = journalKey("cls-1", "seg-1");

  const v1Seg = {
    id: "seg-1",
    offset_ms: 1000,
    english: "Hello world",
    chinese: "",
  };
  const v2Seg = {
    id: "seg-1",
    offset_ms: 1000,
    english: "Hello world",
    chinese: "你好世界",
  };

  await journal1.putPending({
    key,
    classroomId: "cls-1",
    segment: v1Seg,
    version: 1,
    seq: 1,
    updatedAt: 100,
  });

  const queue = new Map([
    ["seg-1", { classroomId: "cls-1", segment: v1Seg, version: 1, seq: 1 }],
  ]);
  let quarantined = [];

  let rejectInFlight;
  let resolveStarted;
  const inFlightStarted = new Promise((resolve) => {
    resolveStarted = resolve;
  });
  const flushPromise = flushSegmentBatch({
    queue,
    postBatch: () => {
      resolveStarted();
      return new Promise((_res, rej) => {
        rejectInFlight = rej;
      });
    },
    onAck: () => {},
    onQuarantine: async (item, statusCode, reason) => {
      if (queue.get(item.segment.id)?.version !== item.version) {
        return false;
      }
      const entry = {
        key: journalKey(item.classroomId, item.segment.id),
        classroomId: item.classroomId,
        segment: item.segment,
        status: statusCode,
        reason,
        quarantinedAt: 250,
      };
      const moved = await journal1.quarantinePending(entry, item.version);
      if (!moved) return false;
      if (queue.get(item.segment.id)?.version === item.version) {
        queue.delete(item.segment.id);
      }
      quarantined = [...quarantined, entry];
      return true;
    },
  });

  await inFlightStarted;

  // Newer translation arrives while v1 save is still in flight
  queue.set("seg-1", {
    classroomId: "cls-1",
    segment: v2Seg,
    version: 2,
    seq: 2,
  });
  await journal1.putPending({
    key,
    classroomId: "cls-1",
    segment: v2Seg,
    version: 2,
    seq: 2,
    updatedAt: 200,
  });

  // Old v1 request now fails with 400
  rejectInFlight(new ApiError(400, "Stale v1 rejected"));
  const result = await flushPromise;

  assert.equal(result.ok, true);
  assert.equal(result.quarantinedCount, 0);
  assert.equal(queue.get("seg-1")?.version, 2);
  assert.equal(queue.get("seg-1")?.segment.chinese, "你好世界");
  assert.equal(quarantined.length, 0);

  // Even calling journal.quarantinePending directly with stale version 1 must be a no-op
  const directMoved = await journal1.quarantinePending(
    {
      key,
      classroomId: "cls-1",
      segment: v1Seg,
      status: 400,
      reason: "Stale v1 rejected",
      quarantinedAt: 260,
    },
    1,
  );
  assert.equal(directMoved, false);

  // Reverse stale-restore check: if an old copy exists in quarantine while v2 is already pending,
  // restoreQuarantined must keep v2 in pending and only remove the superseded quarantine entry.
  await journal1.putQuarantined({
    key,
    classroomId: "cls-1",
    segment: v1Seg,
    status: 400,
    reason: "Old quarantined copy",
    quarantinedAt: 50,
  });
  const restoreOutcome = await journal1.restoreQuarantined({
    key,
    classroomId: "cls-1",
    segment: v1Seg,
    version: 3,
    seq: 3,
    updatedAt: 300,
  });
  assert.equal(restoreOutcome.restored, false);
  assert.equal(restoreOutcome.pending?.version, 2);
  assert.equal(restoreOutcome.pending?.segment.chinese, "你好世界");
  journal1.close();

  // Reload: latest translated v2 copy is preserved in pending and quarantine is empty
  const journal2 = createSegmentJournal(fakeIdb);
  const pendingAfterReload = await journal2.listPendingForClassroom("cls-1");
  const quarantinedAfterReload =
    await journal2.listQuarantinedForClassroom("cls-1");
  assert.equal(pendingAfterReload.length, 1);
  assert.equal(pendingAfterReload[0].version, 2);
  assert.equal(pendingAfterReload[0].segment.chinese, "你好世界");
  assert.equal(quarantinedAfterReload.length, 0);
  journal2.close();
});

test("mergePendingSegments aligns with applyReloadTranslationErrors and does not flag grouped non-head rows", () => {
  const serverSegments = [
    {
      id: "g1",
      offset_ms: 1000,
      english: "Part one",
      chinese: "第一和第二部分",
      translation_group: ["g1", "g2"],
    },
    {
      id: "g2",
      offset_ms: 2000,
      english: "Part two",
      chinese: "",
      translation_group: [],
    },
  ];

  // Empty pending still applies reload error rules without flagging covered g2
  const withoutPending = mergePendingSegments(serverSegments, []);
  assert.deepEqual(
    withoutPending.map((s) => [s.id, s.translationError]),
    [
      ["g1", false],
      ["g2", false],
    ],
  );

  // Pending includes non-head follower g2, a new grouped pair p1/p2, and an uncovered untranslated u1
  const pending = [
    {
      key: journalKey("cls-1", "g2"),
      classroomId: "cls-1",
      segment: {
        id: "g2",
        offset_ms: 2000,
        english: "Part two",
        chinese: "",
        translation_group: [],
      },
      version: 1,
      seq: 1,
      updatedAt: 100,
    },
    {
      key: journalKey("cls-1", "p1"),
      classroomId: "cls-1",
      segment: {
        id: "p1",
        offset_ms: 3000,
        english: "Pending head",
        chinese: "待同步合并译文",
        translation_group: ["p1", "p2"],
      },
      version: 2,
      seq: 2,
      updatedAt: 200,
    },
    {
      key: journalKey("cls-1", "p2"),
      classroomId: "cls-1",
      segment: {
        id: "p2",
        offset_ms: 4000,
        english: "Pending follower",
        chinese: "",
        translation_group: [],
      },
      version: 3,
      seq: 3,
      updatedAt: 300,
    },
    {
      key: journalKey("cls-1", "u1"),
      classroomId: "cls-1",
      segment: {
        id: "u1",
        offset_ms: 5000,
        english: "Uncovered pending",
        chinese: "",
        translation_group: [],
      },
      version: 4,
      seq: 4,
      updatedAt: 400,
    },
  ];

  const merged = mergePendingSegments(serverSegments, pending);
  assert.deepEqual(
    merged.map((s) => [s.id, s.translationError]),
    [
      ["g1", false],
      ["g2", false],
      ["p1", false],
      ["p2", false],
      ["u1", true],
    ],
  );

  // Offline recovery (no server segments) also avoids flagging covered pending follower p2
  const offline = mergePendingSegments([], pending.slice(1));
  assert.deepEqual(
    offline.map((s) => [s.id, s.translationError]),
    [
      ["p1", false],
      ["p2", false],
      ["u1", true],
    ],
  );
});

test("mergePendingSegments enforces monotonic refinement precedence over stale ungrouped drafts (C6)", () => {
  const serverSegments = [
    {
      id: "m1",
      offset_ms: 1000,
      english: "In this protocol, please",
      chinese: "在这个方案中，请不要超过 0.25 毫克。",
      translation_group: ["m1", "m2"],
    },
    {
      id: "m2",
      offset_ms: 2000,
      english: "do not exceed 0.25 mg.",
      chinese: "",
      translation_group: [],
    },
    {
      id: "u1",
      offset_ms: 3000,
      english: "Unrefined server draft",
      chinese: "",
      translation_group: [],
    },
    {
      id: "u2",
      offset_ms: 4000,
      english: "Ungrouped server draft",
      chinese: "旧初译",
      translation_group: [],
    },
  ];

  const pending = [
    {
      key: journalKey("cls-1", "m1"),
      classroomId: "cls-1",
      segment: {
        id: "m1",
        offset_ms: 1000,
        english: "In this protocol, please",
        chinese: "初译：在这个方案中，请",
        translation_group: [],
      },
      version: 1,
      seq: 1,
      updatedAt: 100,
    },
    {
      key: journalKey("cls-1", "m2"),
      classroomId: "cls-1",
      segment: {
        id: "m2",
        offset_ms: 2000,
        english: "do not exceed 0.25 mg.",
        chinese: "初译：不要超过 0.25 毫克。",
        translation_group: [],
      },
      version: 2,
      seq: 2,
      updatedAt: 110,
    },
    {
      key: journalKey("cls-1", "u1"),
      classroomId: "cls-1",
      segment: {
        id: "u1",
        offset_ms: 3000,
        english: "Unrefined server draft",
        chinese: "本地新初译",
        translation_group: [],
      },
      version: 3,
      seq: 3,
      updatedAt: 120,
    },
    {
      key: journalKey("cls-1", "u2"),
      classroomId: "cls-1",
      segment: {
        id: "u2",
        offset_ms: 4000,
        english: "Ungrouped server draft",
        chinese: "本地更新初译",
        translation_group: [],
      },
      version: 4,
      seq: 4,
      updatedAt: 130,
    },
  ];

  const merged = mergePendingSegments(serverSegments, pending);
  assert.equal(merged[0].id, "m1");
  assert.equal(merged[0].chinese, "在这个方案中，请不要超过 0.25 毫克。");
  assert.deepEqual(merged[0].translation_group, ["m1", "m2"]);
  assert.equal(merged[0].translationError, false);

  assert.equal(merged[1].id, "m2");
  assert.equal(merged[1].chinese, "");
  assert.deepEqual(merged[1].translation_group, []);
  assert.equal(merged[1].translationError, false);

  // Unrefined / ungrouped server rows still accept local pending drafts.
  assert.equal(merged[2].chinese, "本地新初译");
  assert.equal(merged[2].translationError, false);
  assert.equal(merged[3].chinese, "本地更新初译");
  assert.equal(merged[3].translationError, false);

  // A grouped local refinement still overrides an older server group.
  const localRefinement = [
    {
      key: journalKey("cls-1", "m1"),
      classroomId: "cls-1",
      segment: {
        id: "m1",
        offset_ms: 1000,
        english: "In this protocol, please",
        chinese: "本地新润色译文。",
        translation_group: ["m1", "m2"],
      },
      version: 5,
      seq: 5,
      updatedAt: 200,
    },
  ];
  const mergedWithRefinement = mergePendingSegments(
    serverSegments,
    localRefinement,
  );
  assert.equal(mergedWithRefinement[0].chinese, "本地新润色译文。");
  assert.deepEqual(mergedWithRefinement[0].translation_group, ["m1", "m2"]);
});

test("Superseded ungrouped pending entries are identified and pruned via ackPending without discarding unrefined local drafts", async () => {
  const idb = createFakeIndexedDB();
  const journal = createSegmentJournal(idb);

  const staleM1 = {
    key: journalKey("cls-1", "m1"),
    classroomId: "cls-1",
    segment: {
      id: "m1",
      offset_ms: 1000,
      english: "In this protocol, please",
      chinese: "初译：在这个方案中，请",
      translation_group: [],
    },
    version: 1,
    seq: 1,
    updatedAt: 100,
  };
  const staleM2 = {
    key: journalKey("cls-1", "m2"),
    classroomId: "cls-1",
    segment: {
      id: "m2",
      offset_ms: 2000,
      english: "do not exceed 0.25 mg.",
      chinese: "初译：不要超过 0.25 毫克。",
      translation_group: [],
    },
    version: 2,
    seq: 2,
    updatedAt: 110,
  };
  const activeLocalDraft = {
    key: journalKey("cls-1", "u1"),
    classroomId: "cls-1",
    segment: {
      id: "u1",
      offset_ms: 3000,
      english: "Unrefined local draft",
      chinese: "本地未精修初译",
      translation_group: [],
    },
    version: 3,
    seq: 3,
    updatedAt: 120,
  };

  await journal.putPending(staleM1);
  await journal.putPending(staleM2);
  await journal.putPending(activeLocalDraft);

  const serverSegments = [
    {
      id: "m1",
      offset_ms: 1000,
      english: "In this protocol, please",
      chinese: "在这个方案中，请不要超过 0.25 毫克。",
      translation_group: ["m1", "m2"],
    },
    {
      id: "m2",
      offset_ms: 2000,
      english: "do not exceed 0.25 mg.",
      chinese: "",
      translation_group: [],
    },
    {
      id: "u1",
      offset_ms: 3000,
      english: "Unrefined local draft",
      chinese: "",
      translation_group: [],
    },
  ];

  const refinedIds = collectRefinedSegmentIds(serverSegments);
  assert.deepEqual([...refinedIds].sort(), ["m1", "m2"]);

  const pendingBefore = await journal.listPendingForClassroom("cls-1");
  const superseded = findSupersededPendingEntries(
    serverSegments,
    pendingBefore,
  );
  assert.deepEqual(
    superseded.map((e) => e.segment.id),
    ["m1", "m2"],
  );

  for (const entry of superseded) {
    await journal.ackPending("cls-1", entry.segment.id, entry.version);
  }
  journal.close();

  // Simulated reload: only activeLocalDraft remains in IndexedDB.
  const reloadedJournal = createSegmentJournal(idb);
  const pendingAfter = await reloadedJournal.listPendingForClassroom("cls-1");
  assert.deepEqual(
    pendingAfter.map((e) => e.segment.id),
    ["u1"],
  );

  const exported = mergePendingSegments(serverSegments, pendingAfter);
  assert.equal(exported[0].chinese, "在这个方案中，请不要超过 0.25 毫克。");
  assert.deepEqual(exported[0].translation_group, ["m1", "m2"]);
  assert.equal(exported[1].translationError, false);
  assert.equal(exported[2].chinese, "本地未精修初译");
  reloadedJournal.close();
});

test("hooks/use-classroom.ts guards onDraft against refined rows and prunes superseded pending entries on load, poll, and export", async () => {
  const hookSource = await readFile(
    new URL("../hooks/use-classroom.ts", import.meta.url),
    "utf8",
  );
  assert.match(hookSource, /collectRefinedSegmentIds\(segmentsRef\.current\)\.has\(fragment\.id\)/);
  assert.match(hookSource, /findSupersededPendingEntries\(serverSegments,\s*pending\)/);
  const pruneCalls = hookSource.match(/pruneSupersededPending\(/g) || [];
  assert.ok(
    pruneCalls.length >= 3,
    `Expected pruneSupersededPending to be called on load, idle poll, and export; found ${pruneCalls.length}`,
  );
});

test("SegmentJournal.putPending preserves original seq and ignores stale lower-version writes in both IndexedDB and memory fallback", async () => {
  const cases = [
    { name: "IndexedDB", factory: () => createSegmentJournal(createFakeIndexedDB()) },
    { name: "memory fallback", factory: () => createSegmentJournal(null) },
  ];

  for (const { name, factory } of cases) {
    const journal = factory();
    const key1 = journalKey("cls-seq", "seg-1");
    const key2 = journalKey("cls-seq", "seg-2");

    await journal.putPending({
      key: key1,
      classroomId: "cls-seq",
      segment: { id: "seg-1", offset_ms: 10000, english: "First", chinese: "" },
      version: 1,
      seq: 1,
      updatedAt: 100,
    });
    await journal.putPending({
      key: key2,
      classroomId: "cls-seq",
      segment: { id: "seg-2", offset_ms: 20000, english: "Second", chinese: "" },
      version: 2,
      seq: 2,
      updatedAt: 200,
    });

    // Direct putPending with higher seq must preserve original seq=1
    await journal.putPending({
      key: key1,
      classroomId: "cls-seq",
      segment: {
        id: "seg-1",
        offset_ms: 10000,
        english: "First",
        chinese: "第一句",
      },
      version: 3,
      seq: 99,
      updatedAt: 300,
    });

    // Stale lower-version write must NOT overwrite newer content or version
    await journal.putPending({
      key: key1,
      classroomId: "cls-seq",
      segment: {
        id: "seg-1",
        offset_ms: 10000,
        english: "First",
        chinese: "过期草稿",
      },
      version: 2,
      seq: 1,
      updatedAt: 400,
    });

    const pending = await journal.listAllPending();
    assert.deepEqual(
      pending.map((entry) => ({
        id: entry.segment.id,
        chinese: entry.segment.chinese,
        version: entry.version,
        seq: entry.seq,
      })),
      [
        { id: "seg-1", chinese: "第一句", version: 3, seq: 1 },
        { id: "seg-2", chinese: "", version: 2, seq: 2 },
      ],
      `${name}: pending entries must retain original seq and reject stale versions`,
    );
    journal.close();
  }
});

test("Draft re-enqueue during outage preserves chronological order, elapsedBoundary, and SQLite flush order across reload", async () => {
  const fakeIdb = createFakeIndexedDB();
  const journal1 = createSegmentJournal(fakeIdb);

  // Mirror enqueue() seq-preservation logic from hooks/use-classroom.ts
  const queue1 = new Map();
  let nextVersion = 0;
  let nextSeq = 0;
  const enqueue = async (classroomId, segment) => {
    const version = ++nextVersion;
    const existing = queue1.get(segment.id);
    const sameClassroom = existing?.classroomId === classroomId;
    const seq = sameClassroom ? existing.seq : ++nextSeq;
    if (existing && !sameClassroom) {
      queue1.delete(segment.id);
    }
    queue1.set(segment.id, { classroomId, segment, version, seq });
    await journal1.putPending({
      key: journalKey(classroomId, segment.id),
      classroomId,
      segment,
      version,
      seq,
      updatedAt: Date.now(),
    });
  };

  // Enqueue seg-1@10000ms, seg-2@20000ms, then draft update for seg-1@10000ms
  await enqueue("cls-outage", {
    id: "seg-1",
    offset_ms: 10000,
    english: "First sentence",
    chinese: "",
  });
  await enqueue("cls-outage", {
    id: "seg-2",
    offset_ms: 20000,
    english: "Second sentence",
    chinese: "",
  });
  await enqueue("cls-outage", {
    id: "seg-1",
    offset_ms: 10000,
    english: "First sentence",
    chinese: "第一句",
  });

  // In-memory queue retains seq=1 and chronological iteration order
  assert.equal(queue1.get("seg-1").seq, 1);
  assert.equal(queue1.get("seg-1").version, 3);
  assert.equal(queue1.get("seg-2").seq, 2);
  assert.deepEqual([...queue1.keys()], ["seg-1", "seg-2"]);
  journal1.close();

  // Simulate reload against the same IndexedDB
  const journal2 = createSegmentJournal(fakeIdb);
  const replayed = await journal2.listAllPending();
  assert.deepEqual(
    replayed.map((e) => [e.segment.id, e.segment.offset_ms, e.seq, e.version]),
    [
      ["seg-1", 10000, 1, 3],
      ["seg-2", 20000, 2, 2],
    ],
  );

  const merged = mergePendingSegments([], replayed);
  assert.deepEqual(
    merged.map((s) => [s.id, s.offset_ms, s.chinese]),
    [
      ["seg-1", 10000, "第一句"],
      ["seg-2", 20000, ""],
    ],
  );

  // Compute elapsedBoundary sequentially (matching maxSegmentOffset in hooks/use-classroom.ts)
  let elapsedBoundary = 0;
  for (const seg of merged) {
    const offset = clampSegmentOffset(seg.offset_ms);
    if (offset > elapsedBoundary) elapsedBoundary = offset;
  }
  assert.equal(elapsedBoundary, 20000);

  // Hydrate reloaded queue and flush into real SQLite via classroom-store.saveSegments()
  const sqlite = new DatabaseSync(":memory:");
  const migrationDir = new URL("../drizzle/", import.meta.url);
  const migrations = (await readdir(migrationDir))
    .filter((f) => f.endsWith(".sql"))
    .sort();
  for (const file of migrations) {
    sqlite.exec(await readFile(new URL(file, migrationDir), "utf8"));
  }
  const d1 = {
    prepare(sql) {
      return {
        _sql: sql,
        _params: [],
        bind(...params) {
          this._params = params;
          return this;
        },
        async first() {
          return sqlite.prepare(this._sql).get(...this._params) ?? null;
        },
        async all() {
          return { results: sqlite.prepare(this._sql).all(...this._params) };
        },
        async run() {
          const info = sqlite.prepare(this._sql).run(...this._params);
          return { meta: { changes: Number(info.changes) } };
        },
      };
    },
    async batch(stmts) {
      const results = [];
      sqlite.exec("BEGIN");
      try {
        for (const s of stmts) {
          const isWrite = /\b(INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM)\b/i.test(
            s._sql,
          );
          if (!isWrite && /^\s*(SELECT|WITH)\b/i.test(s._sql)) {
            results.push({ results: sqlite.prepare(s._sql).all(...s._params) });
          } else {
            const info = sqlite.prepare(s._sql).run(...s._params);
            results.push({ meta: { changes: Number(info.changes) } });
          }
        }
        sqlite.exec("COMMIT");
      } catch (err) {
        sqlite.exec("ROLLBACK");
        throw err;
      }
      return results;
    },
  };
  globalThis.__TEST_JOURNAL_RECOVERY_DB__ = () => d1;
  const serverStubUrl = asModule(`
    export class HttpError extends Error {
      constructor(status, message) { super(message); this.status = status; }
    }
    export function db() { return globalThis.__TEST_JOURNAL_RECOVERY_DB__(); }
  `);
  const storeUrl = asModule(
    await compileTs("../lib/classroom-store.ts", [
      [/from\s+["']\.\/server["']/g, `from ${JSON.stringify(serverStubUrl)}`],
      [
        /from\s+["']\.\/semantic-translation["']/g,
        `from ${JSON.stringify(semanticUrl)}`,
      ],
    ]),
  );
  const { createClassroom, readClassroom, saveSegments } =
    await import(storeUrl);

  const created = await createClassroom("owner-1", "Outage Recovery Lecture");
  const queue2 = new Map(
    replayed.map((entry) => [
      entry.segment.id,
      {
        classroomId: created.id,
        segment: entry.segment,
        version: entry.version,
        seq: entry.seq,
      },
    ]),
  );

  const flushResult = await flushSegmentBatch({
    queue: queue2,
    postBatch: async (classroomId, batchSegments) => {
      await saveSegments("owner-1", classroomId, batchSegments);
    },
    onAck: async (item) => {
      await journal2.ackPending("cls-outage", item.segment.id, item.version);
      queue2.delete(item.segment.id);
    },
    onQuarantine: () => false,
  });
  assert.equal(flushResult.ok, true);
  assert.equal(queue2.size, 0);
  assert.deepEqual(await journal2.listAllPending(), []);

  const persisted = await readClassroom("owner-1", created.id);
  assert.deepEqual(
    persisted.segments.map((s) => [s.id, s.offset_ms, s.chinese]),
    [
      ["seg-1", 10000, "第一句"],
      ["seg-2", 20000, ""],
    ],
  );
  journal2.close();
  sqlite.close();
  delete globalThis.__TEST_JOURNAL_RECOVERY_DB__;
});

test("maxSegmentOffset and computeResumeBase return max offset on unsorted and large segment lists, and hooks/use-classroom.ts wires seq and boundary guards", async () => {
  const hookSource = await readFile(
    new URL("../hooks/use-classroom.ts", import.meta.url),
    "utf8",
  );

  // Extract and execute the real maxSegmentOffset implementation from hooks/use-classroom.ts
  const fnMatch = hookSource.match(
    /export function maxSegmentOffset\([\s\S]*?\n\}/,
  );
  assert.ok(fnMatch, "maxSegmentOffset must be exported from hooks/use-classroom.ts");
  const maxOffsetUrl = asModule(
    ts.transpileModule(
      `import { clampSegmentOffset } from ${JSON.stringify(saveQueueUrl)};\n${fnMatch[0]}`,
      {
        compilerOptions: {
          target: ts.ScriptTarget.ES2022,
          module: ts.ModuleKind.ES2022,
        },
      },
    ).outputText,
  );
  const { maxSegmentOffset } = await import(maxOffsetUrl);

  // Intentionally unsorted list [seg-2@20000ms, seg-1@10000ms]
  const unsorted = [
    { id: "seg-2", offset_ms: 20000 },
    { id: "seg-1", offset_ms: 10000 },
  ];
  assert.equal(maxSegmentOffset(unsorted), 20000);
  assert.equal(computeResumeBase(unsorted, 0, false), 21000);
  assert.equal(maxSegmentOffset([]), 0);

  // Large multi-hour segment list must not exceed call-stack limits
  const large = Array.from({ length: 200_000 }, (_, i) => ({
    offset_ms: i === 123_456 ? 9_500_000 : i * 10,
  }));
  assert.equal(maxSegmentOffset(large), 9_500_000);
  assert.equal(computeResumeBase(large, 0, false), 9_501_000);

  // Verify hooks/use-classroom.ts preserves existing.seq in enqueue() and uses maxSegmentOffset
  assert.match(hookSource, /const existing = queue\.current\.get\(normalized\.id\);/);
  assert.match(hookSource, /existing\?\.classroomId === classroomId/);
  assert.match(hookSource, /setElapsedBoundary\(maxSegmentOffset\(merged\)\)/);
  assert.doesNotMatch(
    hookSource,
    /\.at\(-1\)\?\.(?:segment\.)?offset_ms/,
    "hooks/use-classroom.ts must not derive elapsed boundary from .at(-1)?.offset_ms",
  );
});

