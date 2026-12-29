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
const idbHelpersUrl = asModule(await compileTs("../lib/idb-helpers.ts"));
const journalUrl = asModule(
  await compileTs("../lib/segment-journal.ts", [
    [/from\s+"\.\/idb-helpers"/g, `from ${JSON.stringify(idbHelpersUrl)}`],
    [
      /from\s+"\.\/semantic-translation"/g,
      `from ${JSON.stringify(semanticUrl)}`,
    ],
  ]),
);
const {
  applyPendingBookmarkEdits,
  applyPendingSpeakerEdits,
  collectRefinedSegmentIds,
  createSegmentJournal,
  filterQuarantinedForClassroom,
  findSupersededPendingEntries,
  groupOrphanedQuarantined,
  journalKey,
  mergePendingSegments,
} = await import(journalUrl);

const saveQueueUrl = asModule(await compileTs("../lib/save-queue.ts"));
const {
  MAX_SEGMENT_OFFSET_MS,
  clampSegmentOffset,
  drainSaves,
  flushSegmentBatch,
  quarantineQueuedSegment,
} = await import(saveQueueUrl);

const navGuardUrl = asModule(await compileTs("../lib/navigation-guard.ts"));
const { guardClassroomLeave } = await import(navGuardUrl);

const pollingUrl = asModule(
  await compileTs("../lib/classroom-polling.ts", [
    [/from\s+"\.\/classroom-types"/g, `from ${JSON.stringify(typesUrl)}`],
  ]),
);

