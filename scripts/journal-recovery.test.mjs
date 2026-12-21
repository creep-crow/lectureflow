import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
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

const journalUrl = asModule(await compileTs("../lib/segment-journal.ts"));
const { createSegmentJournal, journalKey, mergePendingSegments } =
  await import(journalUrl);

const saveQueueUrl = asModule(await compileTs("../lib/save-queue.ts"));
const {
  MAX_SEGMENT_OFFSET_MS,
  clampSegmentOffset,
  drainSaves,
  flushSegmentBatch,
} = await import(saveQueueUrl);

const navGuardUrl = asModule(await compileTs("../lib/navigation-guard.ts"));
const { guardClassroomLeave } = await import(navGuardUrl);

const typesUrl = asModule(await compileTs("../lib/classroom-types.ts"));
const semanticUrl = asModule(
  await compileTs("../lib/semantic-translation.ts", [
    [/from\s+"\.\/classroom-types"/g, `from ${JSON.stringify(typesUrl)}`],
  ]),
);
const clientUrl = asModule(
  await compileTs("../lib/classroom-client.ts", [
    [/from\s+"\.\/classroom-types"/g, `from ${JSON.stringify(typesUrl)}`],
    [
      /from\s+"\.\/semantic-translation"/g,
      `from ${JSON.stringify(semanticUrl)}`,
    ],
  ]),
);
const { api, ApiError, isLocalOrigin } = await import(clientUrl);

const fastTranslationUrl = asModule(
  await compileTs("../lib/fast-translation.ts", [
    [/from\s+"\.\/classroom-types"/g, `from ${JSON.stringify(typesUrl)}`],
    [
      /from\s+"\.\/semantic-translation"/g,
      `from ${JSON.stringify(semanticUrl)}`,
    ],
  ]),
);
const { FastTranslator } = await import(fastTranslationUrl);

/** Minimal spec-compatible in-memory IDBFactory persisted across simulated page reloads. */
function createFakeIndexedDB() {
  const databases = new Map();
  const clone = (val) => structuredClone(val);

  function makeRequest(run) {
    const req = {
      result: undefined,
      error: null,
      onsuccess: null,
      onerror: null,
    };
    queueMicrotask(() => {
      try {
        req.result = run();
        req.onsuccess?.({ target: req });
      } catch (err) {
        req.error = err;
        req.onerror?.({ target: req });
      }
    });
    return req;
  }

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
          transaction() {
            const tx = {
              oncomplete: null,
              onerror: null,
              onabort: null,
              error: null,
              objectStore(targetName) {
                const s = state.stores.get(targetName);
                if (!s) throw new Error(`Missing store ${targetName}`);
                return {
                  put(value) {
                    const copy = clone(value);
                    s.rows.set(copy[s.keyPath], copy);
                    return makeRequest(() => copy[s.keyPath]);
                  },
                  get(key) {
                    return makeRequest(() => {
                      const found = s.rows.get(key);
                      return found ? clone(found) : undefined;
                    });
                  },
                  delete(key) {
                    return makeRequest(() => {
                      s.rows.delete(key);
                      return undefined;
                    });
                  },
                  getAll() {
                    return makeRequest(() =>
                      [...s.rows.values()].map((r) => clone(r)),
                    );
                  },
                  index(indexName) {
                    const keyPath = s.indexes.get(indexName);
                    return {
                      getAll(query) {
                        return makeRequest(() =>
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
            // Resolve tx.oncomplete after microtasks queued by requests finish
            setTimeout(() => tx.oncomplete?.({ target: tx }), 0);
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
    replayed.map((r) => [r.segment.id, r.segment.chinese, r.version]),
    [
      ["seg-2", "世界", 2],
      ["seg-1", "你好", 3],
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
  assert.match(hookSource, /await drainAllSaves\(\);/);
  assert.match(
    hookSource,
    /semantic\.current\?\.finish\(\)\.finally\(\(\) => void drainAllSaves\(\)\)/,
  );
  assert.match(hookSource, /!s\.chinese && s\.translationError/);
  assert.match(hookSource, /requeueQuarantined/);
  assert.match(pageSource, /guardClassroomLeave\(/);
  assert.match(
    pageSource,
    /async function openRecords\(\)[\s\S]*?guardClassroomLeave\(/,
  );
});
