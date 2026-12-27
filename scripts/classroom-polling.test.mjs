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
  nextLocalSegmentsRevision,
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
  assert.equal(
    buildClassroomPollPath("room-1", {
      revision: 7,
      segmentsRevision: 4,
      analysisCount: 2,
      latestAnalysisId: "req-2",
    }),
    "/api/classrooms/room-1?segments=0&knownRevision=7&knownSegmentsRevision=4&knownAnalysisCount=2&knownLatestAnalysisId=req-2",
  );
  assert.equal(
    buildClassroomPollPath("room-1", {
      revision: 7,
      segmentsRevision: 4,
      speakerLabelsRevision: 3,
      analysisCount: 2,
      latestAnalysisId: "req-2",
    }),
    "/api/classrooms/room-1?segments=0&knownRevision=7&knownSegmentsRevision=4&knownSpeakerLabelsRevision=3&knownAnalysisCount=2&knownLatestAnalysisId=req-2",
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

const serverShimUrl =
  "data:text/javascript;base64," +
  Buffer.from(
    `let activeDb = null;
export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
export function setTestDb(next) {
  activeDb = next;
}
export function db() {
  if (!activeDb) throw new Error("Test DB not initialized");
  return activeDb;
}
`,
  ).toString("base64");

const semanticStubUrl =
  "data:text/javascript;base64," +
  Buffer.from(
    "export function validateGroups() {}\nexport function joinEnglishFragments(parts) { return parts.filter(Boolean).join(' '); }\n",
  ).toString("base64");

const { setTestDb } = await import(serverShimUrl);

const storeClassroomTypesUrl =
  "data:text/javascript;base64," +
  Buffer.from(
    ts.transpileModule(
      await readFile(
        new URL("../lib/classroom-types.ts", import.meta.url),
        "utf8",
      ),
      {
        compilerOptions: {
          target: ts.ScriptTarget.ES2022,
          module: ts.ModuleKind.ES2022,
        },
      },
    ).outputText,
  ).toString("base64");

const storeCompiled = ts
  .transpileModule(
    await readFile(new URL("../lib/classroom-store.ts", import.meta.url), "utf8"),
    {
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.ES2022,
      },
    },
  )
  .outputText.replace(
    /from\s+["']\.\/server["']/g,
    `from ${JSON.stringify(serverShimUrl)}`,
  )
  .replace(
    /from\s+["']\.\/classroom-types["']/g,
    `from ${JSON.stringify(storeClassroomTypesUrl)}`,
  )
  .replace(
    /from\s+["']\.\/semantic-translation["']/g,
    `from ${JSON.stringify(semanticStubUrl)}`,
  );

const {
  createClassroom,
  readClassroom,
  readClassroomPoll,
  saveAnalysis,
  saveSegments,
} = await import(
  "data:text/javascript;base64," +
    Buffer.from(storeCompiled).toString("base64"),
);

const migrationSql = await Promise.all(
  [
    "../drizzle/0000_rapid_vulture.sql",
    "../drizzle/0001_colorful_changeling.sql",
    "../drizzle/0002_confused_shadowcat.sql",
    "../drizzle/0003_warm_toad.sql",
    "../drizzle/0004_perfect_obadiah_stane.sql",
    "../drizzle/0005_easy_cobalt_man.sql",
  ].map((file) => readFile(new URL(file, import.meta.url), "utf8")),
);

async function createInMemoryD1() {
  const { DatabaseSync } = await import("node:sqlite");
  const sqlite = new DatabaseSync(":memory:");
  for (const sql of migrationSql) {
    for (const statement of sql.split("--> statement-breakpoint")) {
      const trimmed = statement.trim();
      if (trimmed) sqlite.exec(trimmed);
    }
  }
  let queryCount = 0;
  const d1 = {
    prepare(sql) {
      let params = [];
      const stmt = {
        _sql: sql,
        bind(...args) {
          params = args;
          return stmt;
        },
        async first() {
          queryCount++;
          return sqlite.prepare(sql).get(...params) ?? null;
        },
        async all() {
          queryCount++;
          return { results: sqlite.prepare(sql).all(...params) };
        },
        async run() {
          queryCount++;
          const info = sqlite.prepare(sql).run(...params);
          return { meta: { changes: Number(info.changes) } };
        },
      };
      return stmt;
    },
    async batch(statements) {
      const results = [];
      sqlite.exec("BEGIN");
      try {
        for (const s of statements) {
          results.push(
            /^\s*SELECT\b/i.test(s._sql) ? await s.all() : await s.run(),
          );
        }
        sqlite.exec("COMMIT");
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
      return results;
    },
  };
  return {
    sqlite,
    d1,
    getQueryCount: () => queryCount,
    resetQueryCount: () => {
      queryCount = 0;
    },
  };
}

test("readClassroomPoll returns unchanged consecutively when analyses exceed 100 and refreshes when a new analysis is added", async () => {
  const { sqlite, d1, getQueryCount, resetQueryCount } =
    await createInMemoryD1();
  setTestDb(d1);
  try {
    const owner = "test-owner";
    const room = await createClassroom(owner, "101+ analyses classroom");

    // Seed 101 analyses (more than the 100-row analysesFor cap).
    const baseMs = Date.parse("2026-01-01T00:00:00.000Z");
    const insert = sqlite.prepare(
      "INSERT INTO analyses(id,classroom_id,owner,title,content,created_at) VALUES (?,?,?,?,?,?)",
    );
    for (let i = 1; i <= 101; i++) {
      insert.run(
        `analysis-${String(i).padStart(3, "0")}`,
        room.id,
        owner,
        `Summary ${i}`,
        `Body ${i}`,
        new Date(baseMs + i * 1000).toISOString(),
      );
    }

    const initial = await readClassroom(owner, room.id, 0, 0);
    assert.equal(initial.analyses.length, 100);
    assert.equal(initial.analyses[0].id, "analysis-101");

    const known = {
      revision: initial.classroom.revision,
      analysisCount: initial.analyses.length,
      latestAnalysisId: initial.analyses[0].id,
    };

    // Consecutive polls with 101 analyses in DB must return { unchanged: true } in 1 query each.
    resetQueryCount();
    const firstPoll = await readClassroomPoll(owner, room.id, known);
    assert.deepEqual(firstPoll, { unchanged: true });
    assert.equal(getQueryCount(), 1);

    resetQueryCount();
    const secondPoll = await readClassroomPoll(owner, room.id, known);
    assert.deepEqual(secondPoll, { unchanged: true });
    assert.equal(getQueryCount(), 1);

    // Adding a 102nd analysis must refresh the 100-item list on the next poll.
    const added = await saveAnalysis(
      owner,
      room.id,
      "analysis-102",
      "Summary 102",
      "Body 102",
    );
    assert.equal(added.id, "analysis-102");

    const refreshed = await readClassroomPoll(owner, room.id, known);
    assert.equal(isClassroomPollUnchanged(refreshed), false);
    assert.equal(refreshed.analyses.length, 100);
    assert.equal(refreshed.analyses[0].id, "analysis-102");
    assert.equal(refreshed.analyses[1].id, "analysis-101");
    assert.equal(analysesChanged(initial.analyses, refreshed.analyses), true);

    // Subsequent poll with the refreshed client state returns { unchanged: true } again.
    resetQueryCount();
    const settledPoll = await readClassroomPoll(owner, room.id, {
      revision: refreshed.classroom.revision,
      analysisCount: refreshed.analyses.length,
      latestAnalysisId: refreshed.analyses[0].id,
    });
    assert.deepEqual(settledPoll, { unchanged: true });
    assert.equal(getQueryCount(), 1);
  } finally {
    setTestDb(null);
    sqlite.close();
  }
});

test("readClassroomPoll and analysesFor keep stable ordering for same-millisecond analyses beyond 100", async () => {
  const { sqlite, d1 } = await createInMemoryD1();
  setTestDb(d1);
  try {
    const owner = "test-owner";
    const room = await createClassroom(owner, "Same-timestamp analyses");
    const sameTs = "2026-06-01T12:00:00.000Z";
    const insert = sqlite.prepare(
      "INSERT INTO analyses(id,classroom_id,owner,title,content,created_at) VALUES (?,?,?,?,?,?)",
    );
    for (let i = 1; i <= 100; i++) {
      insert.run(
        `m-analysis-${String(i).padStart(3, "0")}`,
        room.id,
        owner,
        `Summary ${i}`,
        `Body ${i}`,
        sameTs,
      );
    }
    // 101st analysis has a lexicographically large id at the exact same timestamp.
    insert.run("z-analysis-101", room.id, owner, "Summary 101", "Body 101", sameTs);

    const initial = await readClassroom(owner, room.id, 0, 0);
    assert.equal(initial.analyses.length, 100);
    assert.equal(initial.analyses[0].id, "z-analysis-101");

    const known = {
      revision: initial.classroom.revision,
      analysisCount: initial.analyses.length,
      latestAnalysisId: initial.analyses[0].id,
    };
    assert.deepEqual(await readClassroomPoll(owner, room.id, known), {
      unchanged: true,
    });
    assert.deepEqual(await readClassroomPoll(owner, room.id, known), {
      unchanged: true,
    });

    // 102nd analysis inserted in the exact same millisecond with a lexicographically smaller id.
    insert.run("a-analysis-102", room.id, owner, "Summary 102", "Body 102", sameTs);

    const refreshed = await readClassroomPoll(owner, room.id, known);
    assert.equal(isClassroomPollUnchanged(refreshed), false);
    assert.equal(refreshed.analyses.length, 100);
    assert.equal(refreshed.analyses[0].id, "a-analysis-102");
    assert.equal(refreshed.analyses[1].id, "z-analysis-101");

    assert.deepEqual(
      await readClassroomPoll(owner, room.id, {
        revision: refreshed.classroom.revision,
        analysisCount: refreshed.analyses.length,
        latestAnalysisId: refreshed.analyses[0].id,
      }),
      { unchanged: true },
    );
  } finally {
    setTestDb(null);
    sqlite.close();
  }
});

test("Export freshness and resume test: Tab B refreshes Tab A's new segment, computes resumeBase >= 121000, and preserves unsaved note draft in Markdown", async () => {
  const typesUrl =
    "data:text/javascript;base64," +
    Buffer.from(
      ts.transpileModule(
        await readFile(
          new URL("../lib/classroom-types.ts", import.meta.url),
          "utf8",
        ),
        {
          compilerOptions: {
            target: ts.ScriptTarget.ES2022,
            module: ts.ModuleKind.ES2022,
          },
        },
      ).outputText,
    ).toString("base64");
  const pollingUrl =
    "data:text/javascript;base64," +
    Buffer.from(compiled).toString("base64");
  const realSemanticUrl =
    "data:text/javascript;base64," +
    Buffer.from(
      ts.transpileModule(
        await readFile(
          new URL("../lib/semantic-translation.ts", import.meta.url),
          "utf8",
        ),
        {
          compilerOptions: {
            target: ts.ScriptTarget.ES2022,
            module: ts.ModuleKind.ES2022,
          },
        },
      ).outputText,
    ).toString("base64");
  const abortableSleepUrl =
    "data:text/javascript;base64," +
    Buffer.from(
      ts.transpileModule(
        await readFile(
          new URL("../lib/abortable-sleep.ts", import.meta.url),
          "utf8",
        ),
        {
          compilerOptions: {
            target: ts.ScriptTarget.ES2022,
            module: ts.ModuleKind.ES2022,
          },
        },
      ).outputText,
    ).toString("base64");
  const clientCompiled = ts
    .transpileModule(
      await readFile(
        new URL("../lib/classroom-client.ts", import.meta.url),
        "utf8",
      ),
      {
        compilerOptions: {
          target: ts.ScriptTarget.ES2022,
          module: ts.ModuleKind.ES2022,
        },
      },
    )
    .outputText.replace(
      /from\s+["']\.\/abortable-sleep["']/g,
      `from ${JSON.stringify(abortableSleepUrl)}`,
    )
    .replace(
      /from\s+["']\.\/classroom-types["']/g,
      `from ${JSON.stringify(typesUrl)}`,
    )
    .replace(
      /from\s+["']\.\/classroom-polling["']/g,
      `from ${JSON.stringify(pollingUrl)}`,
    )
    .replace(
      /from\s+["']\.\/semantic-translation["']/g,
      `from ${JSON.stringify(realSemanticUrl)}`,
    );
  const { buildClassroomExport, computeResumeBase, refreshClassroomIfStale } =
    await import(
      "data:text/javascript;base64," +
        Buffer.from(clientCompiled).toString("base64"),
    );

  const { sqlite, d1 } = await createInMemoryD1();
  setTestDb(d1);
  try {
    const owner = "owner-export";
    const room = await createClassroom(owner, "Two-Tab Lecture");

    // Both Tab A and Tab B open the classroom initially
    const tabBInitial = await readClassroom(owner, room.id, 0, 100);
    assert.equal(tabBInitial.classroom.segments_revision, 0);
    assert.equal(tabBInitial.segments.length, 0);

    // Tab A saves a new segment at offset_ms = 120000
    await saveSegments(owner, room.id, [
      {
        id: crypto.randomUUID(),
        offset_ms: 120000,
        english: "New segment from Tab A.",
        chinese: "来自标签页 A 的新片段。",
        translation_group: [],
      },
    ]);

    // Tab B has an unsaved local note draft and triggers export without manual page reload
    const tabBUnsavedDraft = "Tab B unsaved local note draft";
    const refreshed = await refreshClassroomIfStale({
      classroom: tabBInitial.classroom,
      segments: tabBInitial.segments,
      analyses: tabBInitial.analyses,
      pollFn: async (path) => {
        const parsed = new URL(path, "http://localhost");
        return readClassroomPoll(owner, room.id, {
          revision: Number(parsed.searchParams.get("knownRevision")),
          segmentsRevision: Number(
            parsed.searchParams.get("knownSegmentsRevision"),
          ),
          analysisCount: Number(parsed.searchParams.get("knownAnalysisCount")),
          latestAnalysisId:
            parsed.searchParams.get("knownLatestAnalysisId") ?? "",
        });
      },
      readFullFn: (id) => readClassroom(owner, id, 0, 100),
    });

    assert.equal(refreshed.changed, true);
    assert.equal(refreshed.segmentsReloaded, true);
    assert.equal(refreshed.classroom.segments_revision, 1);
    assert.equal(refreshed.segments.length, 1);
    assert.ok(computeResumeBase(refreshed.segments, 0, false) >= 121000);

    const markdown = buildClassroomExport(
      {
        classroom: {
          title: refreshed.classroom.title,
          notes: tabBUnsavedDraft,
        },
        segments: refreshed.segments,
        analyses: refreshed.analyses,
      },
      { format: "md" },
    ).content;
    assert.match(markdown, /New segment from Tab A\./);
    assert.match(markdown, /来自标签页 A 的新片段。/);
    assert.match(markdown, /Tab B unsaved local note draft/);
  } finally {
    setTestDb(null);
    sqlite.close();
  }
});

test("Export/reload merge preserves unacknowledged local segment versions over server snapshot and computes applyReloadTranslationErrors after merging", async () => {
  const realSemanticUrl =
    "data:text/javascript;base64," +
    Buffer.from(
      ts.transpileModule(
        await readFile(
          new URL("../lib/semantic-translation.ts", import.meta.url),
          "utf8",
        ),
        {
          compilerOptions: {
            target: ts.ScriptTarget.ES2022,
            module: ts.ModuleKind.ES2022,
          },
        },
      ).outputText,
    ).toString("base64");
  const idbHelpersUrl =
    "data:text/javascript;base64," +
    Buffer.from(
      ts.transpileModule(
        await readFile(
          new URL("../lib/idb-helpers.ts", import.meta.url),
          "utf8",
        ),
        {
          compilerOptions: {
            target: ts.ScriptTarget.ES2022,
            module: ts.ModuleKind.ES2022,
          },
        },
      ).outputText,
    ).toString("base64");
  const journalCompiled = ts
    .transpileModule(
      await readFile(
        new URL("../lib/segment-journal.ts", import.meta.url),
        "utf8",
      ),
      {
        compilerOptions: {
          target: ts.ScriptTarget.ES2022,
          module: ts.ModuleKind.ES2022,
        },
      },
    )
    .outputText.replace(
      /from\s+["']\.\/idb-helpers["']/g,
      `from ${JSON.stringify(idbHelpersUrl)}`,
    )
    .replace(
      /from\s+["']\.\/semantic-translation["']/g,
      `from ${JSON.stringify(realSemanticUrl)}`,
    );
  const { journalKey, mergePendingSegments } = await import(
    "data:text/javascript;base64," +
      Buffer.from(journalCompiled).toString("base64"),
  );

  // Server snapshot has s1 and s2 persisted without translations yet, plus s3 from another tab.
  const serverSegments = [
    {
      id: "s1",
      offset_ms: 1000,
      english: "First part",
      chinese: "",
      translation_group: [],
    },
    {
      id: "s2",
      offset_ms: 2000,
      english: "Second part",
      chinese: "",
      translation_group: [],
    },
    {
      id: "s3",
      offset_ms: 3000,
      english: "From another tab",
      chinese: "来自另一标签页",
      translation_group: [],
    },
  ];

  // Local unacknowledged pending queue has updated s1 with a grouped translation covering [s1, s2],
  // plus a new local-only untranslated segment s4.
  const pending = [
    {
      key: journalKey("room-1", "s1"),
      classroomId: "room-1",
      segment: {
        id: "s1",
        offset_ms: 1000,
        english: "First part",
        chinese: "本地未确认合并译文",
        translation_group: ["s1", "s2"],
      },
      version: 2,
      seq: 1,
      updatedAt: 100,
    },
    {
      key: journalKey("room-1", "s4"),
      classroomId: "room-1",
      segment: {
        id: "s4",
        offset_ms: 4000,
        english: "Local unsaved only",
        chinese: "",
        translation_group: [],
      },
      version: 3,
      seq: 2,
      updatedAt: 200,
    },
  ];

  const merged = mergePendingSegments(serverSegments, pending);
  assert.equal(merged.length, 4);
  // Server snapshot must NOT overwrite unacknowledged local translation on s1.
  assert.equal(merged[0].chinese, "本地未确认合并译文");
  assert.deepEqual(merged[0].translation_group, ["s1", "s2"]);
  // Server-only s3 from another tab is preserved.
  assert.equal(merged[2].id, "s3");
  assert.equal(merged[2].chinese, "来自另一标签页");
  // applyReloadTranslationErrors computed AFTER merge: s1 and covered follower s2 have translationError=false,
  // while uncovered untranslated s4 has translationError=true.
  assert.deepEqual(
    merged.map((s) => [s.id, s.translationError]),
    [
      ["s1", false],
      ["s2", false],
      ["s3", false],
      ["s4", true],
    ],
  );
});

test("nextLocalSegmentsRevision advances only on contiguous writes (local or local + 1) and preserves stale revision on gaps", () => {
  // Contiguous single-tab write (+1) advances local revision
  assert.equal(nextLocalSegmentsRevision(0, 1), 1);
  assert.equal(nextLocalSegmentsRevision(undefined, 1), 1);
  assert.equal(nextLocalSegmentsRevision(80, 81), 81);

  // Idempotent retry (+0) preserves local revision without error
  assert.equal(nextLocalSegmentsRevision(0, 0), 0);
  assert.equal(nextLocalSegmentsRevision(42, 42), 42);

  // Revision gap (> local + 1) from another tab does NOT advance local revision
  assert.equal(nextLocalSegmentsRevision(0, 2), 0);
  assert.equal(nextLocalSegmentsRevision(10, 12), 10);
  assert.equal(nextLocalSegmentsRevision(10, 15), 10);

  // Out-of-order / stale response (< local) never regresses local revision
  assert.equal(nextLocalSegmentsRevision(5, 4), 5);
  assert.equal(nextLocalSegmentsRevision(5, 0), 5);

  // Missing or invalid returned revision leaves local revision unchanged
  assert.equal(nextLocalSegmentsRevision(7, undefined), 7);
  assert.equal(nextLocalSegmentsRevision(7, Number.NaN), 7);
  assert.equal(nextLocalSegmentsRevision(7, -1), 7);
  assert.equal(nextLocalSegmentsRevision(7, 8.5), 7);
});