const abortableSleepUrl = asModule(await compileTs("../lib/abortable-sleep.ts"));
const clientUrl = asModule(
  await compileTs("../lib/classroom-client.ts", [
    [
      /from\s+"\.\/abortable-sleep"/g,
      `from ${JSON.stringify(abortableSleepUrl)}`,
    ],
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
  const [hookSource, pageSource, translationRequestSource] = await Promise.all([
    readFile(new URL("../hooks/use-classroom.ts", import.meta.url), "utf8"),
    readFile(new URL("../app/page.tsx", import.meta.url), "utf8"),
    readFile(new URL("../lib/translation-request.ts", import.meta.url), "utf8"),
  ]);

  assert.match(hookSource, /createSegmentJournal\(/);
  assert.match(hookSource, /flushSegmentBatch\(/);
  assert.match(hookSource, /mergePendingSegments\(/);
  assert.match(hookSource, /applyReloadTranslationErrors\(data\.segments\)/);
  assert.match(hookSource, /createTranslationCallbacks\(/);
  assert.match(translationRequestSource, /translationStageOptions\(/);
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
  assert.match(
    hookSource,
    /findSupersededPendingEntries\(\s*serverSegments,\s*pending(?:,\s*retiredSegmentIds)?\s*,?\s*\)/,
  );
  const pruneCalls = hookSource.match(/pruneSupersededPending\(/g) || [];
  assert.ok(
    pruneCalls.length >= 3,
    `Expected pruneSupersededPending to be called on load, idle poll, and export; found ${pruneCalls.length}`,
  );
});

test("HTTP 404 quarantines all queued items for deleted Classroom A and lets drainSaves persist all live Classroom B segments", async () => {
  const fakeIdb = createFakeIndexedDB();
  const journal = createSegmentJournal(fakeIdb);

  const items = [
    {
      classroomId: "cls-A",
      segment: { id: "a1", offset_ms: 1000, english: "Deleted A 1", chinese: "已删一" },
      version: 1,
      seq: 1,
    },
    {
      classroomId: "cls-A",
      segment: { id: "a2", offset_ms: 2000, english: "Deleted A 2", chinese: "已删二" },
      version: 2,
      seq: 2,
    },
    {
      classroomId: "cls-B",
      segment: { id: "b1", offset_ms: 1000, english: "Live B 1", chinese: "正常一" },
      version: 3,
      seq: 3,
    },
    {
      classroomId: "cls-B",
      segment: { id: "b2", offset_ms: 2000, english: "Live B 2", chinese: "正常二" },
      version: 4,
      seq: 4,
    },
  ];

  const queue = new Map();
  for (const item of items) {
    queue.set(item.segment.id, item);
    await journal.putPending({
      key: journalKey(item.classroomId, item.segment.id),
      classroomId: item.classroomId,
      segment: item.segment,
      version: item.version,
      seq: item.seq,
      updatedAt: item.seq * 100,
    });
  }

  const savedByClassroom = new Map();
  const flushResults = [];

  const drained = await drainSaves(
    () => queue,
    async () => {
      const res = await flushSegmentBatch({
        queue,
        postBatch: async (classroomId, batch) => {
          if (classroomId === "cls-A") {
            throw new ApiError(404, "未找到课堂。");
          }
          const list = savedByClassroom.get(classroomId) ?? [];
          list.push(...batch.map((s) => s.id));
          savedByClassroom.set(classroomId, list);
        },
        onAck: async (item) => {
          await journal.ackPending(item.classroomId, item.segment.id, item.version);
          if (queue.get(item.segment.id)?.version === item.version) {
            queue.delete(item.segment.id);
          }
        },
        onQuarantine: async (item, statusCode, reason) => {
          const entry = {
            key: journalKey(item.classroomId, item.segment.id),
            classroomId: item.classroomId,
            segment: item.segment,
            status: statusCode,
            reason,
            quarantinedAt: 500,
          };
          const moved = await journal.quarantinePending(entry, item.version);
          if (!moved) return false;
          if (queue.get(item.segment.id)?.version === item.version) {
            queue.delete(item.segment.id);
          }
          return true;
        },
      });
      flushResults.push(res);
      return res.ok;
    },
    () => false,
  );

  assert.equal(drained, true);
  assert.equal(queue.size, 0, "unsaved queue should drop to 0 after Classroom B saves");
  assert.equal(flushResults.length, 2);
  assert.equal(flushResults[0].ok, true);
  assert.equal(flushResults[0].progressed, true);
  assert.equal(flushResults[0].pauseSync, false);
  assert.equal(flushResults[0].quarantinedCount, 2);
  assert.equal(flushResults[0].quarantined404Count, 2);
  assert.equal(flushResults[0].classroomId, "cls-A");

  assert.equal(flushResults[1].ok, true);
  assert.equal(flushResults[1].progressed, true);
  assert.equal(flushResults[1].pauseSync, false);
  assert.equal(flushResults[1].quarantinedCount, 0);
  assert.equal(flushResults[1].classroomId, "cls-B");

  assert.deepEqual(savedByClassroom.get("cls-B"), ["b1", "b2"]);
  assert.deepEqual(await journal.listAllPending(), []);
  const quarantinedRows = await journal.listAllQuarantined();
  assert.deepEqual(
    quarantinedRows.map((r) => [r.classroomId, r.segment.id, r.status]),
    [
      ["cls-A", "a1", 404],
      ["cls-A", "a2", 404],
    ],
  );
  journal.close();
});

test("HTTP 404 during 409 single-segment retry quarantines all remaining items for that classroom without pausing sync", async () => {
  const queue = new Map([
    [
      "a1",
      {
        classroomId: "cls-A",
        segment: {
          id: "a1",
          offset_ms: 1000,
          english: "Grouped 1",
          chinese: "分组一",
          translation_group: ["a1", "missing-a0"],
        },
        version: 1,
        seq: 1,
      },
    ],
    [
      "a2",
      {
        classroomId: "cls-A",
        segment: { id: "a2", offset_ms: 2000, english: "After 2", chinese: "其二" },
        version: 2,
        seq: 2,
      },
    ],
  ]);

  const quarantined = [];
  let postCalls = 0;

  const result = await flushSegmentBatch({
    queue,
    postBatch: async (_classroomId, batch) => {
      postCalls++;
      if (batch.length > 1) {
        throw new ApiError(409, "Conflict");
      }
      if (batch[0].translation_group?.length) {
        throw new ApiError(409, "Conflict");
      }
      // Classroom deleted right as stripped retry runs
      throw new ApiError(404, "未找到课堂。");
    },
    onAck: (item) => queue.delete(item.segment.id),
    onQuarantine: (item, status, reason) => {
      queue.delete(item.segment.id);
      quarantined.push({ id: item.segment.id, status, reason });
      return true;
    },
  });

  assert.equal(result.ok, true);
  assert.equal(result.progressed, true);
  assert.equal(result.pauseSync, false);
  assert.equal(result.quarantinedCount, 2);
  assert.equal(result.quarantined404Count, 2);
  assert.equal(queue.size, 0);
  // Must NOT send the right half ("a2") after left half hit 404
  assert.equal(postCalls, 3);
  assert.deepEqual(
    quarantined.map((q) => [q.id, q.status]),
    [
      ["a1", 404],
      ["a2", 404],
    ],
  );
});

test("flushSegmentBatch respects per-classroom pausedClassrooms without blocking live classrooms", async () => {
  const queue = new Map([
    [
      "a1",
      {
        classroomId: "cls-A",
        segment: { id: "a1", offset_ms: 1000, english: "Paused A", chinese: "" },
        version: 1,
        seq: 1,
      },
    ],
    [
      "b1",
      {
        classroomId: "cls-B",
        segment: { id: "b1", offset_ms: 1000, english: "Live B", chinese: "" },
        version: 2,
        seq: 2,
      },
    ],
  ]);

  const paused = new Set(["cls-A"]);
  const posted = [];

  const first = await flushSegmentBatch({
    queue,
    pausedClassrooms: paused,
    postBatch: async (classroomId, batch) => {
      posted.push([classroomId, batch.map((s) => s.id)]);
    },
    onAck: (item) => queue.delete(item.segment.id),
    onQuarantine: () => true,
  });

  assert.equal(first.ok, true);
  assert.equal(first.progressed, true);
  assert.equal(first.classroomId, "cls-B");
  assert.deepEqual(posted, [["cls-B", ["b1"]]]);
  assert.equal(queue.has("b1"), false);
  assert.equal(queue.has("a1"), true);

  // Subsequent flush with only paused classroom remaining makes no network call
  const second = await flushSegmentBatch({
    queue,
    pausedClassrooms: paused,
    postBatch: async () => {
      throw new Error("Should not post for paused classroom");
    },
    onAck: () => {},
    onQuarantine: () => true,
  });
  assert.equal(second.ok, true);
  assert.equal(second.progressed, false);
  assert.equal(queue.has("a1"), true);
});

test("quarantinePendingForClassroom atomically moves only the target classroom pending rows to quarantine and rolls back on failure", async () => {
  const fakeIdb = createFakeIndexedDB();
  const journal1 = createSegmentJournal(fakeIdb);

  await journal1.putPending({
    key: journalKey("cls-del", "d1"),
    classroomId: "cls-del",
    segment: { id: "d1", offset_ms: 1000, english: "Del 1", chinese: "删一" },
    version: 1,
    seq: 1,
    updatedAt: 100,
  });
  await journal1.putPending({
    key: journalKey("cls-del", "d2"),
    classroomId: "cls-del",
    segment: { id: "d2", offset_ms: 2000, english: "Del 2", chinese: "删二" },
    version: 2,
    seq: 2,
    updatedAt: 200,
  });
  await journal1.putPending({
    key: journalKey("cls-live", "l1"),
    classroomId: "cls-live",
    segment: { id: "l1", offset_ms: 1000, english: "Live 1", chinese: "活一" },
    version: 3,
    seq: 3,
    updatedAt: 300,
  });

  // Fault injection: abort cross-store tx and preserve all pending rows
  fakeIdb.failNext("quarantine", "put", new Error("QuotaExceededError"));
  const txStart = fakeIdb.transactions.length;
  await assert.rejects(
    () =>
      journal1.quarantinePendingForClassroom(
        "cls-del",
        404,
        "课堂已移入回收站。",
      ),
    /QuotaExceededError/,
  );
  const failedTxs = fakeIdb.transactions.slice(txStart);
  assert.equal(failedTxs.length, 1);
  assert.deepEqual(failedTxs[0].storeNames, [
    "pending",
    "quarantine",
    "pending_speaker",
    "pending_bookmark",
  ]);
  assert.equal(failedTxs[0].status, "aborted");
  assert.equal((await journal1.listPendingForClassroom("cls-del")).length, 2);
  assert.equal((await journal1.listQuarantinedForClassroom("cls-del")).length, 0);

  // Healthy execution moves only cls-del pending rows into quarantine
  const moved = await journal1.quarantinePendingForClassroom(
    "cls-del",
    404,
    "课堂已移入回收站。",
  );
  assert.deepEqual(
    moved.map((m) => [m.classroomId, m.segment.id, m.status, m.reason]),
    [
      ["cls-del", "d1", 404, "课堂已移入回收站。"],
      ["cls-del", "d2", 404, "课堂已移入回收站。"],
    ],
  );
  journal1.close();

  // Simulated reload: cls-del is in quarantine, cls-live remains pending
  const journal2 = createSegmentJournal(fakeIdb);
  assert.deepEqual(await journal2.listPendingForClassroom("cls-del"), []);
  assert.deepEqual(
    (await journal2.listPendingForClassroom("cls-live")).map((p) => p.segment.id),
    ["l1"],
  );
  assert.deepEqual(
    (await journal2.listQuarantinedForClassroom("cls-del")).map(
      (q) => [q.segment.id, q.status],
    ),
    [
      ["d1", 404],
      ["d2", 404],
    ],
  );
  journal2.close();

  // In-memory fallback when IndexedDB is unavailable
  const memJournal = createSegmentJournal(null);
  await memJournal.putPending({
    key: journalKey("cls-mem", "m1"),
    classroomId: "cls-mem",
    segment: { id: "m1", offset_ms: 500, english: "Mem", chinese: "" },
    version: 1,
    seq: 1,
    updatedAt: 10,
  });
  const memMoved = await memJournal.quarantinePendingForClassroom(
    "cls-mem",
    404,
    "课堂已移入回收站。",
  );
  assert.equal(memMoved.length, 1);
  assert.deepEqual(await memJournal.listPendingForClassroom("cls-mem"), []);
  assert.equal((await memJournal.listQuarantinedForClassroom("cls-mem")).length, 1);
});

test("Export filtering isolates active classroom exports from deleted classroom quarantined batches and supports separate orphaned recovery", () => {
  const quarantined = [
    {
      key: journalKey("cls-A", "a1"),
      classroomId: "cls-A",
      segment: { id: "a1", offset_ms: 1000, english: "Deleted A 1", chinese: "删一" },
      status: 404,
      reason: "未找到课堂。",
      quarantinedAt: 100,
    },
    {
      key: journalKey("cls-A", "a2"),
      classroomId: "cls-A",
      segment: { id: "a2", offset_ms: 2000, english: "Deleted A 2", chinese: "删二" },
      status: 404,
      reason: "未找到课堂。",
      quarantinedAt: 200,
    },
    {
      key: journalKey("cls-B", "b-q1"),
      classroomId: "cls-B",
      segment: { id: "b-q1", offset_ms: 3000, english: "Quarantined B 1", chinese: "B隔离" },
      status: 422,
      reason: "Invalid segment",
      quarantinedAt: 300,
    },
    {
      key: journalKey("cls-C", "c1"),
      classroomId: "cls-C",
      segment: { id: "c1", offset_ms: 1500, english: "Deleted C 1", chinese: "删C" },
      status: 404,
      reason: "课堂已移入回收站。",
      quarantinedAt: 400,
    },
  ];

  // Normal and offline exports for Classroom B must include only Classroom B quarantined entries.
  const bQuarantined = filterQuarantinedForClassroom(quarantined, "cls-B");
  assert.deepEqual(
    bQuarantined.map((q) => [q.classroomId, q.segment.id]),
    [["cls-B", "b-q1"]],
  );
  const bNormalExport = mergePendingSegments(
    [{ id: "b1", offset_ms: 1000, english: "Live B 1", chinese: "正常一" }],
    bQuarantined.map((item, idx) => ({
      key: item.key,
      classroomId: item.classroomId,
      segment: item.segment,
      version: 0,
      seq: -1000000 + idx,
      updatedAt: item.quarantinedAt,
    })),
  );
  assert.deepEqual(
    bNormalExport.map((s) => s.id),
    ["b1", "b-q1"],
  );

  // Separate orphaned recovery while viewing Classroom B returns deleted A and C grouped separately.
  const orphanedWhileViewingB = groupOrphanedQuarantined(quarantined, "cls-B");
  assert.deepEqual(
    orphanedWhileViewingB.map((g) => [g.classroomId, g.items.map((i) => i.segment.id)]),
    [
      ["cls-A", ["a1", "a2"]],
      ["cls-C", ["c1"]],
    ],
  );

  // Targeted recovery exports only the requested deleted classroom.
  const targetedA = groupOrphanedQuarantined(quarantined, "cls-B", "cls-A");
  assert.deepEqual(
    targetedA.map((g) => [g.classroomId, g.items.map((i) => i.segment.id)]),
    [["cls-A", ["a1", "a2"]]],
  );

  // Recovery with no current classroom (null) still exposes all quarantined groups separated by classroom.
  const orphanedNoCurrent = groupOrphanedQuarantined(quarantined, null);
  assert.deepEqual(
    orphanedNoCurrent.map((g) => [g.classroomId, g.items.map((i) => i.segment.id)]),
    [
      ["cls-A", ["a1", "a2"]],
      ["cls-B", ["b-q1"]],
      ["cls-C", ["c1"]],
    ],
  );
});

test("Two-journal regression: tab 2 quarantining Classroom A reconciles exact rows in tab 1 on 404 and lets Classroom B post", async () => {
  const fakeIdb = createFakeIndexedDB();
  const tab1Journal = createSegmentJournal(fakeIdb);
  const tab2Journal = createSegmentJournal(fakeIdb);

  const items = [
    {
      classroomId: "cls-A",
      segment: { id: "a1", offset_ms: 1000, english: "Deleted A 1", chinese: "已删一" },
      version: 1,
      seq: 1,
    },
    {
      classroomId: "cls-A",
      segment: { id: "a2", offset_ms: 2000, english: "Deleted A 2", chinese: "已删二" },
      version: 2,
      seq: 2,
    },
    {
      classroomId: "cls-B",
      segment: { id: "b1", offset_ms: 1000, english: "Live B 1", chinese: "正常一" },
      version: 3,
      seq: 3,
    },
    {
      classroomId: "cls-B",
      segment: { id: "b2", offset_ms: 2000, english: "Live B 2", chinese: "正常二" },
      version: 4,
      seq: 4,
    },
  ];

  const tab1Queue = new Map();
  for (const item of items) {
    tab1Queue.set(item.segment.id, item);
    await tab1Journal.putPending({
      key: journalKey(item.classroomId, item.segment.id),
      classroomId: item.classroomId,
      segment: item.segment,
      version: item.version,
      seq: item.seq,
      updatedAt: item.seq * 100,
    });
  }

  // Tab 2 (/records) deletes Classroom A and atomically moves its pending rows to quarantine.
  const tab2Moved = await tab2Journal.quarantinePendingForClassroom(
    "cls-A",
    404,
    "课堂已移入回收站。",
  );
  assert.deepEqual(
    tab2Moved.map((m) => m.segment.id),
    ["a1", "a2"],
  );

  // Tab 1 now flushes its in-memory queue [a1, a2, b1, b2] with Classroom A returning 404.
  const postedByClassroom = new Map();
  const drained = await drainSaves(
    () => tab1Queue,
    async () => {
      const res = await flushSegmentBatch({
        queue: tab1Queue,
        postBatch: async (classroomId, batch) => {
          if (classroomId === "cls-A") {
            throw new ApiError(404, "未找到课堂。");
          }
          const list = postedByClassroom.get(classroomId) ?? [];
          list.push(...batch.map((s) => s.id));
          postedByClassroom.set(classroomId, list);
        },
        onAck: async (item) => {
          await tab1Journal.ackPending(
            item.classroomId,
            item.segment.id,
            item.version,
          );
          if (tab1Queue.get(item.segment.id)?.version === item.version) {
            tab1Queue.delete(item.segment.id);
          }
        },
        onQuarantine: async (item, statusCode, reason) => {
          if (tab1Queue.get(item.segment.id)?.version !== item.version) {
            return false;
          }
          const entry = {
            key: journalKey(item.classroomId, item.segment.id),
            classroomId: item.classroomId,
            segment: item.segment,
            status: statusCode,
            reason,
            quarantinedAt: 900,
          };
          const moved = await tab1Journal.quarantinePending(entry, item.version);
          if (!moved) return false;
          if (tab1Queue.get(item.segment.id)?.version === item.version) {
            tab1Queue.delete(item.segment.id);
          }
          return true;
        },
      });
      return res.ok;
    },
    () => false,
  );

  assert.equal(drained, true, "Tab 1 should drain cleanly after reconciling tab 2's move");
  assert.equal(tab1Queue.size, 0, "All four rows should be drained from tab 1 queue");
  assert.deepEqual(postedByClassroom.get("cls-B"), ["b1", "b2"]);
  assert.deepEqual(await tab1Journal.listAllPending(), []);
  const quarantinedRows = await tab1Journal.listAllQuarantined();
  assert.deepEqual(
    quarantinedRows.map((r) => [r.classroomId, r.segment.id, r.status, r.reason]),
    [
      ["cls-A", "a1", 404, "课堂已移入回收站。"],
      ["cls-A", "a2", 404, "课堂已移入回收站。"],
    ],
  );
  tab1Journal.close();
  tab2Journal.close();
});

test("Two-journal regression: newer writes are protected from 404 reconciliation while Classroom A is deferred so Classroom B still posts", async () => {
  const fakeIdb = createFakeIndexedDB();
  const tab1Journal = createSegmentJournal(fakeIdb);
  const tab2Journal = createSegmentJournal(fakeIdb);

  const items = [
    {
      classroomId: "cls-A",
      segment: { id: "a1", offset_ms: 1000, english: "Old A 1", chinese: "旧一" },
      version: 1,
      seq: 1,
    },
    {
      classroomId: "cls-A",
      segment: { id: "a2", offset_ms: 2000, english: "Old A 2", chinese: "旧二" },
      version: 2,
      seq: 2,
    },
    {
      classroomId: "cls-B",
      segment: { id: "b1", offset_ms: 1000, english: "Live B 1", chinese: "正常一" },
      version: 3,
      seq: 3,
    },
    {
      classroomId: "cls-B",
      segment: { id: "b2", offset_ms: 2000, english: "Live B 2", chinese: "正常二" },
      version: 4,
      seq: 4,
    },
  ];

  const tab1Queue = new Map();
  for (const item of items) {
    tab1Queue.set(item.segment.id, item);
    await tab1Journal.putPending({
      key: journalKey(item.classroomId, item.segment.id),
      classroomId: item.classroomId,
      segment: item.segment,
      version: item.version,
      seq: item.seq,
      updatedAt: item.seq * 100,
    });
  }

  // Tab 2 quarantines Classroom A, then writes a newer pending version for a1 (version 10),
  // and replaces a2 in quarantine with a newer version (version 11, updated chinese).
  await tab2Journal.quarantinePendingForClassroom("cls-A", 404, "课堂已移入回收站。");
  await tab2Journal.putPending({
    key: journalKey("cls-A", "a1"),
    classroomId: "cls-A",
    segment: { id: "a1", offset_ms: 1000, english: "Old A 1", chinese: "新译文一" },
    version: 10,
    seq: 10,
    updatedAt: 1000,
  });
  await tab2Journal.putQuarantined({
    key: journalKey("cls-A", "a2"),
    classroomId: "cls-A",
    segment: { id: "a2", offset_ms: 2000, english: "Old A 2", chinese: "新译文二" },
    status: 404,
    reason: "课堂已移入回收站。",
    quarantinedAt: 1100,
    sourceVersion: 11,
  });

  // Tab 1 flushes with Classroom A returning 404: neither a1 nor a2 may be overwritten/deleted,
  // yet Classroom A must be deferred so Classroom B posts both b1 and b2.
  const postedByClassroom = new Map();
  const deferredSets = [];
  const drained = await drainSaves(
    () => tab1Queue,
    async () => {
      const res = await flushSegmentBatch({
        queue: tab1Queue,
        postBatch: async (classroomId, batch) => {
          if (classroomId === "cls-A") {
            throw new ApiError(404, "未找到课堂。");
          }
          const list = postedByClassroom.get(classroomId) ?? [];
          list.push(...batch.map((s) => s.id));
          postedByClassroom.set(classroomId, list);
        },
        onAck: async (item) => {
          await tab1Journal.ackPending(
            item.classroomId,
            item.segment.id,
            item.version,
          );
          if (tab1Queue.get(item.segment.id)?.version === item.version) {
            tab1Queue.delete(item.segment.id);
          }
        },
        onQuarantine: async (item, statusCode, reason) => {
          if (tab1Queue.get(item.segment.id)?.version !== item.version) {
            return false;
          }
          const entry = {
            key: journalKey(item.classroomId, item.segment.id),
            classroomId: item.classroomId,
            segment: item.segment,
            status: statusCode,
            reason,
            quarantinedAt: 1200,
          };
          const moved = await tab1Journal.quarantinePending(entry, item.version);
          if (!moved) return false;
          if (tab1Queue.get(item.segment.id)?.version === item.version) {
            tab1Queue.delete(item.segment.id);
          }
          return true;
        },
      });
      if (res.deferredClassrooms?.length) {
        deferredSets.push(res.deferredClassrooms);
      }
      return res.ok;
    },
    () => false,
  );

  // drainSaves stops cleanly (false) because protected a1,a2 remain in tab1Queue,
  // while Classroom B posted completely and newer IDB writes remained intact.
  assert.equal(drained, false);
  assert.deepEqual(postedByClassroom.get("cls-B"), ["b1", "b2"]);
  assert.deepEqual([...tab1Queue.keys()], ["a1", "a2"]);
  assert.ok(deferredSets.some((list) => list.includes("cls-A")));

  const pendingAfter = await tab2Journal.listAllPending();
  assert.deepEqual(
    pendingAfter.map((p) => [p.classroomId, p.segment.id, p.version, p.segment.chinese]),
    [["cls-A", "a1", 10, "新译文一"]],
  );
  const quarantinedAfter = await tab2Journal.listQuarantinedForClassroom("cls-A");
  const a2Quarantined = quarantinedAfter.find((q) => q.segment.id === "a2");
  assert.equal(a2Quarantined?.segment.chinese, "新译文二");
  assert.equal(a2Quarantined?.sourceVersion, 11);

  tab1Journal.close();
  tab2Journal.close();
});

test("Source wiring scopes sync pause per classroom, isolates classroom exports, exposes orphaned 404 recovery, and cleans up journal on /records delete", async () => {
  const [hookSource, pageSource, drawerSource, recordsSource] =
    await Promise.all([
      readFile(new URL("../hooks/use-classroom.ts", import.meta.url), "utf8"),
      readFile(new URL("../app/page.tsx", import.meta.url), "utf8"),
      readFile(
        new URL("../components/quarantine-recovery-drawer.tsx", import.meta.url),
        "utf8",
      ),
      readFile(new URL("../app/records/page.tsx", import.meta.url), "utf8"),
    ]);

  assert.doesNotMatch(hookSource, /\bblockedSync\b/);
  assert.match(hookSource, /pausedClassroomsRef/);
  assert.match(hookSource, /pausedClassrooms:\s*pausedClassroomsRef\.current/);
  assert.match(hookSource, /summarizeWorkspaceSyncScope\(/);
  assert.doesNotMatch(
    hookSource,
    /item\.classroomId === active\.id \|\| item\.status === 404/,
  );
  const exportFilterCalls =
    hookSource.match(
      /filterQuarantinedForClassroom\(\s*quarantinedRef\.current,\s*active\.id/g,
    ) || [];
  assert.ok(
    exportFilterCalls.length >= 2,
    `Expected filterQuarantinedForClassroom in both normal and offline exportClassroom paths; found ${exportFilterCalls.length}`,
  );
  assert.match(hookSource, /function exportOrphanedQuarantined\(/);
  assert.match(hookSource, /groupOrphanedQuarantined\(/);
  assert.match(hookSource, /result\.deferredClassrooms\?\.length/);
  assert.match(hookSource, /unpauseAllClassrooms\(\);/);
  assert.match(hookSource, /const restoredAll = await requeueQuarantined\(\);/);
  assert.match(pageSource, /<QuarantineRecoveryDrawer/);
  assert.match(pageSource, /exportOrphanedQuarantined\(/);
  assert.match(pageSource, /dismissOrphanedQuarantined\(/);
  assert.match(pageSource, /retryQuarantinedSegment\(segmentId, classroomId\)/);
  assert.match(
    pageSource,
    /dismissQuarantinedSegment\(segmentId, classroomId\)/,
  );
  assert.match(drawerSource, /已移入回收站或删除的课堂/);
  assert.doesNotMatch(drawerSource, /已删除或回收站课堂 \(404\)/);
  assert.match(drawerSource, /onRetryItem\(item\.segment\.id, item\.classroomId\)/);
  assert.match(
    drawerSource,
    /onDismissItem\(item\.segment\.id, item\.classroomId\)/,
  );
  assert.match(recordsSource, /createSegmentJournal/);
  assert.match(recordsSource, /quarantinePendingForClassroom\(/);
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
        /from\s+["']\.\/classroom-types["']/g,
        `from ${JSON.stringify(typesUrl)}`,
      ],
      [
        /from\s+["']\.\/semantic-translation["']/g,
        `from ${JSON.stringify(semanticUrl)}`,
      ],
      [
        /from\s+["']\.\/classroom-types["']/g,
        `from ${JSON.stringify(typesUrl)}`,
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

test("mergePendingSegments preserves non-empty server draft chinese when ungrouped pending chinese is empty", () => {
  const serverSegments = [
    {
      id: "j1",
      offset_ms: 1000,
      english: "Do not exceed the recommended dose.",
      chinese: "不要超过推荐剂量。",
      translation_group: [],
    },
    {
      id: "j2",
      offset_ms: 2000,
      english: "Monitor patient response closely.",
      chinese: "密切观察患者反应。",
      translation_group: [],
    },
    {
      id: "j3",
      offset_ms: 3000,
      english: "Record any side effects.",
      chinese: "记录任何副作用。",
      translation_group: [],
    },
  ];
  const pending = [
    {
      key: journalKey("cls-1", "j1"),
      classroomId: "cls-1",
      segment: {
        id: "j1",
        offset_ms: 1000,
        english: "Do not exceed the recommended dose.",
        chinese: "",
        translation_group: [],
      },
      version: 1,
      seq: 1,
      updatedAt: 100,
    },
    {
      key: journalKey("cls-1", "j2"),
      classroomId: "cls-1",
      segment: {
        id: "j2",
        offset_ms: 2000,
        english: "Monitor patient response closely.",
        chinese: "   ",
        translation_group: [],
      },
      version: 2,
      seq: 2,
      updatedAt: 200,
    },
    {
      key: journalKey("cls-1", "j3"),
      classroomId: "cls-1",
      segment: {
        id: "j3",
        offset_ms: 3000,
        english: "Record any side effects.",
        chinese: "记录所有不良反应。",
        translation_group: [],
      },
      version: 3,
      seq: 3,
      updatedAt: 300,
    },
  ];

  const merged = mergePendingSegments(serverSegments, pending);
  assert.deepEqual(
    merged.map((s) => [s.id, s.chinese, s.translationError]),
    [
      ["j1", "不要超过推荐剂量。", false],
      ["j2", "密切观察患者反应。", false],
      ["j3", "记录所有不良反应。", false],
    ],
  );
});

test("mergePendingSegments orders earlier quarantined and unmatched segments chronologically by offset_ms with seq tie-breaking", () => {
  const serverSegments = [
    {
      id: "q2",
      offset_ms: 2000,
      english: "Second sentence.",
      chinese: "第二句。",
      translation_group: [],
    },
    {
      id: "q3",
      offset_ms: 3000,
      english: "Third sentence.",
      chinese: "第三句。",
      translation_group: [],
    },
  ];
  const pending = [
    {
      key: journalKey("cls-1", "q1"),
      classroomId: "cls-1",
      segment: {
        id: "q1",
        offset_ms: 1000,
        english: "First quarantined sentence.",
        chinese: "第一句。",
        translation_group: [],
      },
      version: 0,
      seq: -1000000,
      updatedAt: 100,
    },
    {
      key: journalKey("cls-1", "q2b"),
      classroomId: "cls-1",
      segment: {
        id: "q2b",
        offset_ms: 2000,
        english: "Tie second.",
        chinese: "同时间二。",
        translation_group: [],
      },
      version: 2,
      seq: 2,
      updatedAt: 200,
    },
    {
      key: journalKey("cls-1", "q2a"),
      classroomId: "cls-1",
      segment: {
        id: "q2a",
        offset_ms: 2000,
        english: "Tie first.",
        chinese: "同时间一。",
        translation_group: [],
      },
      version: 1,
      seq: 1,
      updatedAt: 150,
    },
    {
      key: journalKey("cls-1", "q4"),
      classroomId: "cls-1",
      segment: {
        id: "q4",
        offset_ms: 4000,
        english: "Fourth sentence.",
        chinese: "第四句。",
        translation_group: [],
      },
      version: 3,
      seq: 3,
      updatedAt: 300,
    },
  ];

  const merged = mergePendingSegments(serverSegments, pending);
  assert.deepEqual(
    merged.map((s) => s.id),
    ["q1", "q2", "q2a", "q2b", "q3", "q4"],
  );
});

/** Creates an IDBFactory whose transaction completion can be explicitly paused per op. */
function createControllableIndexedDB() {
  const databases = new Map();
  const pendingFaults = [];
  const pendingDelays = [];
  const clone = (val) => structuredClone(val);

  return {
    failNext(storeName, op, error) {
      pendingFaults.push({ storeName, op, error });
    },
    delayNext(storeName, op, promise) {
      pendingDelays.push({ storeName, op, promise });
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
          transaction(storeNames) {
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

            const takeDelay = (storeName, op) => {
              const idx = pendingDelays.findIndex(
                (d) => d.storeName === storeName && d.op === op,
              );
              if (idx === -1) return null;
              return pendingDelays.splice(idx, 1)[0].promise;
            };

            const makeTxRequest = (storeName, op, run) => {
              pendingOps++;
              const r = {
                result: undefined,
                error: null,
                onsuccess: null,
                onerror: null,
              };
              const delay = takeDelay(storeName, op);
              const execute = () => {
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
              };
              if (delay) {
                void delay.then(execute);
              } else {
                queueMicrotask(execute);
              }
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
                  throw new Error(`Store ${targetName} not in scope`);
                }
                const s = state.stores.get(targetName);
                return {
                  put(value) {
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

test("Repro D1: fire-and-forget putPending followed immediately by ackPending leaves zero zombie pending entries even when IDB put is delayed", async () => {
  const idb = createControllableIndexedDB();
  const journal = createSegmentJournal(idb);

  let releasePut;
  const putGate = new Promise((resolve) => {
    releasePut = resolve;
  });
  idb.delayNext("pending", "put", putGate);

  const putPromise = journal.putPending({
    key: journalKey("cls-d1", "seg-1"),
    classroomId: "cls-d1",
    segment: { id: "seg-1", offset_ms: 1000, english: "Hello", chinese: "" },
    version: 1,
    seq: 1,
    updatedAt: 100,
  });
  // Caller does not await putPending before ackPending runs
  const ackPromise = journal.ackPending("cls-d1", "seg-1", 1);

  await new Promise((r) => setTimeout(r, 15));
  releasePut();

  await Promise.all([putPromise, ackPromise]);
  assert.deepEqual(await journal.listAllPending(), []);
  assert.deepEqual(await journal.listPendingForClassroom("cls-d1"), []);

  // Reopen fresh journal against same IndexedDB to confirm zero zombie rows persisted
  const reopened = createSegmentJournal(idb);
  assert.deepEqual(await reopened.listAllPending(), []);
  reopened.close();
  journal.close();
});

test("Repro D2: delayed putPending followed immediately by quarantinePending on 422 moves entry to quarantine and drainSaves returns true", async () => {
  const idb = createControllableIndexedDB();
  const journal = createSegmentJournal(idb);

  let releasePut;
  const putGate = new Promise((resolve) => {
    releasePut = resolve;
  });
  idb.delayNext("pending", "put", putGate);

  const segment = {
    id: "seg-422",
    offset_ms: 1000,
    english: "Invalid payload",
    chinese: "",
  };
  const queue = new Map([
    [
      segment.id,
      {
        classroomId: "cls-d2",
        segment,
        version: 1,
        seq: 1,
      },
    ],
  ]);

  // Simulate useClassroom.enqueue fire-and-forget putPending
  void journal.putPending({
    key: journalKey("cls-d2", segment.id),
    classroomId: "cls-d2",
    segment,
    version: 1,
    seq: 1,
    updatedAt: 100,
  });

  // Release the delayed put shortly after drainSaves starts
  setTimeout(() => releasePut(), 15);

  const drained = await drainSaves(
    () => queue,
    async () => {
      const result = await flushSegmentBatch({
        queue,
        postBatch: async () => {
          throw new ApiError(422, "Validation failed");
        },
        onAck: async (item) => {
          await journal.ackPending(
            item.classroomId,
            item.segment.id,
            item.version,
          );
          queue.delete(item.segment.id);
        },
        onQuarantine: async (item, statusCode, reason) => {
          const moved = await journal.quarantinePending(
            {
              key: journalKey(item.classroomId, item.segment.id),
              classroomId: item.classroomId,
              segment: item.segment,
              status: statusCode,
              reason,
              quarantinedAt: 200,
            },
            item.version,
          );
          if (!moved) return false;
          queue.delete(item.segment.id);
          return true;
        },
      });
      return result.ok && result.progressed;
    },
    () => false,
  );

  assert.equal(drained, true);
  assert.equal(queue.size, 0);
  assert.deepEqual(await journal.listAllPending(), []);
  const quarantined = await journal.listQuarantinedForClassroom("cls-d2");
  assert.equal(quarantined.length, 1);
  assert.equal(quarantined[0].segment.id, "seg-422");
  assert.equal(quarantined[0].status, 422);
  journal.close();
});

test("SegmentJournal waits for in-flight mutations in listAllPending, listPendingForClassroom, and quarantinePendingForClassroom, isolates rejections, and keeps distinct keys concurrent", async () => {
  const idb = createControllableIndexedDB();
  const journal = createSegmentJournal(idb);

  // 1. listAllPending / listPendingForClassroom / quarantinePendingForClassroom wait for in-flight putPending
  let releasePutA;
  const gateA = new Promise((resolve) => {
    releasePutA = resolve;
  });
  idb.delayNext("pending", "put", gateA);

  const putA = journal.putPending({
    key: journalKey("cls-wait", "seg-a"),
    classroomId: "cls-wait",
    segment: { id: "seg-a", offset_ms: 100, english: "Alpha", chinese: "" },
    version: 1,
    seq: 1,
    updatedAt: 100,
  });

  // Distinct key seg-b should commit without waiting on seg-a
  let segBCommitted = false;
  const putB = journal
    .putPending({
      key: journalKey("cls-wait", "seg-b"),
      classroomId: "cls-wait",
      segment: { id: "seg-b", offset_ms: 200, english: "Beta", chinese: "" },
      version: 1,
      seq: 2,
      updatedAt: 100,
    })
    .then(() => {
      segBCommitted = true;
    });

  await putB;
  assert.equal(
    segBCommitted,
    true,
    "different segment keys must not serialize against each other",
  );

  const listAllPromise = journal.listAllPending();
  const listClassroomPromise = journal.listPendingForClassroom("cls-wait");
  const quarantineClassroomPromise = journal.quarantinePendingForClassroom(
    "cls-wait",
    404,
    "deleted",
  );

  setTimeout(() => releasePutA(), 10);
  const [, listedAll, listedClassroom, moved] = await Promise.all([
    putA,
    listAllPromise,
    listClassroomPromise,
    quarantineClassroomPromise,
  ]);
  assert.deepEqual(
    listedAll.map((e) => e.segment.id),
    ["seg-a", "seg-b"],
  );
  assert.deepEqual(
    listedClassroom.map((e) => e.segment.id),
    ["seg-a", "seg-b"],
  );
  assert.deepEqual(
    moved.map((e) => e.segment.id),
    ["seg-a", "seg-b"],
  );
  assert.deepEqual(await journal.listAllPending(), []);

  // 2. A rejected mutation on a key must not poison later mutations on that same key
  idb.failNext("pending", "put", new Error("Simulated QuotaExceededError"));
  await assert.rejects(
    () =>
      journal.putPending({
        key: journalKey("cls-err", "seg-x"),
        classroomId: "cls-err",
        segment: { id: "seg-x", offset_ms: 100, english: "Fail", chinese: "" },
        version: 1,
        seq: 1,
        updatedAt: 100,
      }),
    /QuotaExceededError/,
  );

  // Subsequent mutation on the same key succeeds
  await journal.putPending({
    key: journalKey("cls-err", "seg-x"),
    classroomId: "cls-err",
    segment: { id: "seg-x", offset_ms: 100, english: "Recovered", chinese: "" },
    version: 2,
    seq: 1,
    updatedAt: 200,
  });
  const recovered = await journal.listPendingForClassroom("cls-err");
  assert.equal(recovered.length, 1);
  assert.equal(recovered[0].segment.english, "Recovered");

  // 3. In-memory fallback serializes all 6 per-key mutators in FIFO order
  const memJournal = createSegmentJournal(null);
  const memEntry = {
    key: journalKey("cls-mem", "seg-m"),
    classroomId: "cls-mem",
    segment: { id: "seg-m", offset_ms: 100, english: "Mem", chinese: "" },
    version: 1,
    seq: 1,
    updatedAt: 100,
  };
  const qEntry = {
    key: memEntry.key,
    classroomId: "cls-mem",
    segment: memEntry.segment,
    status: 422,
    reason: "bad",
    quarantinedAt: 150,
  };
  const p1 = memJournal.putPending(memEntry);
  const p2 = memJournal.quarantinePending(qEntry, 1);
  const p3 = memJournal.restoreQuarantined({ ...memEntry, version: 2 });
  const p4 = memJournal.ackPending("cls-mem", "seg-m", 2);
  const p5 = memJournal.putQuarantined(qEntry);
  const p6 = memJournal.deleteQuarantined("cls-mem", "seg-m");
  const [, quarantinedOk, restoredRes] = await Promise.all([
    p1,
    p2,
    p3,
    p4,
    p5,
    p6,
  ]);
  assert.equal(quarantinedOk, true);
  assert.equal(restoredRes.restored, true);
  assert.deepEqual(await memJournal.listAllPending(), []);
  assert.deepEqual(await memJournal.listAllQuarantined(), []);

  journal.close();
  memJournal.close();
});

test("Journal recovery and late save flush after group dissolution prune retired followers and quarantine stale replays without duplicating transcript", async () => {
  const fakeIdb = createFakeIndexedDB();
  const journal = createSegmentJournal(fakeIdb);
  const classroomId = "cls-dissolve-recovery";
  const segA = "11111111-1111-4111-8111-111111111111";
  const segB = "22222222-2222-4222-8222-222222222222";
  const segC = "33333333-3333-4333-8333-333333333333";

  // Client holds stale pending entries for retired follower B, stale grouped A, and valid new C
  await journal.putPending({
    key: journalKey(classroomId, segA),
    classroomId,
    segment: {
      id: segA,
      offset_ms: 1000,
      english: "Alpha",
      chinese: "旧合并译文",
      translation_group: [segA, segB],
    },
    version: 1,
    seq: 1,
    updatedAt: 100,
  });
  await journal.putPending({
    key: journalKey(classroomId, segB),
    classroomId,
    segment: {
      id: segB,
      offset_ms: 2000,
      english: "Bravo",
      chinese: "",
    },
    version: 1,
    seq: 2,
    updatedAt: 200,
  });
  await journal.putPending({
    key: journalKey(classroomId, segC),
    classroomId,
    segment: {
      id: segC,
      offset_ms: 3000,
      english: "Charlie",
      chinese: "查理",
    },
    version: 1,
    seq: 3,
    updatedAt: 300,
  });

  // Server has dissolved [A, B]: A now holds "Alpha Bravo" with empty Chinese, B is retired
  const serverSegments = [
    {
      id: segA,
      offset_ms: 1000,
      english: "Alpha Bravo",
      chinese: "",
      translation_group: [],
    },
  ];
  const retiredIds = [segB];

  const pendingBefore = await journal.listPendingForClassroom(classroomId);
  const superseded = findSupersededPendingEntries(
    serverSegments,
    pendingBefore,
    retiredIds,
  );
  assert.deepEqual(
    superseded.map((e) => e.segment.id),
    [segA, segB],
  );

  // Merging with retiredIds keeps dissolved A intact, drops retired B, and keeps valid C
  const merged = mergePendingSegments(serverSegments, pendingBefore, retiredIds);
  assert.deepEqual(
    merged.map((s) => ({ id: s.id, english: s.english, chinese: s.chinese })),
    [
      { id: segA, english: "Alpha Bravo", chinese: "" },
      { id: segC, english: "Charlie", chinese: "查理" },
    ],
  );

  // Late save flush before reload: batch [B, C] hits 409 on retired B, splits, quarantines B, and persists C
  const queue = new Map([
    [
      segB,
      {
        classroomId,
        segment: { id: segB, offset_ms: 2000, english: "Bravo", chinese: "" },
        version: 1,
        seq: 2,
      },
    ],
    [
      segC,
      {
        classroomId,
        segment: {
          id: segC,
          offset_ms: 3000,
          english: "Charlie",
          chinese: "查理",
        },
        version: 1,
        seq: 3,
      },
    ],
  ]);
  const persisted = [];
  const flushRes = await flushSegmentBatch({
    queue,
    async postBatch(_cid, segments) {
      if (segments.some((s) => retiredIds.includes(s.id))) {
        const err = new Error("原文片段已合并并解散，请刷新课堂后重试。");
        err.status = 409;
        throw err;
      }
      persisted.push(...segments.map((s) => s.id));
    },
    async onAck(item) {
      queue.delete(item.segment.id);
      await journal.ackPending(item.classroomId, item.segment.id, item.version);
    },
    async onQuarantine(item, status, reason) {
      queue.delete(item.segment.id);
      return journal.quarantinePending(
        {
          key: journalKey(item.classroomId, item.segment.id),
          classroomId: item.classroomId,
          segment: item.segment,
          status,
          reason,
          quarantinedAt: 400,
        },
        item.version,
      );
    },
  });
  assert.equal(flushRes.ok, true);
  assert.equal(flushRes.quarantinedCount, 1);
  assert.deepEqual(persisted, [segC]);
  assert.equal(queue.size, 0);
  const quarantinedRows = await journal.listQuarantinedForClassroom(classroomId);
  assert.deepEqual(
    quarantinedRows.map((q) => ({ id: q.segment.id, status: q.status })),
    [{ id: segB, status: 409 }],
  );

  journal.close();
});

test("Journal recovery and export protect post-dissolution anchor against standalone stale A, stale B, and preserve valid new C", async () => {
  const fakeIdb = createFakeIndexedDB();
  const journal = createSegmentJournal(fakeIdb);
  const classroomId = "cls-dissolve-standalone-anchor";
  const segA = "aaaaaaaa-1111-4111-8111-111111111111";
  const segB = "bbbbbbbb-2222-4222-8222-222222222222";
  const segC = "cccccccc-3333-4333-8333-333333333333";

  // Unacknowledged standalone draft for A (translation_group: []), stale follower B, and valid new C
  await journal.putPending({
    key: journalKey(classroomId, segA),
    classroomId,
    segment: {
      id: segA,
      offset_ms: 1000,
      english: "Alpha",
      chinese: "旧单句初译",
      translation_group: [],
    },
    version: 1,
    seq: 1,
    updatedAt: 100,
  });
  await journal.putPending({
    key: journalKey(classroomId, segB),
    classroomId,
    segment: {
      id: segB,
      offset_ms: 2000,
      english: "Bravo",
      chinese: "",
      translation_group: [],
    },
    version: 1,
    seq: 2,
    updatedAt: 200,
  });
  await journal.putPending({
    key: journalKey(classroomId, segC),
    classroomId,
    segment: {
      id: segC,
      offset_ms: 3000,
      english: "Charlie",
      chinese: "查理",
      translation_group: [],
    },
    version: 1,
    seq: 3,
    updatedAt: 300,
  });

  // Authoritative post-dissolution server state (tested both without and with manually_edited)
  const serverWithoutFlag = [
    {
      id: segA,
      offset_ms: 1000,
      english: "Alpha Bravo",
      chinese: "",
      translation_group: [],
    },
  ];
  const serverWithFlag = [
    {
      ...serverWithoutFlag[0],
      manually_edited: true,
    },
  ];
  const retiredIds = [segB];

  const pendingBefore = await journal.listPendingForClassroom(classroomId);

  for (const serverSegments of [serverWithoutFlag, serverWithFlag]) {
    // Both reconciliation paths must treat standalone stale A and retired B as superseded
    const superseded = findSupersededPendingEntries(
      serverSegments,
      pendingBefore,
      retiredIds,
    );
    assert.deepEqual(
      superseded.map((e) => e.segment.id),
      [segA, segB],
    );

    // Reload / export merge before pruning retains "Alpha Bravo" + "Charlie" without stale translation
    const mergedBeforePrune = mergePendingSegments(
      serverSegments,
      pendingBefore,
      retiredIds,
    );
    assert.deepEqual(
      mergedBeforePrune.map((s) => ({
        id: s.id,
        english: s.english,
        chinese: s.chinese,
        translation_group: s.translation_group,
      })),
      [
        {
          id: segA,
          english: "Alpha Bravo",
          chinese: "",
          translation_group: [],
        },
        {
          id: segC,
          english: "Charlie",
          chinese: "查理",
          translation_group: [],
        },
      ],
    );
  }

  // Prune superseded entries in IndexedDB (matching load/poll/export pruneSupersededPending)
  const toPrune = findSupersededPendingEntries(
    serverWithFlag,
    pendingBefore,
    retiredIds,
  );
  for (const entry of toPrune) {
    await journal.ackPending(classroomId, entry.segment.id, entry.version);
  }
  const pendingAfterPrune = await journal.listPendingForClassroom(classroomId);
  assert.deepEqual(
    pendingAfterPrune.map((e) => e.segment.id),
    [segC],
  );

  // Export after pruning retains "Alpha Bravo" + "Charlie" without duplicating or dropping source text
  const exported = mergePendingSegments(
    serverWithFlag,
    pendingAfterPrune,
    retiredIds,
  );
  assert.deepEqual(
    exported.map((s) => ({ id: s.id, english: s.english, chinese: s.chinese })),
    [
      { id: segA, english: "Alpha Bravo", chinese: "" },
      { id: segC, english: "Charlie", chinese: "查理" },
    ],
  );

  // Fresh explicit_retry on the post-dissolution anchor ("Alpha Bravo") is still preserved
  const freshRetryPending = [
    {
      key: journalKey(classroomId, segA),
      classroomId,
      segment: {
        id: segA,
        offset_ms: 1000,
        english: "Alpha Bravo",
        chinese: "阿尔法布拉沃",
        translation_group: [],
        explicit_retry: true,
      },
      version: 2,
      seq: 4,
      updatedAt: 400,
    },
    ...pendingAfterPrune,
  ];
  assert.deepEqual(
    findSupersededPendingEntries(serverWithFlag, freshRetryPending, retiredIds),
    [],
  );
  const mergedWithRetry = mergePendingSegments(
    serverWithFlag,
    freshRetryPending,
    retiredIds,
  );
  assert.deepEqual(
    mergedWithRetry.map((s) => ({
      id: s.id,
      english: s.english,
      chinese: s.chinese,
    })),
    [
      { id: segA, english: "Alpha Bravo", chinese: "阿尔法布拉沃" },
      { id: segC, english: "Charlie", chinese: "查理" },
    ],
  );

  journal.close();
});

test("verifyBug1: findSupersededPendingEntries and mergePendingSegments skip stale ungrouped drafts for manually edited server rows on reload", () => {
  const serverSegments = [
    {
      seq: 1,
      id: "seg-edited",
      offset_ms: 1000,
      english: "Manual English",
      chinese: "Manual Chinese",
      translation_group: [],
      manually_edited: true,
    },
    {
      seq: 2,
      id: "seg-unedited",
      offset_ms: 2000,
      english: "Unedited English",
      chinese: "",
      translation_group: [],
    },
  ];
  const pendingEntries = [
    {
      key: journalKey("cls-bug1", "seg-edited"),
      classroomId: "cls-bug1",
      segment: {
        id: "seg-edited",
        offset_ms: 1000,
        english: "Original English",
        chinese: "Auto Draft Chinese",
        translation_group: [],
      },
      version: 2,
      seq: 1,
      updatedAt: 1000,
    },
    {
      key: journalKey("cls-bug1", "seg-unedited"),
      classroomId: "cls-bug1",
      segment: {
        id: "seg-unedited",
        offset_ms: 2000,
        english: "Unedited English",
        chinese: "Pending Draft Chinese",
        translation_group: [],
      },
      version: 3,
      seq: 2,
      updatedAt: 2000,
    },
  ];

  const superseded = findSupersededPendingEntries(serverSegments, pendingEntries);
  assert.deepEqual(
    superseded.map((e) => e.segment.id),
    ["seg-edited"],
  );

  const merged = mergePendingSegments(serverSegments, pendingEntries);
  assert.equal(merged.length, 2);
  // Manually edited row preserves both English and Chinese from server.
  assert.equal(merged[0].id, "seg-edited");
  assert.equal(merged[0].english, "Manual English");
  assert.equal(merged[0].chinese, "Manual Chinese");
  assert.equal(merged[0].manually_edited, true);
  // Unedited row still merges its pending draft translation.
  assert.equal(merged[1].id, "seg-unedited");
  assert.equal(merged[1].english, "Unedited English");
  assert.equal(merged[1].chinese, "Pending Draft Chinese");
});

test("findSupersededPendingEntries and mergePendingSegments preserve explicit_retry for cleared manual rows while suppressing stale drafts", () => {
  const serverSegments = [
    {
      seq: 1,
      id: "seg-cleared",
      offset_ms: 1000,
      english: "Cleared English",
      chinese: "",
      translation_group: [],
      manually_edited: true,
    },
    {
      seq: 2,
      id: "seg-filled",
      offset_ms: 2000,
      english: "Manual English",
      chinese: "Manual Chinese",
      translation_group: [],
      manually_edited: true,
    },
  ];
  const pendingEntries = [
    {
      key: journalKey("cls-retry", "seg-cleared"),
      classroomId: "cls-retry",
      segment: {
        id: "seg-cleared",
        offset_ms: 1000,
        english: "Cleared English",
        chinese: "新鲜重试译文",
        translation_group: [],
        explicit_retry: true,
      },
      version: 2,
      seq: 1,
      updatedAt: 1000,
    },
    {
      key: journalKey("cls-retry", "seg-filled"),
      classroomId: "cls-retry",
      segment: {
        id: "seg-filled",
        offset_ms: 2000,
        english: "Manual English",
        chinese: "Late Explicit Retry",
        translation_group: [],
        explicit_retry: true,
      },
      version: 3,
      seq: 2,
      updatedAt: 2000,
    },
  ];

  const superseded = findSupersededPendingEntries(serverSegments, pendingEntries);
  assert.deepEqual(
    superseded.map((e) => e.segment.id),
    ["seg-filled"],
  );

  const merged = mergePendingSegments(serverSegments, pendingEntries);
  assert.equal(merged[0].id, "seg-cleared");
  assert.equal(merged[0].chinese, "新鲜重试译文");
  assert.equal(merged[1].id, "seg-filled");
  assert.equal(merged[1].chinese, "Manual Chinese");

  // Mismatched English snapshot on explicit_retry must be treated as superseded.
  const mismatchServer = [
    {
      seq: 1,
      id: "seg-renamed",
      offset_ms: 1000,
      english: "First new",
      chinese: "",
      translation_group: [],
      manually_edited: true,
    },
  ];
  const mismatchPending = [
    {
      key: journalKey("cls-retry", "seg-renamed"),
      classroomId: "cls-retry",
      segment: {
        id: "seg-renamed",
        offset_ms: 1000,
        english: "First",
        chinese: "Stale Draft",
        translation_group: [],
        explicit_retry: true,
      },
      version: 4,
      seq: 1,
      updatedAt: 3000,
    },
  ];
  assert.deepEqual(
    findSupersededPendingEntries(mismatchServer, mismatchPending).map(
      (e) => e.segment.id,
    ),
    ["seg-renamed"],
  );
  const mergedMismatch = mergePendingSegments(mismatchServer, mismatchPending);
  assert.equal(mergedMismatch[0].english, "First new");
  assert.equal(mergedMismatch[0].chinese, "");
});

test("findSupersededPendingEntries and mergePendingSegments reject stale grouped entries intersecting manually edited anchor (differing or matching English) while retaining independent pending rows", () => {
  // Variant A: verifyBug1 fixture with pending A.translation_group = [A, B] and differing English
  const bug1Server = [
    {
      seq: 1,
      id: "seg-edited",
      offset_ms: 1000,
      english: "Manual English",
      chinese: "Manual Chinese",
      translation_group: [],
      manually_edited: true,
    },
    {
      seq: 2,
      id: "seg-follower",
      offset_ms: 2000,
      english: "Follower English",
      chinese: "从属译文",
      translation_group: [],
    },
  ];
  const bug1Pending = [
    {
      key: journalKey("cls-bug1-grp", "seg-edited"),
      classroomId: "cls-bug1-grp",
      segment: {
        id: "seg-edited",
        offset_ms: 1000,
        english: "Original English",
        chinese: "Auto Draft Chinese",
        translation_group: ["seg-edited", "seg-follower"],
      },
      version: 2,
      seq: 1,
      updatedAt: 1000,
    },
    {
      key: journalKey("cls-bug1-grp", "seg-new"),
      classroomId: "cls-bug1-grp",
      segment: {
        id: "seg-new",
        offset_ms: 3000,
        english: "Charlie",
        chinese: "查理",
        translation_group: [],
      },
      version: 3,
      seq: 2,
      updatedAt: 2000,
    },
  ];

  assert.deepEqual(
    findSupersededPendingEntries(bug1Server, bug1Pending).map(
      (e) => e.segment.id,
    ),
    ["seg-edited"],
  );
  const mergedBug1 = mergePendingSegments(bug1Server, bug1Pending);
  assert.deepEqual(
    mergedBug1.map((s) => ({
      id: s.id,
      english: s.english,
      chinese: s.chinese,
      translation_group: s.translation_group ?? [],
    })),
    [
      {
        id: "seg-edited",
        english: "Manual English",
        chinese: "Manual Chinese",
        translation_group: [],
      },
      {
        id: "seg-follower",
        english: "Follower English",
        chinese: "从属译文",
        translation_group: [],
      },
      {
        id: "seg-new",
        english: "Charlie",
        chinese: "查理",
        translation_group: [],
      },
    ],
  );

  // Variant B: matching English on manually edited server A, ordinary B (not retired),
  // stale grouped pending A=[A, B], plus independent pending C.
  const sameEnglishServer = [
    {
      seq: 1,
      id: "seg-a",
      offset_ms: 1000,
      english: "Alpha",
      chinese: "Manual A",
      translation_group: [],
      manually_edited: true,
    },
    {
      seq: 2,
      id: "seg-b",
      offset_ms: 2000,
      english: "Bravo",
      chinese: "自动B",
      translation_group: [],
    },
  ];
  const sameEnglishPending = [
    {
      key: journalKey("cls-grp-same", "seg-a"),
      classroomId: "cls-grp-same",
      segment: {
        id: "seg-a",
        offset_ms: 1000,
        english: "Alpha",
        chinese: "Stale A",
        translation_group: ["seg-a", "seg-b"],
      },
      version: 2,
      seq: 1,
      updatedAt: 1000,
    },
    {
      key: journalKey("cls-grp-same", "seg-b"),
      classroomId: "cls-grp-same",
      segment: {
        id: "seg-b",
        offset_ms: 2000,
        english: "Bravo",
        chinese: "",
        translation_group: ["seg-a", "seg-b"],
      },
      version: 3,
      seq: 2,
      updatedAt: 1001,
    },
    {
      key: journalKey("cls-grp-same", "seg-c"),
      classroomId: "cls-grp-same",
      segment: {
        id: "seg-c",
        offset_ms: 3000,
        english: "Charlie",
        chinese: "查理",
        translation_group: [],
      },
      version: 4,
      seq: 3,
      updatedAt: 2000,
    },
  ];

  assert.deepEqual(
    findSupersededPendingEntries(sameEnglishServer, sameEnglishPending).map(
      (e) => e.segment.id,
    ),
    ["seg-a", "seg-b"],
  );
  const mergedSameEnglish = mergePendingSegments(
    sameEnglishServer,
    sameEnglishPending,
  );
  assert.deepEqual(
    mergedSameEnglish.map((s) => ({
      id: s.id,
      english: s.english,
      chinese: s.chinese,
      translation_group: s.translation_group ?? [],
    })),
    [
      {
        id: "seg-a",
        english: "Alpha",
        chinese: "Manual A",
        translation_group: [],
      },
      {
        id: "seg-b",
        english: "Bravo",
        chinese: "自动B",
        translation_group: [],
      },
      {
        id: "seg-c",
        english: "Charlie",
        chinese: "查理",
        translation_group: [],
      },
    ],
  );
});

test("findSupersededPendingEntries and mergePendingSegments reject stale grouped entries when only follower B is manually edited while preserving single-row explicit_retry and independent C", () => {
  const serverSegments = [
    {
      seq: 1,
      id: "seg-a",
      offset_ms: 1000,
      english: "Alpha",
      chinese: "自动A",
      translation_group: [],
    },
    {
      seq: 2,
      id: "seg-b",
      offset_ms: 2000,
      english: "Bravo",
      chinese: "Manual B",
      translation_group: [],
      manually_edited: true,
    },
    {
      seq: 3,
      id: "seg-cleared",
      offset_ms: 2500,
      english: "Delta",
      chinese: "",
      translation_group: [],
      manually_edited: true,
    },
  ];
  const pendingEntries = [
    {
      key: journalKey("cls-follower-manual", "seg-a"),
      classroomId: "cls-follower-manual",
      segment: {
        id: "seg-a",
        offset_ms: 1000,
        english: "Alpha",
        chinese: "Stale Merged AB",
        translation_group: ["seg-a", "seg-b"],
      },
      version: 2,
      seq: 1,
      updatedAt: 1000,
    },
    {
      key: journalKey("cls-follower-manual", "seg-b"),
      classroomId: "cls-follower-manual",
      segment: {
        id: "seg-b",
        offset_ms: 2000,
        english: "Bravo",
        chinese: "",
        translation_group: ["seg-a", "seg-b"],
      },
      version: 3,
      seq: 2,
      updatedAt: 1001,
    },
    {
      key: journalKey("cls-follower-manual", "seg-cleared"),
      classroomId: "cls-follower-manual",
      segment: {
        id: "seg-cleared",
        offset_ms: 2500,
        english: "Delta",
        chinese: "重试德尔塔",
        translation_group: [],
        explicit_retry: true,
      },
      version: 4,
      seq: 3,
      updatedAt: 1500,
    },
    {
      key: journalKey("cls-follower-manual", "seg-c"),
      classroomId: "cls-follower-manual",
      segment: {
        id: "seg-c",
        offset_ms: 3000,
        english: "Charlie",
        chinese: "查理",
        translation_group: [],
      },
      version: 5,
      seq: 4,
      updatedAt: 2000,
    },
  ];

  assert.deepEqual(
    findSupersededPendingEntries(serverSegments, pendingEntries).map(
      (e) => e.segment.id,
    ),
    ["seg-a", "seg-b"],
  );
  const merged = mergePendingSegments(serverSegments, pendingEntries);
  assert.deepEqual(
    merged.map((s) => ({
      id: s.id,
      english: s.english,
      chinese: s.chinese,
      translation_group: s.translation_group ?? [],
    })),
    [
      { id: "seg-a", english: "Alpha", chinese: "自动A", translation_group: [] },
      {
        id: "seg-b",
        english: "Bravo",
        chinese: "Manual B",
        translation_group: [],
      },
      {
        id: "seg-cleared",
        english: "Delta",
        chinese: "重试德尔塔",
        translation_group: [],
      },
      {
        id: "seg-c",
        english: "Charlie",
        chinese: "查理",
        translation_group: [],
      },
    ],
  );
});

test("SegmentJournal upgrades IDB v1 -> v2 with pending_speaker store, enforces monotonic tokens, and preserves in-memory fallback", async () => {
  const fakeIdb = createFakeIndexedDB();
  // Seed a v1 database first to verify clean v1 -> v2 upgrade preserves existing stores.
  await new Promise((resolve, reject) => {
    const req = fakeIdb.open("lectureflow-segment-journal", 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      const pending = db.createObjectStore("pending", { keyPath: "key" });
      pending.createIndex("by_classroom", "classroomId", { unique: false });
      const quarantine = db.createObjectStore("quarantine", { keyPath: "key" });
      quarantine.createIndex("by_classroom", "classroomId", { unique: false });
    };
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });

  const journal = createSegmentJournal(fakeIdb);
  const entryA1 = {
    key: journalKey("cls-1", "seg-1"),
    classroomId: "cls-1",
    anchorId: "seg-1",
    targetIds: ["seg-1", "seg-2"],
    speaker: "speaker_2",
    token: 2,
    updatedAt: 2000,
  };
  await journal.putPendingSpeaker(entryA1);
  // Stale lower token must NOT overwrite newer token.
  await journal.putPendingSpeaker({
    ...entryA1,
    speaker: "speaker_1",
    token: 1,
    updatedAt: 1000,
  });
  const entryB = {
    key: journalKey("cls-2", "seg-9"),
    classroomId: "cls-2",
    anchorId: "seg-9",
    targetIds: ["seg-9"],
    speaker: null,
    token: 3,
    updatedAt: 3000,
  };
  await journal.putPendingSpeaker(entryB);

  const all = await journal.listAllPendingSpeakers();
  assert.deepEqual(all, [entryA1, entryB]);
  const cls1Only = await journal.listPendingSpeakersForClassroom("cls-1");
  assert.deepEqual(cls1Only, [entryA1]);

  // Stale ack with wrong token does not delete entryA1.
  await journal.ackPendingSpeaker("cls-1", "seg-1", 1);
  assert.equal((await journal.listPendingSpeakersForClassroom("cls-1")).length, 1);

  // Matching ack deletes entryA1.
  await journal.ackPendingSpeaker("cls-1", "seg-1", 2);
  assert.deepEqual(await journal.listPendingSpeakersForClassroom("cls-1"), []);

  // Reopen a fresh journal over the same IDB to verify durability across reload.
  journal.close();
  const reloaded = createSegmentJournal(fakeIdb);
  assert.deepEqual(await reloaded.listAllPendingSpeakers(), [entryB]);
  reloaded.close();

  // In-memory fallback (null IDBFactory) supports the same contract.
  const memJournal = createSegmentJournal(null);
  await memJournal.putPendingSpeaker(entryA1);
  await memJournal.putPendingSpeaker({ ...entryA1, speaker: "speaker_1", token: 1 });
  assert.deepEqual(await memJournal.listAllPendingSpeakers(), [entryA1]);
  await memJournal.ackPendingSpeaker("cls-1", "seg-1", 1);
  assert.equal((await memJournal.listAllPendingSpeakers()).length, 1);
  await memJournal.ackPendingSpeaker("cls-1", "seg-1", 2);
  assert.deepEqual(await memJournal.listAllPendingSpeakers(), []);
});

test("mergePendingSegments preserves pending.segment.speaker and applyPendingSpeakerEdits overlays queued speaker edits", () => {
  const serverSegments = [
    {
      id: "seg-1",
      offset_ms: 1000,
      english: "Hello",
      chinese: "你好",
      translation_group: [],
      speaker: "speaker_1",
    },
    {
      id: "seg-2",
      offset_ms: 2000,
      english: "World",
      chinese: "世界",
      translation_group: [],
      speaker: "speaker_1",
    },
  ];
  const pendingEntries = [
    {
      key: journalKey("cls-1", "seg-1"),
      classroomId: "cls-1",
      segment: {
        id: "seg-1",
        offset_ms: 1000,
        english: "Hello",
        chinese: "你好",
        translation_group: [],
        speaker: "speaker_2",
      },
      version: 1,
      seq: 1,
      updatedAt: 1000,
    },
  ];
  const merged = mergePendingSegments(serverSegments, pendingEntries);
  assert.equal(merged[0].speaker, "speaker_2");
  assert.equal(merged[1].speaker, "speaker_1");

  const overlaid = applyPendingSpeakerEdits(merged, [
    {
      key: journalKey("cls-1", "seg-2"),
      classroomId: "cls-1",
      anchorId: "seg-2",
      targetIds: ["seg-2"],
      speaker: "speaker_3",
      token: 1,
      updatedAt: 1000,
    },
    {
      key: journalKey("cls-1", "seg-1"),
      classroomId: "cls-1",
      anchorId: "seg-1",
      targetIds: ["seg-1"],
      speaker: null,
      token: 2,
      updatedAt: 2000,
    },
  ]);
  assert.equal(overlaid[0].speaker, undefined);
  assert.equal("speaker" in overlaid[0], false);
  assert.equal(overlaid[1].speaker, "speaker_3");
});

test("ackPendingBatch + onAckBatch clears a 50-segment slice in 1 IndexedDB readwrite transaction and 1 syncQueueState call", async () => {
  const baseIdb = createControllableIndexedDB();
  let pendingReadWriteTxCount = 0;
  const countingIdb = {
    open(name, version) {
      const req = baseIdb.open(name, version);
      let userOnSuccess = null;
      Object.defineProperty(req, "onsuccess", {
        get() {
          return userOnSuccess;
        },
        set(fn) {
          userOnSuccess = fn
            ? (ev) => {
                const db = req.result;
                if (db && !db.__counted) {
                  db.__counted = true;
                  const origTx = db.transaction.bind(db);
                  db.transaction = (stores, mode) => {
                    const list = Array.isArray(stores) ? stores : [stores];
                    if (mode === "readwrite" && list.includes("pending")) {
                      pendingReadWriteTxCount++;
                    }
                    return origTx(stores, mode);
                  };
                }
                return fn(ev);
              }
            : null;
        },
        configurable: true,
      });
      return req;
    },
  };

  const journal = createSegmentJournal(countingIdb);
  const queue = new Map();
  for (let i = 0; i < 50; i++) {
    const id = `seg-${String(i).padStart(2, "0")}`;
    const segment = {
      id,
      offset_ms: i * 1000,
      english: `Segment ${i}`,
      chinese: `中文 ${i}`,
    };
    queue.set(id, { classroomId: "cls-50", segment, version: 1, seq: i + 1 });
    await journal.putPending({
      key: journalKey("cls-50", id),
      classroomId: "cls-50",
      segment,
      version: 1,
      seq: i + 1,
      updatedAt: 1000 + i,
    });
  }

  pendingReadWriteTxCount = 0;
  let syncQueueStateCalls = 0;
  let onAckCalls = 0;

  const res = await flushSegmentBatch({
    queue,
    postBatch: async () => {},
    onAck: () => {
      onAckCalls++;
      throw new Error("onAck should not be called when onAckBatch is provided");
    },
    onAckBatch: async (items) => {
      await journal.ackPendingBatch(
        items[0].classroomId,
        items.map((item) => ({
          segmentId: item.segment.id,
          version: item.version,
        })),
      );
      for (const item of items) {
        if (queue.get(item.segment.id)?.version === item.version) {
          queue.delete(item.segment.id);
        }
      }
      syncQueueStateCalls++;
    },
    onQuarantine: () => true,
  });

  assert.equal(res.ok, true);
  assert.equal(res.progressed, true);
  assert.equal(onAckCalls, 0);
  assert.equal(
    pendingReadWriteTxCount,
    1,
    "50-segment ackPendingBatch must open exactly 1 IndexedDB readwrite transaction",
  );
  assert.equal(
    syncQueueStateCalls,
    1,
    "50-segment batch must trigger syncQueueState exactly once",
  );
  assert.equal(queue.size, 0);
  assert.deepEqual(await journal.listAllPending(), []);

  const reopened = createSegmentJournal(baseIdb);
  assert.deepEqual(await reopened.listAllPending(), []);
  reopened.close();
  journal.close();
});

test("ackPendingBatch preserves a concurrent higher-version putPending in IndexedDB, memoryPending, and queue", async () => {
  const idb = createControllableIndexedDB();
  const journal = createSegmentJournal(idb);
  const queue = new Map();

  for (let i = 0; i < 5; i++) {
    const id = `seg-${i}`;
    const segment = {
      id,
      offset_ms: i * 1000,
      english: `Initial ${i}`,
      chinese: "",
    };
    queue.set(id, { classroomId: "cls-ver", segment, version: 1, seq: i + 1 });
    await journal.putPending({
      key: journalKey("cls-ver", id),
      classroomId: "cls-ver",
      segment,
      version: 1,
      seq: i + 1,
      updatedAt: 1000 + i,
    });
  }

  const res = await flushSegmentBatch({
    queue,
    postBatch: async () => {
      // User edits seg-2 to version 2 while version 1 upload is in flight
      const edited = {
        id: "seg-2",
        offset_ms: 2000,
        english: "Edited 2",
        chinese: "已编辑 2",
      };
      queue.set("seg-2", {
        classroomId: "cls-ver",
        segment: edited,
        version: 2,
        seq: 3,
      });
      await journal.putPending({
        key: journalKey("cls-ver", "seg-2"),
        classroomId: "cls-ver",
        segment: edited,
        version: 2,
        seq: 3,
        updatedAt: 2000,
      });
    },
    onAck: () => {
      throw new Error("should use onAckBatch");
    },
    onAckBatch: async (items) => {
      await journal.ackPendingBatch(
        items[0].classroomId,
        items.map((item) => ({
          segmentId: item.segment.id,
          version: item.version,
        })),
      );
      for (const item of items) {
        if (queue.get(item.segment.id)?.version === item.version) {
          queue.delete(item.segment.id);
        }
      }
    },
    onQuarantine: () => true,
  });

  assert.equal(res.ok, true);
  assert.equal(res.progressed, true);
  assert.equal(queue.size, 1);
  assert.equal(queue.get("seg-2")?.version, 2);
  assert.equal(queue.get("seg-2")?.segment.chinese, "已编辑 2");

  const remaining = await journal.listPendingForClassroom("cls-ver");
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0].segment.id, "seg-2");
  assert.equal(remaining[0].version, 2);

  const reopened = createSegmentJournal(idb);
  const reopenedRemaining = await reopened.listPendingForClassroom("cls-ver");
  assert.equal(reopenedRemaining.length, 1);
  assert.equal(reopenedRemaining[0].segment.id, "seg-2");
  assert.equal(reopenedRemaining[0].version, 2);
  reopened.close();
  journal.close();
});

test("Repro D1 (batched): fire-and-forget putPending followed immediately by ackPendingBatch leaves zero zombie entries", async () => {
  const idb = createControllableIndexedDB();
  const journal = createSegmentJournal(idb);

  let releasePut;
  const putGate = new Promise((resolve) => {
    releasePut = resolve;
  });
  idb.delayNext("pending", "put", putGate);

  const putPromises = [];
  const ackItems = [];
  for (let i = 0; i < 3; i++) {
    const id = `seg-d1-${i}`;
    putPromises.push(
      journal.putPending({
        key: journalKey("cls-d1-batch", id),
        classroomId: "cls-d1-batch",
        segment: { id, offset_ms: i * 1000, english: `Line ${i}`, chinese: "" },
        version: 1,
        seq: i + 1,
        updatedAt: 100 + i,
      }),
    );
    ackItems.push({ segmentId: id, version: 1 });
  }

  // Caller does not await putPending before ackPendingBatch runs
  const ackPromise = journal.ackPendingBatch("cls-d1-batch", ackItems);

  await new Promise((r) => setTimeout(r, 15));
  releasePut();

  await Promise.all([...putPromises, ackPromise]);
  assert.deepEqual(await journal.listAllPending(), []);
  assert.deepEqual(await journal.listPendingForClassroom("cls-d1-batch"), []);

  const reopened = createSegmentJournal(idb);
  assert.deepEqual(await reopened.listAllPending(), []);
  reopened.close();
  journal.close();
});

test("ackPendingBatch deletes only matching versions in memory-only fallback when IndexedDB is unavailable", async () => {
  const memJournal = createSegmentJournal(null);
  for (let i = 1; i <= 3; i++) {
    await memJournal.putPending({
      key: journalKey("cls-mem-batch", `seg-${i}`),
      classroomId: "cls-mem-batch",
      segment: { id: `seg-${i}`, offset_ms: i * 1000, english: `E${i}`, chinese: "" },
      version: 1,
      seq: i,
      updatedAt: 100 * i,
    });
  }
  await memJournal.putPending({
    key: journalKey("cls-mem-batch", "seg-2"),
    classroomId: "cls-mem-batch",
    segment: { id: "seg-2", offset_ms: 2000, english: "E2", chinese: "更新" },
    version: 2,
    seq: 2,
    updatedAt: 500,
  });

  await memJournal.ackPendingBatch("cls-mem-batch", [
    { segmentId: "seg-1", version: 1 },
    { segmentId: "seg-2", version: 1 },
    { segmentId: "seg-3", version: 1 },
  ]);

  const remaining = await memJournal.listPendingForClassroom("cls-mem-batch");
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0].segment.id, "seg-2");
  assert.equal(remaining[0].version, 2);
  memJournal.close();
});

function createClosableFakeIndexedDB() {
  const inner = createFakeIndexedDB();
  const handles = [];
  const openBehaviors = [];
  let openCount = 0;

  const makeClosedError = (kind = "dom") => {
    if (kind === "code11") {
      return { name: "Error", code: 11, message: "Invalid state" };
    }
    if (kind === "message") {
      return new Error("The database connection is closing.");
    }
    const err = new Error(
      "Failed to execute 'transaction' on 'IDBDatabase': The database connection is closing.",
    );
    err.name = "InvalidStateError";
    return err;
  };

  return {
    inner,
    handles,
    get openCount() {
      return openCount;
    },
    get latestHandle() {
      return handles[handles.length - 1] ?? null;
    },
    failNext(storeName, op, error) {
      inner.failNext(storeName, op, error);
    },
    queueOpenBehavior(behavior) {
      openBehaviors.push(behavior);
    },
    simulateBrowserClose(handle = handles[handles.length - 1]) {
      handle.closedByBrowser = true;
      handle.closedError = makeClosedError("dom");
      handle.db.onclose?.({ target: handle.db });
    },
    simulateVersionChange(handle = handles[handles.length - 1]) {
      handle.closedByBrowser = true;
      handle.closedError = makeClosedError("dom");
      handle.db.onversionchange?.({ target: handle.db });
    },
    simulateSilentClose(handle = handles[handles.length - 1], kind = "dom") {
      handle.closedByBrowser = true;
      handle.closedError = makeClosedError(kind);
    },
    open(name, version = 1) {
      openCount += 1;
      const behavior = openBehaviors.shift() ?? { type: "normal" };
      if (behavior.type === "blocked") {
        const req = {
          result: null,
          error: null,
          onupgradeneeded: null,
          onsuccess: null,
          onerror: null,
          onblocked: null,
        };
        queueMicrotask(() => {
          req.onblocked?.({ target: req });
        });
        return req;
      }
      if (behavior.type === "error") {
        const req = {
          result: null,
          error: behavior.error ?? new Error("Open failed"),
          onupgradeneeded: null,
          onsuccess: null,
          onerror: null,
          onblocked: null,
        };
        queueMicrotask(() => {
          req.onerror?.({ target: req });
        });
        return req;
      }
      if (behavior.type === "deferred") {
        const req = {
          result: null,
          error: null,
          onupgradeneeded: null,
          onsuccess: null,
          onerror: null,
          onblocked: null,
        };
        const rawReq = inner.open(name, version);
        const rawDbReady = new Promise((resolve) => {
          rawReq.onupgradeneeded = (evt) => {
            req.result = rawReq.result;
            req.onupgradeneeded?.(evt);
          };
          rawReq.onsuccess = () => resolve(rawReq.result);
        });
        behavior.onRequest({
          async resolveSuccess() {
            const rawDb = await rawDbReady;
            const handle = {
              closedByBrowser: false,
              closedError: null,
              closeCalls: 0,
              db: null,
            };
            const wrappedDb = {
              objectStoreNames: rawDb.objectStoreNames,
              createObjectStore: (...args) => rawDb.createObjectStore(...args),
              onclose: null,
              onversionchange: null,
              transaction(...args) {
                if (handle.closedByBrowser || handle.closeCalls > 0) {
                  throw handle.closedError ?? makeClosedError("dom");
                }
                return rawDb.transaction(...args);
              },
              close() {
                handle.closeCalls += 1;
                rawDb.close();
              },
            };
            handle.db = wrappedDb;
            handles.push(handle);
            req.result = wrappedDb;
            req.onsuccess?.({ target: req });
            return handle;
          },
          fireBlocked() {
            req.onblocked?.({ target: req });
          },
        });
        return req;
      }

      const rawReq = inner.open(name, version);
      const req = {
        result: null,
        error: null,
        onupgradeneeded: null,
        onsuccess: null,
        onerror: null,
        onblocked: null,
      };
      rawReq.onupgradeneeded = (evt) => {
        req.result = rawReq.result;
        req.onupgradeneeded?.(evt);
      };
      rawReq.onsuccess = (evt) => {
        const rawDb = rawReq.result;
        const handle = {
          closedByBrowser: behavior.type === "preclosed",
          closedError:
            behavior.type === "preclosed" ? makeClosedError("dom") : null,
          closeCalls: 0,
          db: null,
        };
        const wrappedDb = {
          objectStoreNames: rawDb.objectStoreNames,
          createObjectStore: (...args) => rawDb.createObjectStore(...args),
          onclose: null,
          onversionchange: null,
          transaction(...args) {
            if (handle.closedByBrowser || handle.closeCalls > 0) {
              throw handle.closedError ?? makeClosedError("dom");
            }
            return rawDb.transaction(...args);
          },
          close() {
            handle.closeCalls += 1;
            rawDb.close();
          },
        };
        handle.db = wrappedDb;
        handles.push(handle);
        req.result = wrappedDb;
        req.onsuccess?.(evt);
      };
      rawReq.onerror = (evt) => {
        req.error = rawReq.error;
        req.onerror?.(evt);
      };
      return req;
    },
  };
}

test("SegmentJournal attaches db.onclose and db.onversionchange to invalidate dbPromise and transparently reopen", async () => {
  const fakeIdb = createClosableFakeIndexedDB();
  const journal = createSegmentJournal(fakeIdb);

  const key1 = journalKey("cls-rc", "seg-1");
  await journal.putPending({
    key: key1,
    classroomId: "cls-rc",
    segment: { id: "seg-1", offset_ms: 1000, english: "First", chinese: "一" },
    version: 1,
    seq: 1,
    updatedAt: 100,
  });

  const handle1 = fakeIdb.latestHandle;
  assert.equal(fakeIdb.openCount, 1);
  assert.equal(typeof handle1.db.onclose, "function");
  assert.equal(typeof handle1.db.onversionchange, "function");

  // Browser closes the connection and fires onclose
  fakeIdb.simulateBrowserClose(handle1);
  const afterClose = await journal.listPendingForClassroom("cls-rc");
  assert.equal(fakeIdb.openCount, 2);
  assert.equal(afterClose.length, 1);
  assert.equal(afterClose[0].segment.chinese, "一");

  // Version change closes the handle and invalidates dbPromise
  const handle2 = fakeIdb.latestHandle;
  fakeIdb.simulateVersionChange(handle2);
  assert.equal(handle2.closeCalls, 1);

  const key2 = journalKey("cls-rc", "seg-2");
  await journal.putPending({
    key: key2,
    classroomId: "cls-rc",
    segment: { id: "seg-2", offset_ms: 2000, english: "Second", chinese: "二" },
    version: 1,
    seq: 2,
    updatedAt: 200,
  });
  assert.equal(fakeIdb.openCount, 3);
  assert.equal(await journal.isDurable(), true);
  assert.equal((await journal.listPendingForClassroom("cls-rc")).length, 2);
  journal.close();
});

test("SegmentJournal retries once on InvalidStateError across read methods and all 7 write methods", async () => {
  const fakeIdb = createClosableFakeIndexedDB();
  const journal = createSegmentJournal(fakeIdb);

  const seg1 = { id: "seg-1", offset_ms: 1000, english: "Alpha", chinese: "甲" };
  const seg2 = { id: "seg-2", offset_ms: 2000, english: "Beta", chinese: "乙" };
  const seg3 = { id: "seg-3", offset_ms: 3000, english: "Gamma", chinese: "丙" };
  const key1 = journalKey("cls-rw", "seg-1");
  const key2 = journalKey("cls-rw", "seg-2");
  const key3 = journalKey("cls-rw", "seg-3");

  // Initial open
  assert.equal(await journal.isDurable(), true);
  assert.equal(fakeIdb.openCount, 1);

  // 1. putPending recovers from silent InvalidStateError
  fakeIdb.simulateSilentClose(fakeIdb.latestHandle, "dom");
  await journal.putPending({
    key: key1,
    classroomId: "cls-rw",
    segment: seg1,
    version: 1,
    seq: 1,
    updatedAt: 100,
  });
  assert.equal(fakeIdb.openCount, 2);

  // Read: listAllPending recovers from error code 11
  fakeIdb.simulateSilentClose(fakeIdb.latestHandle, "code11");
  const allPending = await journal.listAllPending();
  assert.equal(fakeIdb.openCount, 3);
  assert.equal(allPending.length, 1);

  // Read: listPendingForClassroom recovers from closing-connection message
  fakeIdb.simulateSilentClose(fakeIdb.latestHandle, "message");
  const clsPending = await journal.listPendingForClassroom("cls-rw");
  assert.equal(fakeIdb.openCount, 4);
  assert.equal(clsPending.length, 1);

  // 2. ackPending recovers from silent InvalidStateError
  fakeIdb.simulateSilentClose(fakeIdb.latestHandle, "dom");
  await journal.ackPending("cls-rw", "seg-1", 1);
  assert.equal(fakeIdb.openCount, 5);
  assert.deepEqual(await journal.listPendingForClassroom("cls-rw"), []);

  // Seed seg-1 and seg-2 for quarantine tests
  await journal.putPending({
    key: key1,
    classroomId: "cls-rw",
    segment: seg1,
    version: 2,
    seq: 2,
    updatedAt: 200,
  });
  await journal.putPending({
    key: key2,
    classroomId: "cls-rw",
    segment: seg2,
    version: 1,
    seq: 3,
    updatedAt: 300,
  });

  // 3. quarantinePending recovers from silent InvalidStateError
  fakeIdb.simulateSilentClose(fakeIdb.latestHandle, "dom");
  const movedOne = await journal.quarantinePending(
    {
      key: key1,
      classroomId: "cls-rw",
      segment: seg1,
      status: 422,
      reason: "Validation failed",
      quarantinedAt: 400,
    },
    2,
  );
  assert.equal(movedOne, true);
  assert.equal(fakeIdb.openCount, 6);

  // 4. quarantinePendingForClassroom recovers from silent InvalidStateError
  fakeIdb.simulateSilentClose(fakeIdb.latestHandle, "code11");
  const movedClass = await journal.quarantinePendingForClassroom(
    "cls-rw",
    404,
    "Classroom missing",
  );
  assert.equal(movedClass.length, 1);
  assert.equal(movedClass[0].segment.id, "seg-2");
  assert.equal(fakeIdb.openCount, 7);

  // Read: listAllQuarantined & listQuarantinedForClassroom recover
  fakeIdb.simulateSilentClose(fakeIdb.latestHandle, "message");
  assert.equal((await journal.listAllQuarantined()).length, 2);
  assert.equal(fakeIdb.openCount, 8);
  fakeIdb.simulateSilentClose(fakeIdb.latestHandle, "dom");
  assert.equal((await journal.listQuarantinedForClassroom("cls-rw")).length, 2);
  assert.equal(fakeIdb.openCount, 9);

  // 5. restoreQuarantined recovers from silent InvalidStateError
  fakeIdb.simulateSilentClose(fakeIdb.latestHandle, "dom");
  const restored = await journal.restoreQuarantined({
    key: key1,
    classroomId: "cls-rw",
    segment: seg1,
    version: 3,
    seq: 4,
    updatedAt: 500,
  });
  assert.equal(restored.restored, true);
  assert.equal(fakeIdb.openCount, 10);

  // 6. putQuarantined recovers from silent InvalidStateError
  fakeIdb.simulateSilentClose(fakeIdb.latestHandle, "code11");
  await journal.putQuarantined({
    key: key3,
    classroomId: "cls-rw",
    segment: seg3,
    status: 400,
    reason: "Bad segment",
    quarantinedAt: 600,
  });
  assert.equal(fakeIdb.openCount, 11);
  assert.equal((await journal.listQuarantinedForClassroom("cls-rw")).length, 2);

  // 7. deleteQuarantined recovers from silent InvalidStateError
  fakeIdb.simulateSilentClose(fakeIdb.latestHandle, "message");
  await journal.deleteQuarantined("cls-rw", "seg-3");
  assert.equal(fakeIdb.openCount, 12);
  assert.equal((await journal.listQuarantinedForClassroom("cls-rw")).length, 1);
  assert.equal(await journal.isDurable(), true);
  journal.close();

  // Reload confirms all retried writes persisted durably
  const reloaded = createSegmentJournal(fakeIdb);
  assert.deepEqual(
    (await reloaded.listPendingForClassroom("cls-rw")).map((r) => r.segment.id),
    ["seg-1"],
  );
  assert.deepEqual(
    (await reloaded.listQuarantinedForClassroom("cls-rw")).map(
      (r) => r.segment.id,
    ),
    ["seg-2"],
  );
  reloaded.close();
});

test("SegmentJournal closes late handles and does not reopen when journal.close() runs during openDb or retry", async () => {
  const fakeIdb = createClosableFakeIndexedDB();
  let deferredControl = null;
  fakeIdb.queueOpenBehavior({
    type: "deferred",
    onRequest(control) {
      deferredControl = control;
    },
  });

  const journal = createSegmentJournal(fakeIdb);
  const durablePromise = journal.isDurable();
  assert.equal(fakeIdb.openCount, 1);

  // Close while openDb is still in flight
  journal.close();
  const lateHandle = await deferredControl.resolveSuccess();
  assert.equal(await durablePromise, false);
  assert.equal(lateHandle.closeCalls, 1);

  // Subsequent operations must not open a new IndexedDB handle
  await journal.putPending({
    key: journalKey("cls-closed", "seg-1"),
    classroomId: "cls-closed",
    segment: { id: "seg-1", offset_ms: 1000, english: "Late", chinese: "" },
    version: 1,
    seq: 1,
    updatedAt: 100,
  });
  assert.equal(fakeIdb.openCount, 1);

  // Also verify late onsuccess after onblocked closes the late handle
  const fakeIdb2 = createClosableFakeIndexedDB();
  let blockedControl = null;
  fakeIdb2.queueOpenBehavior({
    type: "deferred",
    onRequest(control) {
      blockedControl = control;
    },
  });
  const journal2 = createSegmentJournal(fakeIdb2);
  const blockedCheck = journal2.isDurable();
  blockedControl.fireBlocked();
  assert.equal(await blockedCheck, false);
  const lateAfterBlocked = await blockedControl.resolveSuccess();
  assert.equal(lateAfterBlocked.closeCalls, 1);
  // Once unblocked, a later call can open normally
  assert.equal(await journal2.isDurable(), true);
  assert.equal(fakeIdb2.openCount, 2);
  journal2.close();
});

test("flushSegmentBatch and drainSaves complete without duplicate POSTs on reconnect and when ackPending fails permanently", async () => {
  // Verify hooks/use-classroom.ts guards journal.ackPending inside onAck before dequeuing
  const hookSource = await readFile(
    new URL("../hooks/use-classroom.ts", import.meta.url),
    "utf8",
  );
  const onAckMatch = hookSource.match(
    /onAck:\s*async\s*\(item\)\s*=>\s*\{[\s\S]*?syncQueueState\(\);\s*\}/,
  );
  assert.ok(onAckMatch, "Expected onAck handler in hooks/use-classroom.ts");
  assert.match(
    onAckMatch[0],
    /try\s*\{\s*await journal\.ackPending\(/,
    "onAck must wrap journal.ackPending in try/catch",
  );
  assert.match(
    onAckMatch[0],
    /catch\s*\([^)]*\)\s*\{[\s\S]*?console\.warn\([\s\S]*?\}\s*if\s*\(queue\.current\.get\(item\.segment\.id\)\?\.version === item\.version\)\s*\{\s*queue\.current\.delete\(item\.segment\.id\);/,
    "onAck must still delete saved item from queue.current after ackPending failure",
  );

  // Scenario 1: Handle closes mid-session, single reconnect retry succeeds
  const fakeIdb = createClosableFakeIndexedDB();
  const journal = createSegmentJournal(fakeIdb);
  const seg1 = { id: "seg-1", offset_ms: 1000, english: "Hello", chinese: "你好" };
  const key1 = journalKey("cls-flush", "seg-1");
  await journal.putPending({
    key: key1,
    classroomId: "cls-flush",
    segment: seg1,
    version: 1,
    seq: 1,
    updatedAt: 100,
  });

  const queue1 = new Map([
    ["seg-1", { classroomId: "cls-flush", segment: seg1, version: 1, seq: 1 }],
  ]);
  let postCount1 = 0;
  fakeIdb.simulateSilentClose(fakeIdb.latestHandle, "dom");

  const drained1 = await drainSaves(
    () => queue1,
    async () => {
      const res = await flushSegmentBatch({
        queue: queue1,
        postBatch: async () => {
          postCount1 += 1;
        },
        onAck: async (item) => {
          try {
            await journal.ackPending(
              item.classroomId,
              item.segment.id,
              item.version,
            );
          } catch {
            // Guarded like hooks/use-classroom.ts
          }
          if (queue1.get(item.segment.id)?.version === item.version) {
            queue1.delete(item.segment.id);
          }
        },
      });
      return res.ok;
    },
    () => false,
  );

  assert.equal(drained1, true);
  assert.equal(postCount1, 1);
  assert.equal(queue1.size, 0);
  assert.deepEqual(await journal.listPendingForClassroom("cls-flush"), []);
  journal.close();

  // Scenario 2: Reconnect fails permanently (reopen returns pre-closed handle) ->
  // ackPending rejects after 1 retry, guarded onAck still dequeues without duplicate POSTs,
  // and leftover pending entry reconciles safely via mergePendingSegments on reload.
  const fakeIdb2 = createClosableFakeIndexedDB();
  const journal2 = createSegmentJournal(fakeIdb2);
  await journal2.putPending({
    key: key1,
    classroomId: "cls-flush",
    segment: seg1,
    version: 1,
    seq: 1,
    updatedAt: 100,
  });
  fakeIdb2.simulateSilentClose(fakeIdb2.latestHandle, "dom");
  fakeIdb2.queueOpenBehavior({ type: "preclosed" });

  const queue2 = new Map([
    ["seg-1", { classroomId: "cls-flush", segment: seg1, version: 1, seq: 1 }],
  ]);
  let postCount2 = 0;
  let ackErrorCount = 0;

  const drained2 = await drainSaves(
    () => queue2,
    async () => {
      const res = await flushSegmentBatch({
        queue: queue2,
        postBatch: async () => {
          postCount2 += 1;
        },
        onAck: async (item) => {
          try {
            await journal2.ackPending(
              item.classroomId,
              item.segment.id,
              item.version,
            );
          } catch {
            ackErrorCount += 1;
          }
          if (queue2.get(item.segment.id)?.version === item.version) {
            queue2.delete(item.segment.id);
          }
        },
      });
      return res.ok;
    },
    () => false,
  );

  assert.equal(drained2, true);
  assert.equal(postCount2, 1);
  assert.equal(ackErrorCount, 1);
  assert.equal(queue2.size, 0);
  // Opened initial handle + 1 retry handle (no infinite retry loop)
  assert.equal(fakeIdb2.openCount, 2);
  journal2.close();

  // Reload reconciles leftover pending entry cleanly with server state
  const reloaded2 = createSegmentJournal(fakeIdb2);
  const leftover = await reloaded2.listPendingForClassroom("cls-flush");
  assert.equal(leftover.length, 1);
  const merged = mergePendingSegments([seg1], leftover);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].id, "seg-1");
  assert.equal(merged[0].chinese, "你好");
  reloaded2.close();
});

test("SegmentJournal preserves QuotaExceededError rejection and atomic rollback without retrying or disabling IndexedDB", async () => {
  const fakeIdb = createClosableFakeIndexedDB();
  const journal = createSegmentJournal(fakeIdb);

  const seg = {
    id: "seg-quota",
    offset_ms: 1500,
    english: "Quota sentence",
    chinese: "配额句",
  };
  const key = journalKey("cls-quota", "seg-quota");
  await journal.putQuarantined({
    key,
    classroomId: "cls-quota",
    segment: seg,
    status: 422,
    reason: "Validation error",
    quarantinedAt: 100,
  });

  const openBefore = fakeIdb.openCount;
  const txBefore = fakeIdb.inner.transactions.length;
  const quotaErr = new Error("QuotaExceededError: disk full");
  quotaErr.name = "QuotaExceededError";
  fakeIdb.failNext("pending", "put", quotaErr);

  await assert.rejects(
    () =>
      journal.restoreQuarantined({
        key,
        classroomId: "cls-quota",
        segment: seg,
        version: 2,
        seq: 2,
        updatedAt: 200,
      }),
    /QuotaExceededError/,
  );

  // Must NOT reopen or retry on non-close errors, and transaction must roll back
  assert.equal(fakeIdb.openCount, openBefore);
  const txs = fakeIdb.inner.transactions.slice(txBefore);
  assert.equal(txs.length, 1);
  assert.equal(txs[0].status, "aborted");
  assert.equal(await journal.isDurable(), true);
  assert.equal((await journal.listQuarantinedForClassroom("cls-quota")).length, 1);
  assert.equal((await journal.listPendingForClassroom("cls-quota")).length, 0);
  journal.close();
});

test("SegmentJournal reconnects closed IDB handle on putPendingSpeaker and ackPendingSpeaker", async () => {
  const fakeIdb = createClosableFakeIndexedDB();
  const journal = createSegmentJournal(fakeIdb);
  const entry = {
    key: journalKey("cls-spk-reconnect", "seg-1"),
    classroomId: "cls-spk-reconnect",
    anchorId: "seg-1",
    targetIds: ["seg-1"],
    speaker: "speaker_2",
    token: 1,
    updatedAt: 1000,
  };
  await journal.putPendingSpeaker(entry);
  assert.equal(fakeIdb.openCount, 1);

  // Close the active IDB handle without firing onclose (simulating silent browser close)
  fakeIdb.simulateSilentClose(fakeIdb.latestHandle, "dom");

  const updated = { ...entry, speaker: "speaker_3", token: 2, updatedAt: 2000 };
  await journal.putPendingSpeaker(updated);
  assert.equal(fakeIdb.openCount, 2);
  assert.deepEqual(
    await journal.listPendingSpeakersForClassroom("cls-spk-reconnect"),
    [updated],
  );

  fakeIdb.simulateSilentClose(fakeIdb.latestHandle, "dom");
  await journal.ackPendingSpeaker("cls-spk-reconnect", "seg-1", 2);
  assert.equal(fakeIdb.openCount, 3);
  assert.deepEqual(
    await journal.listPendingSpeakersForClassroom("cls-spk-reconnect"),
    [],
  );

  // After journal.close(), putPendingSpeaker / ackPendingSpeaker must not reopen IDB.
  journal.close();
  const opensAfterClose = fakeIdb.openCount;
  await journal.putPendingSpeaker({ ...entry, token: 3, updatedAt: 3000 });
  await journal.ackPendingSpeaker("cls-spk-reconnect", "seg-1", 3);
  assert.equal(fakeIdb.openCount, opensAfterClose);
});

test("SegmentJournal IDB v1 -> v2 upgrade preserves pre-existing pending and quarantine records and coordinates two tabs via db.onversionchange", async () => {
  const fakeIdb = createClosableFakeIndexedDB();
  const v1Pending = {
    key: journalKey("cls-v1", "seg-p1"),
    classroomId: "cls-v1",
    segment: {
      id: "seg-p1",
      offset_ms: 1000,
      english: "Pre-upgrade pending sentence",
      chinese: "升级前待同步句",
      speaker: "speaker_1",
    },
    version: 2,
    seq: 10,
    updatedAt: 1000,
  };
  const v1Quarantine = {
    key: journalKey("cls-v1", "seg-q1"),
    classroomId: "cls-v1",
    segment: {
      id: "seg-q1",
      offset_ms: 2000,
      english: "Pre-upgrade quarantined sentence",
      chinese: "升级前隔离句",
    },
    status: 422,
    reason: "Validation error",
    quarantinedAt: 1500,
    sourceVersion: 1,
  };

  // 1. Seed a genuine v1 database containing both pending and quarantine records.
  await new Promise((resolve, reject) => {
    const req = fakeIdb.inner.open("lectureflow-segment-journal", 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      const pending = db.createObjectStore("pending", { keyPath: "key" });
      pending.createIndex("by_classroom", "classroomId", { unique: false });
      const quarantine = db.createObjectStore("quarantine", { keyPath: "key" });
      quarantine.createIndex("by_classroom", "classroomId", { unique: false });
    };
    req.onsuccess = () => {
      const db = req.result;
      const tx = db.transaction(["pending", "quarantine"], "readwrite");
      tx.objectStore("pending").put(v1Pending);
      tx.objectStore("quarantine").put(v1Quarantine);
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => reject(tx.error);
    };
    req.onerror = () => reject(req.error);
  });

  // 2. Tab 1 opens the DB (triggering v1 -> v2 upgrade) and verifies all v1 records survived intact.
  const tab1 = createSegmentJournal(fakeIdb);
  const tab2 = createSegmentJournal(fakeIdb);

  assert.deepEqual(await tab1.listAllPending(), [v1Pending]);
  assert.deepEqual(await tab1.listPendingForClassroom("cls-v1"), [v1Pending]);
  assert.deepEqual(await tab1.listAllQuarantined(), [v1Quarantine]);
  assert.deepEqual(await tab1.listQuarantinedForClassroom("cls-v1"), [v1Quarantine]);
  const tab1InitialHandle = fakeIdb.latestHandle;
  assert.equal(fakeIdb.openCount, 1);

  // 3. Simulate concurrent second tab opening while versionchange fires on Tab 1's handle (#144 onversionchange).
  fakeIdb.simulateVersionChange(tab1InitialHandle);
  assert.ok(
    tab1InitialHandle.closeCalls >= 1,
    "Tab 1 db.onversionchange must close its old handle so concurrent tab upgrades are not blocked",
  );

  // Both Tab 2 (fresh open) and Tab 1 (auto-reconnecting after versionchange) operate cleanly over v2.
  const spkEntryTab2 = {
    key: journalKey("cls-v1", "seg-p1"),
    classroomId: "cls-v1",
    anchorId: "seg-p1",
    targetIds: ["seg-p1"],
    speaker: "speaker_2",
    token: 1,
    updatedAt: 2000,
  };
  const spkEntryTab1 = {
    key: journalKey("cls-v2", "seg-p2"),
    classroomId: "cls-v2",
    anchorId: "seg-p2",
    targetIds: ["seg-p2"],
    speaker: "speaker_3",
    token: 2,
    updatedAt: 2500,
  };

  await Promise.all([
    tab2.putPendingSpeaker(spkEntryTab2),
    tab1.putPendingSpeaker(spkEntryTab1),
  ]);

  // All v1 pending & quarantine records remain intact alongside v2 pending_speaker records across both tabs.
  assert.deepEqual(await tab2.listAllPending(), [v1Pending]);
  assert.deepEqual(await tab2.listAllQuarantined(), [v1Quarantine]);
  assert.deepEqual(await tab1.listAllPendingSpeakers(), [spkEntryTab2, spkEntryTab1]);
  assert.deepEqual(await tab2.listAllPendingSpeakers(), [spkEntryTab2, spkEntryTab1]);
  assert.equal(fakeIdb.openCount, 3, "Tab 1 initial + Tab 2 open + Tab 1 reconnect after versionchange");

  tab1.close();
  tab2.close();
});

test("ackPendingBatch retries once on InvalidStateError, honors closed guard, preserves lastClosedErr, and does not retry QuotaExceededError", async () => {
  // 1. Single reconnect retry on silent InvalidStateError
  const fakeIdb = createClosableFakeIndexedDB();
  const journal = createSegmentJournal(fakeIdb);
  const seg1 = { id: "seg-b1", offset_ms: 1000, english: "B1", chinese: "一" };
  const seg2 = { id: "seg-b2", offset_ms: 2000, english: "B2", chinese: "二" };
  await journal.putPending({
    key: journalKey("cls-batch-rc", seg1.id),
    classroomId: "cls-batch-rc",
    segment: seg1,
    version: 1,
    seq: 1,
    updatedAt: 100,
  });
  await journal.putPending({
    key: journalKey("cls-batch-rc", seg2.id),
    classroomId: "cls-batch-rc",
    segment: seg2,
    version: 1,
    seq: 2,
    updatedAt: 200,
  });
  assert.equal(fakeIdb.openCount, 1);

  fakeIdb.simulateSilentClose(fakeIdb.latestHandle, "dom");
  await journal.ackPendingBatch("cls-batch-rc", [
    { segmentId: seg1.id, version: 1 },
    { segmentId: seg2.id, version: 1 },
  ]);
  assert.equal(fakeIdb.openCount, 2);
  assert.deepEqual(await journal.listPendingForClassroom("cls-batch-rc"), []);

  // 2. lastClosedErr semantics: when retry open is blocked/errored, throws InvalidStateError instead of silently falling back
  await journal.putPending({
    key: journalKey("cls-batch-rc", seg1.id),
    classroomId: "cls-batch-rc",
    segment: seg1,
    version: 2,
    seq: 3,
    updatedAt: 300,
  });
  fakeIdb.simulateSilentClose(fakeIdb.latestHandle, "dom");
  fakeIdb.queueOpenBehavior({ type: "blocked" });
  await assert.rejects(
    () =>
      journal.ackPendingBatch("cls-batch-rc", [
        { segmentId: seg1.id, version: 2 },
      ]),
    (err) => err?.name === "InvalidStateError",
  );
  assert.equal(fakeIdb.openCount, 3);

  // 3. Non-close error (QuotaExceededError) rejects without retrying or reopening
  // First reopen cleanly to get a fresh handle
  assert.equal(await journal.isDurable(), true);
  assert.equal(fakeIdb.openCount, 4);
  const quotaErr = new Error("QuotaExceededError: disk full");
  quotaErr.name = "QuotaExceededError";
  fakeIdb.failNext("pending", "delete", quotaErr);
  await assert.rejects(
    () =>
      journal.ackPendingBatch("cls-batch-rc", [
        { segmentId: seg1.id, version: 2 },
      ]),
    /QuotaExceededError/,
  );
  assert.equal(fakeIdb.openCount, 4);

  // 4. closed guard: after journal.close(), ackPendingBatch does not reopen IndexedDB
  const openBeforeClose = fakeIdb.openCount;
  journal.close();
  await journal.ackPendingBatch("cls-batch-rc", [
    { segmentId: seg1.id, version: 2 },
  ]);
  assert.equal(fakeIdb.openCount, openBeforeClose);
});

test("ackPendingBatch honors custom ackPending override for both destructured and shallow-wrapped calls", async () => {
  const idb = createControllableIndexedDB();
  const journal = createSegmentJournal(idb);
  const destructuredCalls = [];
  const origAckPending = journal.ackPending;
  journal.ackPending = async (classroomId, segmentId, version) => {
    destructuredCalls.push({ classroomId, segmentId, version });
    return origAckPending(classroomId, segmentId, version);
  };

  const { ackPendingBatch } = journal;
  await ackPendingBatch("cls-override", [
    { segmentId: "seg-1", version: 1 },
    { segmentId: "seg-2", version: 2 },
  ]);
  assert.deepEqual(destructuredCalls, [
    { classroomId: "cls-override", segmentId: "seg-1", version: 1 },
    { classroomId: "cls-override", segmentId: "seg-2", version: 2 },
  ]);

  const journal2 = createSegmentJournal(idb);
  const wrappedCalls = [];
  const wrapped = {
    ...journal2,
    ackPending: async (classroomId, segmentId, version) => {
      wrappedCalls.push({ classroomId, segmentId, version });
      return journal2.ackPending(classroomId, segmentId, version);
    },
  };
  await wrapped.ackPendingBatch("cls-wrap", [
    { segmentId: "seg-3", version: 1 },
  ]);
  assert.deepEqual(wrappedCalls, [
    { classroomId: "cls-wrap", segmentId: "seg-3", version: 1 },
  ]);

  journal.close();
  journal2.close();
});

test("hooks/use-classroom.ts onAckBatch guards ackPendingBatch and fallback ackPending so permanent errors never cause duplicate POSTs", async () => {
  // Verify hooks/use-classroom.ts guards both ackPendingBatch and per-item fallback ackPending inside onAckBatch
  const hookSource = await readFile(
    new URL("../hooks/use-classroom.ts", import.meta.url),
    "utf8",
  );
  const onAckBatchMatch = hookSource.match(
    /onAckBatch:\s*async\s*\(items\)\s*=>\s*\{[\s\S]*?syncQueueState\(\);\s*\}/,
  );
  assert.ok(
    onAckBatchMatch,
    "Expected onAckBatch handler in hooks/use-classroom.ts",
  );
  assert.match(
    onAckBatchMatch[0],
    /if\s*\(typeof journal\.ackPendingBatch === "function"\)\s*\{\s*try\s*\{\s*await journal\.ackPendingBatch\(/,
    "onAckBatch must wrap journal.ackPendingBatch in try/catch",
  );
  assert.match(
    onAckBatchMatch[0],
    /else\s*\{\s*for\s*\(const item of items\)\s*\{\s*try\s*\{\s*await journal\.ackPending\(/,
    "onAckBatch fallback loop must wrap each journal.ackPending in try/catch",
  );
  assert.match(
    onAckBatchMatch[0],
    /console\.warn\([\s\S]*?for\s*\(const item of items\)\s*\{\s*if\s*\(\s*queue\.current\.get\(item\.segment\.id\)\?\.version === item\.version\s*\)\s*\{\s*queue\.current\.delete\(item\.segment\.id\);/,
    "onAckBatch must still dequeue saved items and syncQueueState after journal ack errors",
  );

  // Scenario 1: ackPendingBatch fails permanently (reopen returns preclosed handle) ->
  // guarded onAckBatch still dequeues all items, syncs once, and never re-POSTs.
  const fakeIdb = createClosableFakeIndexedDB();
  const journal = createSegmentJournal(fakeIdb);
  const segs = [
    { id: "seg-1", offset_ms: 1000, english: "One", chinese: "一" },
    { id: "seg-2", offset_ms: 2000, english: "Two", chinese: "二" },
    { id: "seg-3", offset_ms: 3000, english: "Three", chinese: "三" },
  ];
  const queue = new Map();
  for (let i = 0; i < segs.length; i++) {
    queue.set(segs[i].id, {
      classroomId: "cls-batch-perm",
      segment: segs[i],
      version: 1,
      seq: i + 1,
    });
    await journal.putPending({
      key: journalKey("cls-batch-perm", segs[i].id),
      classroomId: "cls-batch-perm",
      segment: segs[i],
      version: 1,
      seq: i + 1,
      updatedAt: 100 + i,
    });
  }
  fakeIdb.simulateSilentClose(fakeIdb.latestHandle, "dom");
  fakeIdb.queueOpenBehavior({ type: "preclosed" });

  let postCount = 0;
  let ackErrorCount = 0;
  let syncCalls = 0;

  const drained = await drainSaves(
    () => queue,
    async () => {
      const res = await flushSegmentBatch({
        queue,
        postBatch: async () => {
          postCount += 1;
        },
        onAck: () => {
          throw new Error("should use onAckBatch");
        },
        onAckBatch: async (items) => {
          try {
            await journal.ackPendingBatch(
              items[0].classroomId,
              items.map((item) => ({
                segmentId: item.segment.id,
                version: item.version,
              })),
            );
          } catch {
            ackErrorCount += 1;
          }
          for (const item of items) {
            if (queue.get(item.segment.id)?.version === item.version) {
              queue.delete(item.segment.id);
            }
          }
          syncCalls += 1;
        },
      });
      return res.ok;
    },
    () => false,
  );

  assert.equal(drained, true);
  assert.equal(postCount, 1);
  assert.equal(ackErrorCount, 1);
  assert.equal(syncCalls, 1);
  assert.equal(queue.size, 0);
  assert.equal(fakeIdb.openCount, 2);
  journal.close();

  // Reload reconciles leftover pending entries cleanly with server state
  const reloaded = createSegmentJournal(fakeIdb);
  const leftover = await reloaded.listPendingForClassroom("cls-batch-perm");
  assert.equal(leftover.length, 3);
  const merged = mergePendingSegments(segs, leftover);
  assert.equal(merged.length, 3);
  reloaded.close();

  // Scenario 2: Fallback loop partial failure (custom mock without ackPendingBatch;
  // item 1 fails, items 2 and 3 still succeed, all 3 dequeue, zero duplicate POSTs).
  const fallbackQueue = new Map(
    segs.map((seg, i) => [
      seg.id,
      { classroomId: "cls-fallback", segment: seg, version: 1, seq: i + 1 },
    ]),
  );
  const attemptedIds = [];
  const ackedIds = [];
  let fallbackErrors = 0;
  let fallbackPosts = 0;
  let fallbackSyncs = 0;
  const partialMockJournal = {
    ackPending: async (_classroomId, segmentId) => {
      attemptedIds.push(segmentId);
      if (segmentId === "seg-1") {
        throw new Error("Simulated single-item IDB error");
      }
      ackedIds.push(segmentId);
    },
  };

  const fallbackDrained = await drainSaves(
    () => fallbackQueue,
    async () => {
      const res = await flushSegmentBatch({
        queue: fallbackQueue,
        postBatch: async () => {
          fallbackPosts += 1;
        },
        onAck: () => {
          throw new Error("should use onAckBatch");
        },
        onAckBatch: async (items) => {
          if (typeof partialMockJournal.ackPendingBatch === "function") {
            await partialMockJournal.ackPendingBatch(
              items[0].classroomId,
              items.map((item) => ({
                segmentId: item.segment.id,
                version: item.version,
              })),
            );
          } else {
            for (const item of items) {
              try {
                await partialMockJournal.ackPending(
                  item.classroomId,
                  item.segment.id,
                  item.version,
                );
              } catch {
                fallbackErrors += 1;
              }
            }
          }
          for (const item of items) {
            if (fallbackQueue.get(item.segment.id)?.version === item.version) {
              fallbackQueue.delete(item.segment.id);
            }
          }
          fallbackSyncs += 1;
        },
      });
      return res.ok;
    },
    () => false,
  );

  assert.equal(fallbackDrained, true);
  assert.equal(fallbackPosts, 1);
  assert.equal(fallbackErrors, 1);
  assert.equal(fallbackSyncs, 1);
  assert.equal(fallbackQueue.size, 0);
  assert.deepEqual(attemptedIds, ["seg-1", "seg-2", "seg-3"]);
  assert.deepEqual(ackedIds, ["seg-2", "seg-3"]);
});

test("SegmentJournal upgrades IDB v2 -> v3 with pending_bookmark store while preserving existing stores, enforces monotonic tokens, and supports clearPendingBookmarksForClassroom and in-memory fallback", async () => {
  const fakeIdb = createFakeIndexedDB();
  const v2Pending = {
    key: journalKey("cls-1", "seg-p1"),
    classroomId: "cls-1",
    segment: {
      id: "seg-p1",
      offset_ms: 1000,
      english: "Existing pending segment",
      chinese: "现有待同步片段",
    },
    version: 1,
    seq: 1,
    updatedAt: 1000,
  };
  const v2Speaker = {
    key: journalKey("cls-1", "seg-p1"),
    classroomId: "cls-1",
    anchorId: "seg-p1",
    targetIds: ["seg-p1"],
    speaker: "speaker_2",
    token: 1,
    updatedAt: 1100,
  };
  const v2Quarantine = {
    key: journalKey("cls-1", "seg-q1"),
    classroomId: "cls-1",
    segment: {
      id: "seg-q1",
      offset_ms: 2000,
      english: "Quarantined",
      chinese: "",
    },
    statusCode: 400,
    reason: "bad segment",
    quarantinedAt: 1200,
  };

  // Seed a v2 database with pending, pending_speaker, and quarantine records.
  await new Promise((resolve, reject) => {
    const req = fakeIdb.open("lectureflow-segment-journal", 2);
    req.onupgradeneeded = () => {
      const db = req.result;
      const pending = db.createObjectStore("pending", { keyPath: "key" });
      pending.createIndex("by_classroom", "classroomId", { unique: false });
      const pendingSpeaker = db.createObjectStore("pending_speaker", {
        keyPath: "key",
      });
      pendingSpeaker.createIndex("by_classroom", "classroomId", {
        unique: false,
      });
      const quarantine = db.createObjectStore("quarantine", { keyPath: "key" });
      quarantine.createIndex("by_classroom", "classroomId", { unique: false });
    };
    req.onsuccess = () => {
      const db = req.result;
      const tx = db.transaction(
        ["pending", "pending_speaker", "quarantine"],
        "readwrite",
      );
      tx.objectStore("pending").put(v2Pending);
      tx.objectStore("pending_speaker").put(v2Speaker);
      tx.objectStore("quarantine").put(v2Quarantine);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    };
    req.onerror = () => reject(req.error);
  });

  // Open v3 journal and verify all v2 records are preserved intact.
  const journal = createSegmentJournal(fakeIdb);
  assert.deepEqual(await journal.listAllPending(), [v2Pending]);
  assert.deepEqual(await journal.listAllPendingSpeakers(), [v2Speaker]);
  assert.deepEqual(await journal.listAllQuarantined(), [v2Quarantine]);

  const bmA1 = {
    key: journalKey("cls-1", "seg-1"),
    classroomId: "cls-1",
    anchorId: "seg-1",
    targetIds: ["seg-1", "seg-2"],
    bookmarked: true,
    token: 2,
    updatedAt: 2000,
  };
  await journal.putPendingBookmark(bmA1);
  // Stale lower token must NOT overwrite newer token.
  await journal.putPendingBookmark({
    ...bmA1,
    bookmarked: false,
    token: 1,
    updatedAt: 1000,
  });
  const bmB = {
    key: journalKey("cls-2", "seg-9"),
    classroomId: "cls-2",
    anchorId: "seg-9",
    targetIds: ["seg-9"],
    bookmarked: false,
    token: 3,
    updatedAt: 3000,
  };
  await journal.putPendingBookmark(bmB);

  assert.deepEqual(await journal.listAllPendingBookmarks(), [bmA1, bmB]);
  assert.deepEqual(await journal.listPendingBookmarksForClassroom("cls-1"), [
    bmA1,
  ]);

  // Stale ack with wrong token does not delete bmA1.
  await journal.ackPendingBookmark("cls-1", "seg-1", 1);
  assert.equal(
    (await journal.listPendingBookmarksForClassroom("cls-1")).length,
    1,
  );

  // Matching ack deletes bmA1.
  await journal.ackPendingBookmark("cls-1", "seg-1", 2);
  assert.deepEqual(await journal.listPendingBookmarksForClassroom("cls-1"), []);

  // Reopen a fresh journal over the same IDB to verify durability across reload.
  journal.close();
  const reloaded = createSegmentJournal(fakeIdb);
  assert.deepEqual(await reloaded.listAllPendingBookmarks(), [bmB]);
  assert.deepEqual(await reloaded.listAllPending(), [v2Pending]);
  assert.deepEqual(await reloaded.listAllPendingSpeakers(), [v2Speaker]);
  assert.deepEqual(await reloaded.listAllQuarantined(), [v2Quarantine]);

  // clearPendingBookmarksForClassroom removes only entries for the target classroom.
  await reloaded.putPendingBookmark(bmA1);
  await reloaded.clearPendingBookmarksForClassroom("cls-2");
  assert.deepEqual(await reloaded.listAllPendingBookmarks(), [bmA1]);
  assert.deepEqual(
    await reloaded.listPendingBookmarksForClassroom("cls-2"),
    [],
  );
  reloaded.close();

  // In-memory fallback (null IDBFactory) supports the same contract.
  const memJournal = createSegmentJournal(null);
  await memJournal.putPendingBookmark(bmA1);
  await memJournal.putPendingBookmark({
    ...bmA1,
    bookmarked: false,
    token: 1,
  });
  assert.deepEqual(await memJournal.listAllPendingBookmarks(), [bmA1]);
  await memJournal.ackPendingBookmark("cls-1", "seg-1", 1);
  assert.equal((await memJournal.listAllPendingBookmarks()).length, 1);
  await memJournal.ackPendingBookmark("cls-1", "seg-1", 2);
  assert.deepEqual(await memJournal.listAllPendingBookmarks(), []);
  await memJournal.putPendingBookmark(bmB);
  await memJournal.clearPendingBookmarksForClassroom("cls-2");
  assert.deepEqual(await memJournal.listAllPendingBookmarks(), []);
});

test("applyPendingBookmarkEdits overlays queued bookmark toggles across grouped targets in token order and deletes bookmarked on false", () => {
  const segments = [
    {
      id: "seg-1",
      offset_ms: 1000,
      english: "First",
      chinese: "一",
      bookmarked: true,
    },
    {
      id: "seg-2",
      offset_ms: 2000,
      english: "Second anchor",
      chinese: "二和三",
      translation_group: ["seg-2", "seg-3"],
    },
    {
      id: "seg-3",
      offset_ms: 3000,
      english: "Third follower",
      chinese: "",
    },
  ];

  // Empty pending list returns original reference untouched.
  assert.equal(applyPendingBookmarkEdits(segments, []), segments);

  // Unordered entries: token 2 (false) must win over token 1 (true) for seg-1.
  const overlaid = applyPendingBookmarkEdits(segments, [
    {
      key: journalKey("cls-1", "seg-1"),
      classroomId: "cls-1",
      anchorId: "seg-1",
      targetIds: ["seg-1"],
      bookmarked: false,
      token: 2,
      updatedAt: 2000,
    },
    {
      key: journalKey("cls-1", "seg-1-old"),
      classroomId: "cls-1",
      anchorId: "seg-1",
      targetIds: ["seg-1"],
      bookmarked: true,
      token: 1,
      updatedAt: 1000,
    },
    {
      key: journalKey("cls-1", "seg-2"),
      classroomId: "cls-1",
      anchorId: "seg-2",
      targetIds: ["seg-2", "seg-3"],
      bookmarked: true,
      token: 3,
      updatedAt: 3000,
    },
  ]);

  assert.equal(overlaid[0].bookmarked, undefined);
  assert.equal("bookmarked" in overlaid[0], false);
  assert.equal(overlaid[1].bookmarked, true);
  assert.equal(overlaid[2].bookmarked, true);
});

test("SegmentJournal reconnects closed IDB handle on putPendingBookmark, ackPendingBookmark, and clearPendingBookmarksForClassroom", async () => {
  const fakeIdb = createClosableFakeIndexedDB();
  const journal = createSegmentJournal(fakeIdb);
  const entry = {
    key: journalKey("cls-bm-reconnect", "seg-1"),
    classroomId: "cls-bm-reconnect",
    anchorId: "seg-1",
    targetIds: ["seg-1"],
    bookmarked: true,
    token: 1,
    updatedAt: 1000,
  };
  await journal.putPendingBookmark(entry);
  assert.equal(fakeIdb.openCount, 1);

  // Close active IDB handle silently -> putPendingBookmark reconnects and succeeds.
  fakeIdb.simulateSilentClose(fakeIdb.latestHandle, "dom");
  const updated = { ...entry, bookmarked: false, token: 2, updatedAt: 2000 };
  await journal.putPendingBookmark(updated);
  assert.equal(fakeIdb.openCount, 2);
  assert.deepEqual(
    await journal.listPendingBookmarksForClassroom("cls-bm-reconnect"),
    [updated],
  );

  // Close active IDB handle silently -> ackPendingBookmark reconnects and succeeds.
  fakeIdb.simulateSilentClose(fakeIdb.latestHandle, "dom");
  await journal.ackPendingBookmark("cls-bm-reconnect", "seg-1", 2);
  assert.equal(fakeIdb.openCount, 3);
  assert.deepEqual(
    await journal.listPendingBookmarksForClassroom("cls-bm-reconnect"),
    [],
  );

  // Close active IDB handle silently -> clearPendingBookmarksForClassroom reconnects and succeeds.
  await journal.putPendingBookmark({
    ...entry,
    token: 3,
    updatedAt: 3000,
  });
  fakeIdb.simulateSilentClose(fakeIdb.latestHandle, "dom");
  await journal.clearPendingBookmarksForClassroom("cls-bm-reconnect");
  assert.equal(fakeIdb.openCount, 4);
  assert.deepEqual(
    await journal.listPendingBookmarksForClassroom("cls-bm-reconnect"),
    [],
  );

  // After journal.close(), bookmark writes must not reopen IDB.
  journal.close();
  const opensAfterClose = fakeIdb.openCount;
  await journal.putPendingBookmark({ ...entry, token: 4, updatedAt: 4000 });
  await journal.ackPendingBookmark("cls-bm-reconnect", "seg-1", 4);
  await journal.clearPendingBookmarksForClassroom("cls-bm-reconnect");
  assert.equal(fakeIdb.openCount, opensAfterClose);
});

test("deleteQuarantined honors optional expectedSourceVersion guard in both IndexedDB and memory fallback modes", async () => {
  const blockedIdb = {
    open() {
      throw new Error("SecurityError: IndexedDB is disabled");
    },
  };

  for (const [mode, createJournal] of [
    ["indexeddb", () => createSegmentJournal(createFakeIndexedDB())],
    ["memory", () => createSegmentJournal(blockedIdb)],
  ]) {
    const journal = createJournal();
    const classroomId = `cls-del-guard-${mode}`;
    const segId = "seg-guard-1";
    const key = journalKey(classroomId, segId);

    // 1. Quarantine v1 (stores sourceVersion: 1)
    await journal.putPending({
      key,
      classroomId,
      segment: { id: segId, offset_ms: 1000, english: "Draft v1", chinese: "" },
      version: 1,
      seq: 1,
      updatedAt: 100,
    });
    const movedV1 = await journal.quarantinePending(
      {
        key,
        classroomId,
        segment: {
          id: segId,
          offset_ms: 1000,
          english: "Draft v1",
          chinese: "",
        },
        status: 422,
        reason: "v1 invalid",
        quarantinedAt: 110,
      },
      1,
    );
    assert.equal(movedV1, true, `${mode}: v1 should quarantine`);

    // Mismatched expectedSourceVersion must NOT delete v1
    await journal.deleteQuarantined(classroomId, segId, 2);
    let rows = await journal.listQuarantinedForClassroom(classroomId);
    assert.equal(
      rows.length,
      1,
      `${mode}: mismatched expectedSourceVersion must preserve row`,
    );
    assert.equal(rows[0].sourceVersion, 1);

    // Matching expectedSourceVersion deletes v1
    await journal.deleteQuarantined(classroomId, segId, 1);
    rows = await journal.listQuarantinedForClassroom(classroomId);
    assert.equal(
      rows.length,
      0,
      `${mode}: matching expectedSourceVersion must delete row`,
    );

    // 2. Newer quarantine v2 must survive stale deleteQuarantined(..., 1)
    await journal.putPending({
      key,
      classroomId,
      segment: {
        id: segId,
        offset_ms: 1000,
        english: "Draft v2",
        chinese: "版本二",
      },
      version: 2,
      seq: 2,
      updatedAt: 200,
    });
    const movedV2 = await journal.quarantinePending(
      {
        key,
        classroomId,
        segment: {
          id: segId,
          offset_ms: 1000,
          english: "Draft v2",
          chinese: "版本二",
        },
        status: 422,
        reason: "v2 invalid",
        quarantinedAt: 210,
      },
      2,
    );
    assert.equal(movedV2, true, `${mode}: v2 should quarantine`);

    await journal.deleteQuarantined(classroomId, segId, 1);
    rows = await journal.listQuarantinedForClassroom(classroomId);
    assert.equal(
      rows.length,
      1,
      `${mode}: stale expectedSourceVersion=1 must not delete sourceVersion=2`,
    );
    assert.equal(rows[0].sourceVersion, 2);
    assert.equal(rows[0].segment.english, "Draft v2");

    // 3. Omitting expectedSourceVersion deletes unconditionally
    await journal.deleteQuarantined(classroomId, segId);
    rows = await journal.listQuarantinedForClassroom(classroomId);
    assert.equal(
      rows.length,
      0,
      `${mode}: omitted expectedSourceVersion must delete unconditionally`,
    );

    // 4. Legacy quarantine row with sourceVersion === undefined is preserved when
    // expectedSourceVersion is specified, and deleted when omitted.
    await journal.putQuarantined({
      key,
      classroomId,
      segment: {
        id: segId,
        offset_ms: 1000,
        english: "Legacy without sourceVersion",
        chinese: "",
      },
      status: 422,
      reason: "legacy quarantine",
      quarantinedAt: 300,
    });
    await journal.deleteQuarantined(classroomId, segId, 1);
    rows = await journal.listQuarantinedForClassroom(classroomId);
    assert.equal(
      rows.length,
      1,
      `${mode}: legacy row with sourceVersion === undefined must be preserved when expectedSourceVersion is specified`,
    );
    assert.equal(rows[0].sourceVersion, undefined);

    await journal.deleteQuarantined(classroomId, segId);
    rows = await journal.listQuarantinedForClassroom(classroomId);
    assert.equal(
      rows.length,
      0,
      `${mode}: legacy row must be deleted when expectedSourceVersion is omitted`,
    );

    journal.close();
  }
});

test("Concurrent enqueue during in-flight quarantinePending removes superseded quarantine, skips UI alert, and lets v2 save cleanly", async () => {
  const fakeIdb = createFakeIndexedDB();
  const journal = createSegmentJournal(fakeIdb);
  const classroomId = "cls-race-superseded";
  const segId = "seg-race-1";

  const v1Seg = {
    id: segId,
    offset_ms: 1000,
    english: "Stale v1 bad payload",
    chinese: "",
  };
  const v2Seg = {
    id: segId,
    offset_ms: 1000,
    english: "Fresh v2 valid payload",
    chinese: "版本二译文",
  };

  const queue = new Map();
  let quarantinedUI = [];
  let syncQueueCalls = 0;

  const enqueue = (cid, segment, version, seq) => {
    const k = journalKey(cid, segment.id);
    queue.set(segment.id, { classroomId: cid, segment, version, seq });
    if (quarantinedUI.some((q) => q.key === k)) {
      quarantinedUI = quarantinedUI.filter((q) => q.key !== k);
      void journal.deleteQuarantined(cid, segment.id).catch(() => undefined);
    }
    syncQueueCalls += 1;
    void journal
      .putPending({
        key: k,
        classroomId: cid,
        segment,
        version,
        seq,
        updatedAt: Date.now(),
      })
      .catch(() => undefined);
  };

  enqueue(classroomId, v1Seg, 1, 1);
  // Ensure v1 putPending settles before flush starts
  await journal.listAllPending();

  // Wrap quarantinePending so we can deterministically trigger enqueue(v2)
  // while journal.quarantinePending(v1) is in flight (after IDB write finishes,
  // before onQuarantine resumes).
  let releaseQuarantinePending;
  const quarantineInFlight = new Promise((resolve) => {
    releaseQuarantinePending = resolve;
  });
  let markQuarantineEntered;
  const quarantineEntered = new Promise((resolve) => {
    markQuarantineEntered = resolve;
  });

  const wrappedJournal = {
    ...journal,
    quarantinePending: async (entry, expectedVersion) => {
      const moved = await journal.quarantinePending(entry, expectedVersion);
      markQuarantineEntered();
      await quarantineInFlight;
      return moved;
    },
  };

  // Exercise the shared production helper directly
  const makeOnQuarantine = (activeJournal, onWarn) => (
    item,
    statusCode,
    reason,
  ) =>
    quarantineQueuedSegment({
      queue,
      item,
      statusCode,
      reason,
      key: journalKey(item.classroomId, item.segment.id),
      quarantinePending: (entry, expectedVersion) =>
        activeJournal.quarantinePending(entry, expectedVersion),
      deleteQuarantined: (cid, segmentId, expectedVersion) =>
        activeJournal.deleteQuarantined(cid, segmentId, expectedVersion),
      onCommitted: (entry) => {
        quarantinedUI = [
          ...quarantinedUI.filter((q) => q.key !== entry.key),
          entry,
        ];
      },
      onSyncQueue: () => {
        syncQueueCalls += 1;
      },
      onCleanupError: onWarn,
    });

  const savedOnServer = [];
  const flush1Promise = flushSegmentBatch({
    queue,
    postBatch: async (_cid, batch) => {
      if (batch.some((s) => s.english === v1Seg.english)) {
        throw new ApiError(422, "Invalid v1 payload");
      }
      savedOnServer.push(...batch);
    },
    onAck: async (item) => {
      await journal.ackPending(item.classroomId, item.segment.id, item.version);
      if (queue.get(item.segment.id)?.version === item.version) {
        queue.delete(item.segment.id);
      }
    },
    onQuarantine: makeOnQuarantine(wrappedJournal),
  });

  // Wait until v1 is quarantined in IDB, then enqueue v2 before onQuarantine resumes
  await quarantineEntered;
  enqueue(classroomId, v2Seg, 2, 1);
  releaseQuarantinePending();

  const flush1 = await flush1Promise;
  assert.equal(flush1.ok, true);
  assert.equal(flush1.quarantinedCount, 0);
  assert.equal(flush1.pauseSync, false);
  assert.equal(quarantinedUI.length, 0);
  assert.equal(queue.get(segId)?.version, 2);
  assert.deepEqual(await journal.listAllQuarantined(), []);

  // Second flush saves v2 cleanly
  const flush2 = await flushSegmentBatch({
    queue,
    postBatch: async (_cid, batch) => {
      savedOnServer.push(...batch);
    },
    onAck: async (item) => {
      await journal.ackPending(item.classroomId, item.segment.id, item.version);
      if (queue.get(item.segment.id)?.version === item.version) {
        queue.delete(item.segment.id);
      }
    },
    onQuarantine: makeOnQuarantine(journal),
  });

  assert.equal(flush2.ok, true);
  assert.equal(flush2.quarantinedCount, 0);
  assert.equal(queue.size, 0);
  assert.equal(quarantinedUI.length, 0);
  assert.deepEqual(await journal.listAllPending(), []);
  assert.deepEqual(await journal.listAllQuarantined(), []);
  assert.deepEqual(
    savedOnServer.map((s) => [s.id, s.english, s.chinese]),
    [[segId, v2Seg.english, v2Seg.chinese]],
  );

  // Edge case: if deleteQuarantined throws during superseded cleanup,
  // log warning, keep stale entry out of UI state, and still return "superseded".
  const warnings = [];
  const segId2 = "seg-race-2";
  queue.set(segId2, {
    classroomId,
    segment: { id: segId2, offset_ms: 2000, english: "Old v1", chinese: "" },
    version: 1,
    seq: 2,
  });
  const throwingJournal = {
    quarantinePending: async () => {
      // Simulate concurrent classroom switch / newer version arriving during await
      queue.set(segId2, {
        classroomId: "cls-other",
        segment: {
          id: segId2,
          offset_ms: 2000,
          english: "Other classroom",
          chinese: "",
        },
        version: 1,
        seq: 3,
      });
      return true;
    },
    deleteQuarantined: async () => {
      throw new Error("Simulated IDB delete failure");
    },
  };
  const syncBefore = syncQueueCalls;
  const onQ = makeOnQuarantine(throwingJournal, (err) => warnings.push(err));
  const outcome = await onQ(
    {
      classroomId,
      segment: { id: segId2, offset_ms: 2000, english: "Old v1", chinese: "" },
      version: 1,
      seq: 2,
    },
    400,
    "Bad request",
  );
  assert.equal(outcome, "superseded");
  assert.equal(warnings.length, 1);
  assert.equal(quarantinedUI.length, 0);
  assert.equal(syncQueueCalls, syncBefore + 1);
  assert.equal(queue.get(segId2)?.classroomId, "cls-other");

  // Source wiring check on hooks/use-classroom.ts
  const hookSource = await readFile(
    new URL("../hooks/use-classroom.ts", import.meta.url),
    "utf8",
  );
  assert.match(
    hookSource,
    /onQuarantine:\s*\(item,\s*statusCode,\s*reason\)\s*=>\s*quarantineQueuedSegment\(\{/,
  );

  journal.close();
});

test("SegmentJournal recovers from transient AbortError in listAllPending and backfills dirty pending segments and speaker edits across reload", async () => {
  const fakeIdb = createClosableFakeIndexedDB();
  let now = 10_000;
  const journal = createSegmentJournal(fakeIdb, {
    now: () => now,
    initialCooldownMs: 1_000,
    maxCooldownMs: 10_000,
  });

  // Pre-fault durable write
  await journal.putPending({
    key: journalKey("cls-abort", "seg-pre"),
    classroomId: "cls-abort",
    segment: { id: "seg-pre", offset_ms: 1000, english: "Before fault", chinese: "故障前" },
    version: 1,
    seq: 1,
    updatedAt: now,
  });
  assert.equal(await journal.isDurable(), true);
  assert.equal(fakeIdb.openCount, 1);

  // Inject one transient AbortError on listAllPending
  const abortErr = new Error("Transaction aborted by browser");
  abortErr.name = "AbortError";
  fakeIdb.failNext("pending", "getAll", abortErr);

  const fallbackRows = await journal.listAllPending();
  assert.equal(fallbackRows.length, 1);
  assert.equal(fallbackRows[0].segment.id, "seg-pre");

  // During cooldown, isDurable() is false and factory.open is not called
  assert.equal(await journal.isDurable(), false);
  assert.equal(fakeIdb.openCount, 1);

  // Writes during degraded cooldown stay in memory and are tracked as dirty
  now += 500;
  await journal.putPending({
    key: journalKey("cls-abort", "seg-during"),
    classroomId: "cls-abort",
    segment: { id: "seg-during", offset_ms: 2000, english: "During fault", chinese: "故障中" },
    version: 1,
    seq: 2,
    updatedAt: now,
  });
  await journal.putPendingSpeaker({
    key: journalKey("cls-abort", "seg-during"),
    classroomId: "cls-abort",
    anchorId: "seg-during",
    targetIds: ["seg-during"],
    speaker: "speaker_2",
    token: 1,
    updatedAt: now,
  });
  assert.equal(fakeIdb.openCount, 1);
  assert.equal((await journal.listPendingForClassroom("cls-abort")).length, 2);
  assert.equal((await journal.listPendingSpeakersForClassroom("cls-abort")).length, 1);

  // Advance clock past 1s cooldown: next operation reopens IDB and backfills dirty entries
  now += 600;
  assert.equal(await journal.isDurable(), true);
  assert.equal(fakeIdb.openCount, 2);

  // Post-fault durable write
  await journal.putPending({
    key: journalKey("cls-abort", "seg-post"),
    classroomId: "cls-abort",
    segment: { id: "seg-post", offset_ms: 3000, english: "After fault", chinese: "故障后" },
    version: 1,
    seq: 3,
    updatedAt: now,
  });
  journal.close();

  // Simulated full page reload: all pre-, during-, and post-fault writes survived in IDB
  const reloaded = createSegmentJournal(fakeIdb);
  assert.equal(await reloaded.isDurable(), true);
  const persistedPending = await reloaded.listPendingForClassroom("cls-abort");
  assert.deepEqual(
    persistedPending.map((r) => r.segment.id),
    ["seg-pre", "seg-during", "seg-post"],
  );
  const persistedSpeakers = await reloaded.listPendingSpeakersForClassroom("cls-abort");
  assert.equal(persistedSpeakers.length, 1);
  assert.equal(persistedSpeakers[0].anchorId, "seg-during");
  assert.equal(persistedSpeakers[0].speaker, "speaker_2");
  reloaded.close();
});

test("SegmentJournal recovers from two consecutive InvalidStateError faults in listPendingForClassroom and preserves version/token guards on backfill", async () => {
  const fakeIdb = createClosableFakeIndexedDB();
  let now = 20_000;
  const journal = createSegmentJournal(fakeIdb, {
    now: () => now,
    initialCooldownMs: 1_000,
    maxCooldownMs: 10_000,
  });

  await journal.putPending({
    key: journalKey("cls-inv", "seg-1"),
    classroomId: "cls-inv",
    segment: { id: "seg-1", offset_ms: 1000, english: "Original", chinese: "原始" },
    version: 1,
    seq: 1,
    updatedAt: now,
  });
  await journal.putPendingSpeaker({
    key: journalKey("cls-inv", "seg-1"),
    classroomId: "cls-inv",
    anchorId: "seg-1",
    targetIds: ["seg-1"],
    speaker: "speaker_1",
    token: 1,
    updatedAt: now,
  });

  // Trigger two consecutive InvalidStateError faults on listPendingForClassroom
  fakeIdb.simulateSilentClose(fakeIdb.latestHandle, "dom");
  fakeIdb.queueOpenBehavior({ type: "preclosed" });

  const fallbackList = await journal.listPendingForClassroom("cls-inv");
  assert.equal(fallbackList.length, 1);
  assert.equal(fakeIdb.openCount, 2);
  // In cooldown now, NOT permanently disabled
  assert.equal(await journal.isDurable(), false);

  // Write dirty entries in degraded mode:
  // - seg-1 at version 2 (will be superseded by another tab writing version 5 to disk)
  // - seg-2 at version 1 (new entry that must be backfilled)
  // - speaker edit at token 2 (will be superseded by another tab writing token 5 to disk)
  // - speaker edit for seg-2 at token 1 (must be backfilled)
  now += 200;
  await journal.putPending({
    key: journalKey("cls-inv", "seg-1"),
    classroomId: "cls-inv",
    segment: { id: "seg-1", offset_ms: 1000, english: "Stale degraded", chinese: "旧降级" },
    version: 2,
    seq: 99,
    updatedAt: now,
  });
  await journal.putPending({
    key: journalKey("cls-inv", "seg-2"),
    classroomId: "cls-inv",
    segment: { id: "seg-2", offset_ms: 2000, english: "New degraded", chinese: "新降级" },
    version: 1,
    seq: 2,
    updatedAt: now,
  });
  await journal.putPendingSpeaker({
    key: journalKey("cls-inv", "seg-1"),
    classroomId: "cls-inv",
    anchorId: "seg-1",
    targetIds: ["seg-1"],
    speaker: "speaker_stale",
    token: 2,
    updatedAt: now,
  });
  await journal.putPendingSpeaker({
    key: journalKey("cls-inv", "seg-2"),
    classroomId: "cls-inv",
    anchorId: "seg-2",
    targetIds: ["seg-2"],
    speaker: "speaker_new",
    token: 1,
    updatedAt: now,
  });

  // Simulate another tab writing newer version (5) and newer token (5) directly to disk
  const otherTab = createSegmentJournal(fakeIdb);
  await otherTab.putPending({
    key: journalKey("cls-inv", "seg-1"),
    classroomId: "cls-inv",
    segment: { id: "seg-1", offset_ms: 1000, english: "Newer disk", chinese: "磁盘更新" },
    version: 5,
    seq: 1,
    updatedAt: now + 50,
  });
  await otherTab.putPendingSpeaker({
    key: journalKey("cls-inv", "seg-1"),
    classroomId: "cls-inv",
    anchorId: "seg-1",
    targetIds: ["seg-1"],
    speaker: "speaker_disk_newer",
    token: 5,
    updatedAt: now + 50,
  });
  otherTab.close();

  // Expire cooldown: journal reopens and reconciles dirty memory entries without overwriting newer disk entries
  now += 1_000;
  const recoveredPending = await journal.listPendingForClassroom("cls-inv");
  assert.equal(await journal.isDurable(), true);
  assert.deepEqual(
    recoveredPending.map((r) => [r.segment.id, r.version, r.segment.english]),
    [
      ["seg-1", 5, "Newer disk"],
      ["seg-2", 1, "New degraded"],
    ],
  );
  journal.close();

  // Verify after full reload
  const reloaded = createSegmentJournal(fakeIdb);
  const reloadedPending = await reloaded.listPendingForClassroom("cls-inv");
  assert.deepEqual(
    reloadedPending.map((r) => [r.segment.id, r.version, r.segment.english]),
    [
      ["seg-1", 5, "Newer disk"],
      ["seg-2", 1, "New degraded"],
    ],
  );
  const reloadedSpeakers = await reloaded.listPendingSpeakersForClassroom("cls-inv");
  assert.deepEqual(
    reloadedSpeakers.map((r) => [r.anchorId, r.token, r.speaker]),
    [
      ["seg-2", 1, "speaker_new"],
      ["seg-1", 5, "speaker_disk_newer"],
    ],
  );
  reloaded.close();
});

test("SegmentJournal handles transient UnknownError in openDb with bounded exponential backoff and backfills after recovery", async () => {
  const fakeIdb = createClosableFakeIndexedDB();
  let now = 30_000;
  const journal = createSegmentJournal(fakeIdb, {
    now: () => now,
    initialCooldownMs: 1_000,
    maxCooldownMs: 10_000,
  });

  const makeUnknownErr = () => {
    const err = new Error("Internal I/O error");
    err.name = "UnknownError";
    return err;
  };

  // Queue 5 consecutive UnknownError open failures to test exponential backoff capping (1s, 2s, 4s, 8s, 10s)
  for (let i = 0; i < 5; i += 1) {
    fakeIdb.queueOpenBehavior({ type: "error", error: makeUnknownErr() });
  }

  // Failure 1 -> cooldown 1000ms
  assert.equal(await journal.isDurable(), false);
  assert.equal(fakeIdb.openCount, 1);

  // Buffer writes during cooldown
  await journal.putPending({
    key: journalKey("cls-unk", "seg-1"),
    classroomId: "cls-unk",
    segment: { id: "seg-1", offset_ms: 1000, english: "Buffered", chinese: "缓冲" },
    version: 1,
    seq: 1,
    updatedAt: now,
  });
  await journal.putPendingSpeaker({
    key: journalKey("cls-unk", "seg-1"),
    classroomId: "cls-unk",
    anchorId: "seg-1",
    targetIds: ["seg-1"],
    speaker: "speaker_4",
    token: 1,
    updatedAt: now,
  });
  // Still inside 1s cooldown -> no additional factory.open calls
  now += 999;
  assert.equal(await journal.isDurable(), false);
  assert.equal(fakeIdb.openCount, 1);

  // At +1000ms -> Failure 2 -> cooldown 2000ms
  now += 1;
  assert.equal(await journal.isDurable(), false);
  assert.equal(fakeIdb.openCount, 2);
  now += 1_999;
  assert.equal(await journal.isDurable(), false);
  assert.equal(fakeIdb.openCount, 2);

  // At +2000ms -> Failure 3 -> cooldown 4000ms
  now += 1;
  assert.equal(await journal.isDurable(), false);
  assert.equal(fakeIdb.openCount, 3);
  now += 3_999;
  assert.equal(await journal.isDurable(), false);
  assert.equal(fakeIdb.openCount, 3);

  // At +4000ms -> Failure 4 -> cooldown 8000ms
  now += 1;
  assert.equal(await journal.isDurable(), false);
  assert.equal(fakeIdb.openCount, 4);
  now += 7_999;
  assert.equal(await journal.isDurable(), false);
  assert.equal(fakeIdb.openCount, 4);

  // At +8000ms -> Failure 5 -> cooldown capped at 10000ms
  now += 1;
  assert.equal(await journal.isDurable(), false);
  assert.equal(fakeIdb.openCount, 5);
  now += 9_999;
  assert.equal(await journal.isDurable(), false);
  assert.equal(fakeIdb.openCount, 5);

  // At +10000ms -> openDb succeeds, resets backoff, and backfills buffered entries
  now += 1;
  assert.equal(await journal.isDurable(), true);
  assert.equal(fakeIdb.openCount, 6);
  journal.close();

  const reloaded = createSegmentJournal(fakeIdb);
  assert.deepEqual(
    (await reloaded.listPendingForClassroom("cls-unk")).map((r) => r.segment.id),
    ["seg-1"],
  );
  assert.deepEqual(
    (await reloaded.listPendingSpeakersForClassroom("cls-unk")).map((r) => r.speaker),
    ["speaker_4"],
  );
  reloaded.close();
});

test("SegmentJournal latches permanent fallback on missing indexedDB and SecurityError without repeated reopen attempts", async () => {
  // 1. Missing IDBFactory
  const nullJournal = createSegmentJournal(null);
  assert.equal(await nullJournal.isDurable(), false);
  await nullJournal.putPending({
    key: journalKey("cls-null", "seg-1"),
    classroomId: "cls-null",
    segment: { id: "seg-1", offset_ms: 1000, english: "Mem", chinese: "内存" },
    version: 1,
    seq: 1,
    updatedAt: 100,
  });
  assert.equal((await nullJournal.listPendingForClassroom("cls-null")).length, 1);
  nullJournal.close();

  // 2. SecurityError via request.onerror
  const fakeIdb = createClosableFakeIndexedDB();
  let now = 40_000;
  const secErr = new Error("The operation is insecure.");
  secErr.name = "SecurityError";
  fakeIdb.queueOpenBehavior({ type: "error", error: secErr });

  const secJournal = createSegmentJournal(fakeIdb, {
    now: () => now,
    initialCooldownMs: 1_000,
    maxCooldownMs: 10_000,
  });
  assert.equal(await secJournal.isDurable(), false);
  assert.equal(fakeIdb.openCount, 1);

  // Even long after cooldown would have expired, no reopen attempt is made
  now += 60_000;
  await secJournal.putPending({
    key: journalKey("cls-sec", "seg-1"),
    classroomId: "cls-sec",
    segment: { id: "seg-1", offset_ms: 1000, english: "Denied", chinese: "拒绝" },
    version: 1,
    seq: 1,
    updatedAt: now,
  });
  assert.equal(await secJournal.isDurable(), false);
  assert.equal(fakeIdb.openCount, 1);
  assert.equal((await secJournal.listPendingForClassroom("cls-sec")).length, 1);
  secJournal.close();

  // 3. Synchronous SecurityError thrown by factory.open()
  let syncOpens = 0;
  const throwingFactory = {
    open() {
      syncOpens += 1;
      const err = new Error("Access denied");
      err.name = "SecurityError";
      throw err;
    },
  };
  const syncSecJournal = createSegmentJournal(throwingFactory, {
    now: () => now,
    initialCooldownMs: 1_000,
  });
  assert.equal(await syncSecJournal.isDurable(), false);
  assert.equal(syncOpens, 1);
  now += 60_000;
  assert.equal(await syncSecJournal.isDurable(), false);
  assert.equal(syncOpens, 1);
  syncSecJournal.close();

  // 4. VersionError via request.onerror also latches permanent fallback without reopen loops
  const verIdb = createClosableFakeIndexedDB();
  const verErr = new Error("The requested version is less than the existing version.");
  verErr.name = "VersionError";
  verIdb.queueOpenBehavior({ type: "error", error: verErr });
  const verJournal = createSegmentJournal(verIdb, {
    now: () => now,
    initialCooldownMs: 1_000,
    maxCooldownMs: 10_000,
  });
  assert.equal(await verJournal.isDurable(), false);
  assert.equal(verIdb.openCount, 1);
  now += 60_000;
  assert.equal(await verJournal.isDurable(), false);
  assert.equal(verIdb.openCount, 1);
  verJournal.close();
});

test("SegmentJournal preserves dirty memory reads and reports isDurable() === false when backfill hits QuotaExceededError, then recovers after cooldown", async () => {
  const fakeIdb = createClosableFakeIndexedDB();
  let now = 50_000;
  const journal = createSegmentJournal(fakeIdb, {
    now: () => now,
    initialCooldownMs: 1_000,
    maxCooldownMs: 10_000,
  });

  // Persist initial entry to IDB
  await journal.putPending({
    key: journalKey("cls-quota", "seg-1"),
    classroomId: "cls-quota",
    segment: { id: "seg-1", offset_ms: 1000, english: "On disk", chinese: "磁盘" },
    version: 1,
    seq: 1,
    updatedAt: now,
  });
  assert.equal(await journal.isDurable(), true);

  // Trigger transient AbortError to enter degraded cooldown
  const abortErr = new Error("Transaction aborted");
  abortErr.name = "AbortError";
  fakeIdb.failNext("pending", "getAll", abortErr);
  const degradedList = await journal.listAllPending();
  assert.equal(degradedList.length, 1);
  assert.equal(await journal.isDurable(), false);

  // Perform dirty mutations during degraded cooldown
  await journal.putPending({
    key: journalKey("cls-quota", "seg-2"),
    classroomId: "cls-quota",
    segment: { id: "seg-2", offset_ms: 2000, english: "Dirty pending", chinese: "脏内存" },
    version: 1,
    seq: 2,
    updatedAt: now + 10,
  });
  await journal.putPendingSpeaker({
    key: journalKey("cls-quota", "seg-2"),
    classroomId: "cls-quota",
    anchorId: "seg-2",
    targetIds: ["seg-2"],
    speaker: "speaker_quota",
    token: 1,
    updatedAt: now + 10,
  });

  // Advance past cooldown, but fail the backfill transaction with QuotaExceededError
  now += 1_000;
  const quotaErr = new Error("Storage quota exceeded");
  quotaErr.name = "QuotaExceededError";
  fakeIdb.failNext("pending", "put", quotaErr);

  // Read paths must NOT silently drop dirty seg-2, and isDurable() must stay false
  const pendingAfterQuota = await journal.listPendingForClassroom("cls-quota");
  assert.deepEqual(
    pendingAfterQuota.map((r) => r.segment.id),
    ["seg-1", "seg-2"],
  );
  const allPendingAfterQuota = await journal.listAllPending();
  assert.deepEqual(
    allPendingAfterQuota.map((r) => r.segment.id),
    ["seg-1", "seg-2"],
  );
  const speakersAfterQuota = await journal.listPendingSpeakersForClassroom("cls-quota");
  assert.deepEqual(
    speakersAfterQuota.map((r) => [r.anchorId, r.speaker]),
    [["seg-2", "speaker_quota"]],
  );
  assert.equal(await journal.isDurable(), false);

  // Once cooldown elapses and quota is available, backfill succeeds and persists to IDB
  now += 1_000;
  assert.equal(await journal.isDurable(), true);
  journal.close();

  const reloaded = createSegmentJournal(fakeIdb);
  assert.deepEqual(
    (await reloaded.listPendingForClassroom("cls-quota")).map((r) => r.segment.id),
    ["seg-1", "seg-2"],
  );
  assert.deepEqual(
    (await reloaded.listPendingSpeakersForClassroom("cls-quota")).map((r) => [
      r.anchorId,
      r.speaker,
    ]),
    [["seg-2", "speaker_quota"]],
  );
  reloaded.close();
});

test("quarantinePendingForClassroom atomically cleans PENDING_SPEAKER_STORE and memoryPendingSpeaker across IDB, rollback, reload, and fallback modes", async () => {
  const fakeIdb = createClosableFakeIndexedDB();
  const journal = createSegmentJournal(fakeIdb);

  await journal.putPending({
    key: journalKey("cls-trash", "seg-1"),
    classroomId: "cls-trash",
    segment: { id: "seg-1", offset_ms: 1000, english: "Trash seg", chinese: "删除段" },
    version: 1,
    seq: 1,
    updatedAt: 100,
  });
  await journal.putPendingSpeaker({
    key: journalKey("cls-trash", "seg-1"),
    classroomId: "cls-trash",
    anchorId: "seg-1",
    targetIds: ["seg-1"],
    speaker: "speaker_2",
    token: 1,
    updatedAt: 110,
  });
  await journal.putPendingSpeaker({
    key: journalKey("cls-keep", "seg-k1"),
    classroomId: "cls-keep",
    anchorId: "seg-k1",
    targetIds: ["seg-k1"],
    speaker: "speaker_3",
    token: 1,
    updatedAt: 120,
  });

  // Verify atomic rollback: if quarantine put fails, speaker edits for cls-trash are NOT deleted
  fakeIdb.failNext("quarantine", "put", new Error("QuotaExceededError"));
  await assert.rejects(
    () => journal.quarantinePendingForClassroom("cls-trash", 404, "课堂已移入回收站。"),
    /QuotaExceededError/,
  );
  assert.equal((await journal.listPendingSpeakersForClassroom("cls-trash")).length, 1);

  // Healthy execution quarantines pending segments AND deletes matching pending speakers atomically
  const moved = await journal.quarantinePendingForClassroom(
    "cls-trash",
    404,
    "课堂已移入回收站。",
  );
  assert.equal(moved.length, 1);
  assert.deepEqual(await journal.listPendingForClassroom("cls-trash"), []);
  assert.deepEqual(await journal.listPendingSpeakersForClassroom("cls-trash"), []);
  assert.equal((await journal.listPendingSpeakersForClassroom("cls-keep")).length, 1);
  journal.close();

  // Reload confirms zero orphaned speaker edits for cls-trash while cls-keep survives
  const reloaded = createSegmentJournal(fakeIdb);
  assert.deepEqual(await reloaded.listPendingSpeakersForClassroom("cls-trash"), []);
  assert.deepEqual(
    (await reloaded.listPendingSpeakersForClassroom("cls-keep")).map((s) => s.anchorId),
    ["seg-k1"],
  );
  reloaded.close();

  // Memory-only fallback mode also clears memoryPendingSpeaker for the trashed classroom only
  const memJournal = createSegmentJournal(null);
  await memJournal.putPending({
    key: journalKey("cls-mem-trash", "m1"),
    classroomId: "cls-mem-trash",
    segment: { id: "m1", offset_ms: 500, english: "Mem trash", chinese: "" },
    version: 1,
    seq: 1,
    updatedAt: 10,
  });
  await memJournal.putPendingSpeaker({
    key: journalKey("cls-mem-trash", "m1"),
    classroomId: "cls-mem-trash",
    anchorId: "m1",
    targetIds: ["m1"],
    speaker: "speaker_1",
    token: 1,
    updatedAt: 20,
  });
  await memJournal.putPendingSpeaker({
    key: journalKey("cls-mem-keep", "k1"),
    classroomId: "cls-mem-keep",
    anchorId: "k1",
    targetIds: ["k1"],
    speaker: "speaker_2",
    token: 1,
    updatedAt: 30,
  });

  await memJournal.quarantinePendingForClassroom("cls-mem-trash", 404, "课堂已移入回收站。");
  assert.deepEqual(await memJournal.listPendingForClassroom("cls-mem-trash"), []);
  assert.deepEqual(await memJournal.listPendingSpeakersForClassroom("cls-mem-trash"), []);
  assert.deepEqual(
    (await memJournal.listPendingSpeakersForClassroom("cls-mem-keep")).map((s) => s.anchorId),
    ["k1"],
  );
  memJournal.close();
});

test("SegmentJournal tracks dirty pending_bookmark puts/acks/clears during degraded cooldown, backfills to IDB after recovery, and clears dirty state on disablePermanently", async () => {
  const fakeIdb = createClosableFakeIndexedDB();
  let now = 20_000;
  const journal = createSegmentJournal(fakeIdb, {
    now: () => now,
    initialCooldownMs: 1_000,
    maxCooldownMs: 10_000,
  });

  // Pre-fault durable bookmarks
  await journal.putPendingBookmark({
    key: journalKey("cls-bm-bf", "seg-pre"),
    classroomId: "cls-bm-bf",
    anchorId: "seg-pre",
    targetIds: ["seg-pre"],
    bookmarked: true,
    token: 1,
    updatedAt: now,
  });
  await journal.putPendingBookmark({
    key: journalKey("cls-bm-clr", "seg-clr"),
    classroomId: "cls-bm-clr",
    anchorId: "seg-clr",
    targetIds: ["seg-clr"],
    bookmarked: true,
    token: 1,
    updatedAt: now,
  });
  assert.equal(await journal.isDurable(), true);

  // Trigger transient AbortError on read to enter degraded cooldown
  fakeIdb.failNext(
    "pending_bookmark",
    "getAll",
    Object.assign(new Error("transient read abort"), { name: "AbortError" }),
  );
  await journal.listAllPendingBookmarks();

  // During degraded cooldown: put, ack, and classroom clear must update memory and mark dirty
  now += 200;
  await journal.putPendingBookmark({
    key: journalKey("cls-bm-bf", "seg-dirty"),
    classroomId: "cls-bm-bf",
    anchorId: "seg-dirty",
    targetIds: ["seg-dirty", "seg-dirty-2"],
    bookmarked: true,
    token: 2,
    updatedAt: now,
  });
  await journal.ackPendingBookmark("cls-bm-bf", "seg-pre", 1);
  await journal.clearPendingBookmarksForClassroom("cls-bm-clr");

  // While still in cooldown, isDurable() must report false and reads serve memory
  assert.equal(await journal.isDurable(), false);
  assert.deepEqual(
    (await journal.listPendingBookmarksForClassroom("cls-bm-bf")).map(
      (b) => b.anchorId,
    ),
    ["seg-dirty"],
  );
  assert.deepEqual(
    await journal.listPendingBookmarksForClassroom("cls-bm-clr"),
    [],
  );

  // Advance past cooldown -> backfillClassroom flushes dirty pending_bookmark ops to IDB
  now += 1_500;
  assert.equal(await journal.isDurable(), true);
  journal.close();

  // Reload from IDB confirms put, ack, and classroom clear all persisted durably
  const reloaded = createSegmentJournal(fakeIdb);
  assert.deepEqual(
    (await reloaded.listPendingBookmarksForClassroom("cls-bm-bf")).map(
      (b) => b.anchorId,
    ),
    ["seg-dirty"],
  );
  assert.deepEqual(
    await reloaded.listPendingBookmarksForClassroom("cls-bm-clr"),
    [],
  );
  reloaded.close();

  // Permanent storage error (SecurityError) disables IDB permanently and clears dirty bookmark tracking
  const permIdb = createClosableFakeIndexedDB();
  let permNow = 30_000;
  const permJournal = createSegmentJournal(permIdb, {
    now: () => permNow,
    initialCooldownMs: 1_000,
    maxCooldownMs: 10_000,
  });
  await permJournal.putPendingBookmark({
    key: journalKey("cls-perm", "seg-1"),
    classroomId: "cls-perm",
    anchorId: "seg-1",
    targetIds: ["seg-1"],
    bookmarked: true,
    token: 1,
    updatedAt: permNow,
  });
  permIdb.failNext(
    "pending_bookmark",
    "getAll",
    Object.assign(new Error("transient read abort"), { name: "AbortError" }),
  );
  await permJournal.listAllPendingBookmarks();
  permNow += 200;
  await permJournal.putPendingBookmark({
    key: journalKey("cls-perm", "seg-2"),
    classroomId: "cls-perm",
    anchorId: "seg-2",
    targetIds: ["seg-2"],
    bookmarked: true,
    token: 2,
    updatedAt: permNow,
  });
  permNow += 1_500;
  permIdb.queueOpenBehavior({
    type: "error",
    error: Object.assign(new Error("storage denied"), {
      name: "SecurityError",
    }),
  });
  assert.equal(await permJournal.isDurable(), false);
  const opensAfterPermanent = permIdb.openCount;
  permNow += 20_000;
  assert.equal(await permJournal.isDurable(), false);
  assert.equal(permIdb.openCount, opensAfterPermanent);
  permJournal.close();
});

test("SegmentJournal quarantinePendingForClassroom atomically cleans up pending_bookmark entries in IDB, memory fallback, and backfill", async () => {
  const fakeIdb = createClosableFakeIndexedDB();
  let now = 40_000;
  const journal = createSegmentJournal(fakeIdb, {
    now: () => now,
    initialCooldownMs: 1_000,
    maxCooldownMs: 10_000,
  });

  await journal.putPending({
    key: journalKey("cls-trash-bm", "seg-1"),
    classroomId: "cls-trash-bm",
    segment: { id: "seg-1", offset_ms: 1000, english: "Trash me", chinese: "" },
    version: 1,
    seq: 1,
    updatedAt: now,
  });
  await journal.putPendingBookmark({
    key: journalKey("cls-trash-bm", "seg-1"),
    classroomId: "cls-trash-bm",
    anchorId: "seg-1",
    targetIds: ["seg-1"],
    bookmarked: true,
    token: 1,
    updatedAt: now,
  });
  await journal.putPendingBookmark({
    key: journalKey("cls-keep-bm", "seg-k1"),
    classroomId: "cls-keep-bm",
    anchorId: "seg-k1",
    targetIds: ["seg-k1"],
    bookmarked: true,
    token: 1,
    updatedAt: now,
  });

  await journal.quarantinePendingForClassroom(
    "cls-trash-bm",
    404,
    "课堂已移入回收站。",
  );
  assert.deepEqual(
    await journal.listPendingBookmarksForClassroom("cls-trash-bm"),
    [],
  );
  assert.deepEqual(
    (await journal.listPendingBookmarksForClassroom("cls-keep-bm")).map(
      (b) => b.anchorId,
    ),
    ["seg-k1"],
  );
  journal.close();

  // Verify reload has zero orphaned bookmarks for cls-trash-bm while cls-keep-bm survives
  const reloaded = createSegmentJournal(fakeIdb, {
    now: () => now,
    initialCooldownMs: 1_000,
    maxCooldownMs: 10_000,
  });
  assert.deepEqual(
    await reloaded.listPendingBookmarksForClassroom("cls-trash-bm"),
    [],
  );
  assert.deepEqual(
    (await reloaded.listPendingBookmarksForClassroom("cls-keep-bm")).map(
      (b) => b.anchorId,
    ),
    ["seg-k1"],
  );

  // Degraded cooldown quarantine also backfills pending_bookmark deletion on recovery
  fakeIdb.failNext(
    "pending_bookmark",
    "getAll",
    Object.assign(new Error("transient read abort"), { name: "AbortError" }),
  );
  await reloaded.listAllPendingBookmarks();
  now += 200;
  await reloaded.quarantinePendingForClassroom(
    "cls-keep-bm",
    404,
    "课堂已移入回收站。",
  );
  assert.deepEqual(
    await reloaded.listPendingBookmarksForClassroom("cls-keep-bm"),
    [],
  );
  now += 1_500;
  assert.equal(await reloaded.isDurable(), true);
  reloaded.close();

  const reloaded2 = createSegmentJournal(fakeIdb);
  assert.deepEqual(
    await reloaded2.listPendingBookmarksForClassroom("cls-keep-bm"),
    [],
  );
  reloaded2.close();
});

test("deleteQuarantined preserves expectedSourceVersion guard across degraded-mode dirty backfill", async () => {
  const fakeIdb = createClosableFakeIndexedDB();
  let now = 20_000;
  const journal = createSegmentJournal(fakeIdb, {
    now: () => now,
    initialCooldownMs: 1_000,
    maxCooldownMs: 10_000,
  });

  const classroomId = "cls-quarantine-backfill";
  const keyMatch = journalKey(classroomId, "seg-match");
  const keyMismatch = journalKey(classroomId, "seg-mismatch");

  // Pre-fault: quarantine seg-match (v1) and seg-mismatch (v2) durably in IDB
  await journal.putQuarantined({
    key: keyMatch,
    classroomId,
    segment: { id: "seg-match", offset_ms: 1000, english: "Match v1", chinese: "" },
    status: 422,
    reason: "v1 invalid",
    quarantinedAt: now,
    sourceVersion: 1,
  });
  await journal.putQuarantined({
    key: keyMismatch,
    classroomId,
    segment: { id: "seg-mismatch", offset_ms: 2000, english: "Mismatch v2", chinese: "" },
    status: 422,
    reason: "v2 invalid",
    quarantinedAt: now + 1,
    sourceVersion: 2,
  });

  // Trigger degraded mode via transient AbortError
  const abortErr = new Error("Transient IDB abort");
  abortErr.name = "AbortError";
  fakeIdb.failNext("quarantine", "getAll", abortErr);
  await journal.listAllQuarantined();
  assert.equal(await journal.isDurable(), false);

  // While degraded: delete seg-match with matching expectedSourceVersion=1,
  // and attempt to delete seg-mismatch with stale expectedSourceVersion=1.
  await journal.deleteQuarantined(classroomId, "seg-match", 1);
  await journal.deleteQuarantined(classroomId, "seg-mismatch", 1);

  const degradedRows = await journal.listAllQuarantined();
  assert.deepEqual(
    degradedRows.map((row) => row.segment.id),
    ["seg-mismatch"],
  );

  // Advance past cooldown and verify backfill applies only the matching delete to IDB
  now += 2_000;
  assert.equal(await journal.isDurable(), true);
  const recoveredRows = await journal.listAllQuarantined();
  assert.deepEqual(
    recoveredRows.map((row) => row.segment.id),
    ["seg-mismatch"],
  );
  assert.equal(recoveredRows[0].sourceVersion, 2);

  // Reopen a fresh journal against the same IDB to prove durable state persisted
  journal.close();
  const reloaded = createSegmentJournal(fakeIdb);
  const reloadedRows = await reloaded.listAllQuarantined();
  assert.deepEqual(
    reloadedRows.map((row) => row.segment.id),
    ["seg-mismatch"],
  );
  assert.equal(reloadedRows[0].sourceVersion, 2);
  reloaded.close();
});


