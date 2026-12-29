import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { renderToStaticMarkup } from "react-dom/server";
import React from "react";
import ts from "typescript";

const reactUrl = import.meta.resolve("react");
const lucideUrl = import.meta.resolve("lucide-react");

function toDataUrl(code) {
  return "data:text/javascript;base64," + Buffer.from(code).toString("base64");
}

async function compileTs(relativePath, replacements = [], isTsx = false) {
  let source = await readFile(new URL(relativePath, import.meta.url), "utf8");
  source = source.replace(/^"use client";\s*/m, "");
  for (const [pattern, replacement] of replacements) {
    source =
      typeof pattern === "string"
        ? source.replaceAll(pattern, replacement)
        : source.replace(pattern, replacement);
  }
  const compiled = ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ES2022,
      ...(isTsx ? { jsx: ts.JsxEmit.React } : {}),
    },
  }).outputText;
  return isTsx
    ? `import React from ${JSON.stringify(reactUrl)};\n${compiled}`
    : compiled;
}

const clientStubUrl = toDataUrl(`
export class ApiError extends Error {
  constructor(status, message, meta) {
    super(message);
    this.status = status;
    this.code = typeof meta === "object" && meta ? meta.code : undefined;
  }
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
const { ApiError } = await import(clientStubUrl);

const idbHelpersUrl = toDataUrl(await compileTs("../lib/idb-helpers.ts"));

const localJournalUrl = toDataUrl(
  await compileTs("../lib/local-journal.ts", [
    [/from\s+"\.\/idb-helpers"/g, `from ${JSON.stringify(idbHelpersUrl)}`],
  ]),
);
const { LocalJournal, createIndexedDbBackend } = await import(localJournalUrl);

const semanticTranslationUrl = toDataUrl(
  await compileTs("../lib/semantic-translation.ts"),
);

const segmentJournalUrl = toDataUrl(
  await compileTs("../lib/segment-journal.ts", [
    [/from\s+"\.\/idb-helpers"/g, `from ${JSON.stringify(idbHelpersUrl)}`],
    [
      /from\s+"\.\/semantic-translation"/g,
      `from ${JSON.stringify(semanticTranslationUrl)}`,
    ],
  ]),
);
const {
  createSegmentJournal,
  journalKey,
  mergePendingSegments: mergeJournalPendingSegments,
} = await import(segmentJournalUrl);

const saveQueueUrl = toDataUrl(await compileTs("../lib/save-queue.ts"));
const {
  MAX_SAVE_BATCH_BYTES,
  drainSaves,
  flushSegmentBatch,
  normalizeSegmentForSave,
} = await import(saveQueueUrl);

const segmentSyncUrl = toDataUrl(await compileTs("../lib/segment-sync.ts"));
const { MAX_SEGMENT_ENGLISH_LENGTH, splitFinalizedUtterance } =
  await import(segmentSyncUrl);

const notesAutosaveUrl = toDataUrl(
  await compileTs("../lib/notes-autosave.ts", [
    [/from\s+"\.\/classroom-client"/g, `from ${JSON.stringify(clientStubUrl)}`],
  ]),
);
const { NotesAutosaveController } = await import(notesAutosaveUrl);

const liveStatusRegionUrl = toDataUrl(
  await compileTs(
    "../components/live-status-region.tsx",
    [['"react"', JSON.stringify(reactUrl)]],
    true,
  ),
);
const classroomTypesUrl = toDataUrl(
  await compileTs("../lib/classroom-types.ts"),
);
const summaryMarkdownStubUrl = toDataUrl(`
import React from ${JSON.stringify(reactUrl)};
export function SummaryMarkdown({ content, className }) {
  return React.createElement("div", { className: className ? "summary-markdown " + className : "summary-markdown" }, content);
}
`);
const summaryMarkdownLibStubUrl = toDataUrl(`
export function collectSummaryMarkdownTimestampOffsets() {
  return new Set();
}
`);
const notesEditorUrl = toDataUrl(
  await compileTs(
    "../components/notes-editor.tsx",
    [
      ['"react"', JSON.stringify(reactUrl)],
      ['"lucide-react"', JSON.stringify(lucideUrl)],
      ['"@/components/live-status-region"', JSON.stringify(liveStatusRegionUrl)],
      ['"@/components/summary-markdown"', JSON.stringify(summaryMarkdownStubUrl)],
      ['"@/lib/classroom-types"', JSON.stringify(classroomTypesUrl)],
      ['"@/lib/notes-autosave"', JSON.stringify(notesAutosaveUrl)],
      ['"@/lib/summary-markdown"', JSON.stringify(summaryMarkdownLibStubUrl)],
    ],
    true,
  ),
);
const { NotesEditor } = await import(notesEditorUrl);

const reauthUrl = toDataUrl(await compileTs("../lib/reauth.ts"));
const { reauthenticateInline } = await import(reauthUrl);

function createMemoryBackend() {
  const notes = new Map();
  return {
    notes,
    async getNote(classroomId) {
      return notes.get(classroomId) ?? null;
    },
    async putNote(entry) {
      notes.set(entry.classroomId, { ...entry });
    },
    async deleteNote(classroomId, expectedWriteId) {
      if (expectedWriteId === undefined) {
        notes.delete(classroomId);
        return;
      }
      const existing = notes.get(classroomId);
      if (!existing) return;
      if (
        expectedWriteId === null
          ? existing.writeId === undefined
          : existing.writeId === expectedWriteId
      ) {
        notes.delete(classroomId);
      }
    },
  };
}

function classroom(overrides = {}) {
  return {
    id: "cls-1",
    title: "Algorithms",
    created_at: "2026-01-01T00:00:00.000Z",
    notes: "Server note",
    revision: 2,
    ...overrides,
  };
}

test("LocalJournal persists, restores, clears entries, and degrades gracefully when storage fails", async () => {
  const backend = createMemoryBackend();
  const journal = new LocalJournal(backend);

  assert.equal(await journal.saveNoteDraft("cls-1", "本地草稿", 2), true);
  assert.equal(journal.getStorageState(), "available");
  assert.deepEqual(
    {
      draft: (await journal.loadNoteDraft("cls-1"))?.draft,
      baseRevision: (await journal.loadNoteDraft("cls-1"))?.baseRevision,
    },
    { draft: "本地草稿", baseRevision: 2 },
  );

  await journal.clearNoteDraft("cls-1");
  assert.equal(await journal.loadNoteDraft("cls-1"), null);

  // Simulate private browsing / QuotaExceededError backend
  const failingJournal = new LocalJournal({
    async getNote() {
      throw new Error("QuotaExceededError");
    },
    async putNote() {
      throw new Error("QuotaExceededError");
    },
    async deleteNote() {
      throw new Error("QuotaExceededError");
    },
  });
  const states = [];
  failingJournal.subscribe(() => states.push(failingJournal.getStorageState()));
  assert.equal(await failingJournal.saveNoteDraft("cls-1", "draft", 1), false);
  assert.equal(failingJournal.getStorageState(), "unavailable");
  assert.deepEqual(states, ["unavailable"]);
  assert.equal(await failingJournal.loadNoteDraft("cls-1"), null);
});

test("splitFinalizedUtterance splits a 15,000-char utterance into valid segments <= 12,000 chars with chronological offset_ms", () => {
  const sentence = "Machine learning models generalize from training examples. ";
  const longText = sentence.repeat(Math.ceil(15000 / sentence.length));
  assert.ok(longText.length >= 15000);

  let seq = 0;
  const parts = splitFinalizedUtterance(longText, 12000, () => `seg-${++seq}`);
  assert.ok(parts.length >= 2);
  for (let i = 0; i < parts.length; i++) {
    assert.ok(parts[i].english.length > 0);
    assert.ok(parts[i].english.length <= MAX_SEGMENT_ENGLISH_LENGTH);
    if (i > 0) {
      assert.ok(parts[i].offset_ms >= parts[i - 1].offset_ms);
    }
  }
  assert.equal(parts.map((p) => p.english).join(" ").length > 14000, true);
});

test("hooks/use-classroom.ts and lib/segment-journal.ts preserve active reload merge and translation error wiring", async () => {
  const [hookSource, segmentJournalSource] = await Promise.all([
    readFile(new URL("../hooks/use-classroom.ts", import.meta.url), "utf8"),
    readFile(new URL("../lib/segment-journal.ts", import.meta.url), "utf8"),
  ]);
  assert.match(hookSource, /createSegmentJournal\(/);
  assert.match(hookSource, /applyReloadTranslationErrors\(data\.segments\)/);
  assert.match(hookSource, /mergePendingSegments\(/);
  assert.match(segmentJournalSource, /applyReloadTranslationErrors\(merged\)/);
});

function createFakeIndexedDB() {
  const databases = new Map();
  const openedNames = [];
  const clone = (val) => structuredClone(val);

  return {
    openedNames,
    open(name, version = 1) {
      openedNames.push(name);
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
            const scope = Array.isArray(storeNames) ? [...storeNames] : [storeNames];
            const snapshots = new Map();
            for (const storeName of scope) {
              const s = state.stores.get(storeName);
              snapshots.set(
                storeName,
                new Map([...s.rows.entries()].map(([k, v]) => [k, clone(v)])),
              );
            }
            let pendingOps = 0;
            let settled = false;
            let finishScheduled = false;

            const finalizeAbort = (err) => {
              if (settled) return;
              settled = true;
              for (const [storeName, snap] of snapshots.entries()) {
                state.stores.get(storeName).rows = snap;
              }
              tx.error = err ?? tx.error ?? new Error("Transaction aborted");
              queueMicrotask(() => {
                tx.onerror?.({ target: tx });
                tx.onabort?.({ target: tx });
              });
            };

            const scheduleFinish = () => {
              if (finishScheduled || settled) return;
              finishScheduled = true;
              setTimeout(() => {
                finishScheduled = false;
                if (settled) return;
                if (pendingOps === 0) {
                  settled = true;
                  tx.oncomplete?.({ target: tx });
                } else {
                  scheduleFinish();
                }
              }, 0);
            };

            const makeReq = (run) => {
              pendingOps++;
              const r = { result: undefined, error: null, onsuccess: null, onerror: null };
              queueMicrotask(() => {
                try {
                  if (settled) return;
                  r.result = run();
                  r.onsuccess?.({ target: r });
                } catch (err) {
                  r.error = err;
                  r.onerror?.({ target: r });
                  finalizeAbort(err);
                } finally {
                  pendingOps--;
                  scheduleFinish();
                }
              });
              scheduleFinish();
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
                const s = state.stores.get(targetName);
                return {
                  put(value) {
                    if (mode !== "readwrite") throw new Error("readonly");
                    const copy = clone(value);
                    return makeReq(() => {
                      s.rows.set(copy[s.keyPath], copy);
                      return copy[s.keyPath];
                    });
                  },
                  get(key) {
                    return makeReq(() => {
                      const found = s.rows.get(key);
                      return found ? clone(found) : undefined;
                    });
                  },
                  delete(key) {
                    if (mode !== "readwrite") throw new Error("readonly");
                    return makeReq(() => {
                      s.rows.delete(key);
                      return undefined;
                    });
                  },
                  getAll() {
                    return makeReq(() => [...s.rows.values()].map((r) => clone(r)));
                  },
                  index(indexName) {
                    const keyPath = s.indexes.get(indexName);
                    return {
                      getAll(query) {
                        return makeReq(() =>
                          [...s.rows.values()]
                            .filter((r) => query === undefined || r[keyPath] === query)
                            .map((r) => clone(r)),
                        );
                      },
                    };
                  },
                };
              },
            };
            scheduleFinish();
            return tx;
          },
          close() {},
        };
        req.result = db;
        if (needsUpgrade) req.onupgradeneeded?.({ target: req });
        req.onsuccess?.({ target: req });
      });
      return req;
    },
  };
}

test("Pre-existing lectureflow-segment-journal pending and quarantined records recover across restart and retry without missed uploads, duplicates, or stale overwrites", async () => {
  const fakeIdb = createFakeIndexedDB();
  const classroomId = "cls-upgrade";

  // Pre-upgrade session seeds pending + quarantined records in lectureflow-segment-journal
  const beforeRestart = createSegmentJournal(fakeIdb);
  await beforeRestart.putPending({
    key: journalKey(classroomId, "seg-p1"),
    classroomId,
    segment: { id: "seg-p1", offset_ms: 1000, english: "Pending one", chinese: "待同步一" },
    version: 1,
    seq: 1,
    updatedAt: 100,
  });
  await beforeRestart.putPending({
    key: journalKey(classroomId, "seg-shared"),
    classroomId,
    segment: { id: "seg-shared", offset_ms: 2000, english: "Shared segment", chinese: "最新版本v2" },
    version: 2,
    seq: 2,
    updatedAt: 200,
  });
  // Stale v1 copy of seg-shared also exists in quarantine, plus a unique quarantined seg-q1
  await beforeRestart.putQuarantined({
    key: journalKey(classroomId, "seg-shared"),
    classroomId,
    segment: { id: "seg-shared", offset_ms: 2000, english: "Shared segment", chinese: "旧隔离版本v1" },
    status: 400,
    reason: "Stale v1 failure",
    quarantinedAt: 150,
  });
  await beforeRestart.putQuarantined({
    key: journalKey(classroomId, "seg-q1"),
    classroomId,
    segment: { id: "seg-q1", offset_ms: 3000, english: "Quarantined one", chinese: "隔离一" },
    status: 422,
    reason: "Validation error",
    quarantinedAt: 180,
  });
  beforeRestart.close();
  assert.ok(fakeIdb.openedNames.includes("lectureflow-segment-journal"));

  // Post-restart session hydrates from the same lectureflow-segment-journal DB
  const afterRestart = createSegmentJournal(fakeIdb);
  const [pendingRows, quarantinedRows] = await Promise.all([
    afterRestart.listAllPending(),
    afterRestart.listAllQuarantined(),
  ]);
  assert.deepEqual(
    pendingRows.map((r) => [r.segment.id, r.version, r.segment.chinese]),
    [
      ["seg-p1", 1, "待同步一"],
      ["seg-shared", 2, "最新版本v2"],
    ],
  );
  assert.deepEqual(
    quarantinedRows.map((r) => r.segment.id),
    ["seg-shared", "seg-q1"],
  );

  // Merge pending with server segments: no duplicates and latest pending wins
  const merged = mergeJournalPendingSegments(
    [{ id: "seg-p1", offset_ms: 1000, english: "Pending one", chinese: "" }],
    pendingRows,
  );
  assert.deepEqual(
    merged.map((s) => [s.id, s.chinese]),
    [
      ["seg-p1", "待同步一"],
      ["seg-shared", "最新版本v2"],
    ],
  );

  let nextVersion = Math.max(...pendingRows.map((r) => r.version));
  let nextSeq = Math.max(...pendingRows.map((r) => r.seq));
  const queue = new Map();
  for (const entry of pendingRows) {
    queue.set(entry.segment.id, {
      classroomId: entry.classroomId,
      segment: normalizeSegmentForSave(entry.segment),
      version: entry.version,
      seq: entry.seq,
    });
  }

  // Retry quarantined entries BEFORE pending flush:
  // - stale seg-shared quarantine must NOT overwrite newer pending v2
  // - unique seg-q1 must be restored atomically to pending
  for (const item of quarantinedRows) {
    const restored = await afterRestart.restoreQuarantined({
      key: journalKey(item.classroomId, item.segment.id),
      classroomId: item.classroomId,
      segment: normalizeSegmentForSave(item.segment),
      version: ++nextVersion,
      seq: ++nextSeq,
      updatedAt: 500,
    });
    if (restored.restored && restored.pending) {
      queue.set(restored.pending.segment.id, {
        classroomId: restored.pending.classroomId,
        segment: restored.pending.segment,
        version: restored.pending.version,
        seq: restored.pending.seq,
      });
    }
  }

  // Verify stale quarantined seg-shared did NOT overwrite v2 in queue or IDB
  assert.equal(queue.get("seg-shared")?.version, 2);
  assert.equal(queue.get("seg-shared")?.segment.chinese, "最新版本v2");
  assert.equal(queue.has("seg-q1"), true);
  assert.deepEqual(await afterRestart.listAllQuarantined(), []);

  // Flush all queued segments and record every posted segment
  const posted = [];
  const flushOnce = async () => {
    const res = await flushSegmentBatch({
      queue,
      postBatch: async (_cid, batch) => {
        for (const seg of batch) posted.push({ id: seg.id, chinese: seg.chinese });
      },
      onAck: async (item) => {
        await afterRestart.ackPending(item.classroomId, item.segment.id, item.version);
        if (queue.get(item.segment.id)?.version === item.version) {
          queue.delete(item.segment.id);
        }
      },
      onQuarantine: async () => false,
    });
    return res.ok;
  };

  assert.equal(await drainSaves(() => queue, flushOnce, () => false), true);
  assert.equal(queue.size, 0);
  assert.deepEqual(posted, [
    { id: "seg-p1", chinese: "待同步一" },
    { id: "seg-shared", chinese: "最新版本v2" },
    { id: "seg-q1", chinese: "隔离一" },
  ]);

  // Second flush submits nothing (no duplicates) and DB is completely clean across another reload
  assert.equal(await flushOnce(), true);
  assert.equal(posted.length, 3);
  afterRestart.close();

  const verifyAfterReload = createSegmentJournal(fakeIdb);
  assert.deepEqual(await verifyAfterReload.listAllPending(), []);
  assert.deepEqual(await verifyAfterReload.listAllQuarantined(), []);
  verifyAfterReload.close();
});

test("flushSegmentBatch enforces MAX_SAVE_BATCH_BYTES (< 1MB UTF-8) without losing or duplicating segments", async () => {
  const queue = new Map();
  const bigChinese = "中".repeat(7000); // ~21 KB UTF-8 per segment
  for (let i = 1; i <= 60; i++) {
    const id = `seg-${String(i).padStart(2, "0")}`;
    queue.set(id, {
      classroomId: "cls-big",
      segment: {
        id,
        offset_ms: i * 1000,
        english: "A".repeat(1200),
        chinese: bigChinese,
      },
      version: i,
      seq: i,
    });
  }

  const batchBytes = [];
  const savedIds = [];
  const drained = await drainSaves(
    () => queue,
    async () => {
      const res = await flushSegmentBatch({
        queue,
        postBatch: async (_cid, batch) => {
          const bytes = Buffer.byteLength(JSON.stringify({ segments: batch }), "utf8");
          batchBytes.push(bytes);
          assert.ok(bytes <= MAX_SAVE_BATCH_BYTES);
          assert.ok(bytes < 1_000_000);
          for (const s of batch) savedIds.push(s.id);
        },
        onAck: (item) => {
          if (queue.get(item.segment.id)?.version === item.version) {
            queue.delete(item.segment.id);
          }
        },
        onQuarantine: () => false,
      });
      return res.ok;
    },
    () => false,
  );

  assert.equal(drained, true);
  assert.equal(queue.size, 0);
  assert.ok(batchBytes.length >= 2);
  assert.equal(savedIds.length, 60);
  assert.equal(new Set(savedIds).size, 60);
});

test("NotesAutosaveController persists to journal before PATCH, preserves baseRevision for 409 conflicts, and clears only after server confirms", async () => {
  const backend = createMemoryBackend();
  const journal = new LocalJournal(backend);
  const events = [];

  const controller = new NotesAutosaveController({
    debounceMs: 20,
    journal: {
      loadDraft: (id) => journal.loadNoteDraft(id),
      saveDraft: async (id, draft, rev, writeId) => {
        events.push(`journal:save:${rev}`);
        return journal.saveNoteDraft(id, draft, rev, writeId);
      },
      clearDraft: async (id, expectedWriteId) => {
        events.push("journal:clear");
        return journal.clearNoteDraft(id, expectedWriteId);
      },
      awaitWrites: () => journal.awaitPendingWrites(),
    },
    patchNotes: async (id, notes, revision) => {
      events.push(`patch:${revision}`);
      return classroom({ id, notes, revision: revision + 1 });
    },
    fetchLatest: async () => ({
      classroom: classroom({ notes: "Other tab edit", revision: 5 }),
      segments: [],
      analyses: [],
      nextCursor: null,
    }),
  });

  controller.loadClassroom(classroom({ id: "cls-1", notes: "v0", revision: 2 }));
  controller.setDraft("v1 local");
  await journal.awaitPendingWrites();
  assert.equal(controller.getSnapshot().localDraftState, "persisted");
  assert.equal((await journal.loadNoteDraft("cls-1"))?.draft, "v1 local");

  assert.equal(await controller.saveNow(), true);
  assert.equal(events[0], "journal:save:2");
  assert.equal(events[1], "patch:2");
  assert.equal(events[2], "journal:clear");
  await journal.awaitPendingWrites();
  assert.equal(await journal.loadNoteDraft("cls-1"), null);
  controller.dispose();

  // Crash recovery with stale baseRevision (2) while server moved to revision 5 -> must trigger 409 conflict
  await journal.saveNoteDraft("cls-1", "offline stale draft", 2);
  let receivedRevision = null;
  const recoveryController = new NotesAutosaveController({
    debounceMs: 20,
    journal: {
      loadDraft: (id) => journal.loadNoteDraft(id),
      saveDraft: (id, draft, rev, writeId) =>
        journal.saveNoteDraft(id, draft, rev, writeId),
      clearDraft: (id, expectedWriteId) =>
        journal.clearNoteDraft(id, expectedWriteId),
      awaitWrites: () => journal.awaitPendingWrites(),
    },
    patchNotes: async (_id, _notes, revision) => {
      receivedRevision = revision;
      throw new ApiError(409, "笔记已在其他窗口更新");
    },
    fetchLatest: async () => ({
      classroom: classroom({ notes: "Other tab edit", revision: 5 }),
      segments: [],
      analyses: [],
      nextCursor: null,
    }),
  });

  recoveryController.loadClassroom(
    classroom({ id: "cls-1", notes: "Other tab edit", revision: 5 }),
  );
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(receivedRevision, 2);
  assert.equal(recoveryController.getSnapshot().conflict, true);
  assert.match(recoveryController.getSnapshot().draft, /Other tab edit/);
  assert.match(recoveryController.getSnapshot().draft, /offline stale draft/);
  recoveryController.dispose();
});

test("NotesEditor claims local draft protection only when IndexedDB persistence succeeds and warns on unavailable storage", () => {
  const persistedHtml = renderToStaticMarkup(
    React.createElement(NotesEditor, {
      value: "草稿内容",
      onChange: () => {},
      saveState: "error",
      localDraftState: "persisted",
      dirty: true,
      error: "网络连接失败",
      onSave: () => {},
      onDiscard: () => {},
      onExport: () => {},
    }),
  );
  assert.match(persistedHtml, /草稿已存入本地浏览器/);

  const memoryOnlyHtml = renderToStaticMarkup(
    React.createElement(NotesEditor, {
      value: "草稿内容",
      onChange: () => {},
      saveState: "error",
      localDraftState: "idle",
      dirty: true,
      error: "网络连接失败",
      onSave: () => {},
      onDiscard: () => {},
      onExport: () => {},
    }),
  );
  assert.match(memoryOnlyHtml, /仅暂存于当前页面/);
  assert.doesNotMatch(memoryOnlyHtml, /草稿已存入本地浏览器/);

  const unavailableHtml = renderToStaticMarkup(
    React.createElement(NotesEditor, {
      value: "草稿内容",
      onChange: () => {},
      saveState: "error",
      localDraftState: "unavailable",
      dirty: true,
      error: "网络连接失败",
      onSave: () => {},
      onDiscard: () => {},
      onExport: () => {},
    }),
  );
  assert.match(unavailableHtml, /本地存储不可用/);
  assert.match(unavailableHtml, /导出 Markdown/);

  const exportingHtml = renderToStaticMarkup(
    React.createElement(NotesEditor, {
      value: "草稿内容",
      onChange: () => {},
      saveState: "error",
      localDraftState: "unavailable",
      dirty: true,
      error: "网络连接失败",
      onSave: () => {},
      onDiscard: () => {},
      onExport: () => {},
      exporting: true,
    }),
  );
  assert.match(exportingHtml, /aria-busy="true"/);
  assert.match(exportingHtml, /disabled=""/);
  assert.match(exportingHtml, /正在导出…/);
});

test("reauthenticateInline refreshes local session silently without reloading", async () => {
  let signedIn = false;
  const result = await reauthenticateInline("/?classroom=abc", {
    fetchImpl: async (url) => {
      if (String(url).startsWith("/signin-with-chatgpt")) {
        signedIn = true;
        return new Response(null, { status: 302 });
      }
      return new Response(JSON.stringify({ classrooms: [] }), {
        status: signedIn ? 200 : 401,
      });
    },
  });
  assert.deepEqual(result, { ok: true, method: "silent" });
});

test("Cross-window note draft persistence: window A save confirmation does not delete window B newer journal draft", async () => {
  const backend = createMemoryBackend();
  const journalA = new LocalJournal(backend);
  const journalB = new LocalJournal(backend);

  const makeAdapter = (journal) => ({
    loadDraft: (id) => journal.loadNoteDraft(id),
    saveDraft: (id, draft, baseRevision, writeId) =>
      journal.saveNoteDraft(id, draft, baseRevision, writeId),
    clearDraft: (id, expectedWriteId) =>
      journal.clearNoteDraft(id, expectedWriteId),
    awaitWrites: () => journal.awaitPendingWrites(),
  });

  let resolvePatchA;
  const patchAGate = new Promise((resolve) => {
    resolvePatchA = resolve;
  });

  const controllerA = new NotesAutosaveController({
    debounceMs: 5000,
    journal: makeAdapter(journalA),
    patchNotes: async (id, notes, revision) => {
      await patchAGate;
      return classroom({ id, notes, revision: revision + 1 });
    },
    fetchLatest: async () => ({
      classroom: classroom({ id: "cls-1", notes: "草稿 A", revision: 2 }),
      segments: [],
      analyses: [],
      nextCursor: null,
    }),
  });

  const controllerB = new NotesAutosaveController({
    debounceMs: 5000,
    journal: makeAdapter(journalB),
    patchNotes: async (id, notes, revision) =>
      classroom({ id, notes, revision: revision + 1 }),
    fetchLatest: async () => ({
      classroom: classroom({ id: "cls-1", notes: "草稿 A", revision: 2 }),
      segments: [],
      analyses: [],
      nextCursor: null,
    }),
  });

  // Both windows load the same classroom at revision 1.
  const initial = classroom({ id: "cls-1", notes: "初始笔记", revision: 1 });
  controllerA.loadClassroom(initial);
  controllerB.loadClassroom(initial);
  await Promise.all([
    journalA.awaitPendingWrites(),
    journalB.awaitPendingWrites(),
  ]);

  // Window A submits draft A while PATCH stays in-flight.
  controllerA.setDraft("草稿 A");
  const saveAPromise = controllerA.saveNow();
  await journalA.awaitPendingWrites();

  // Window B writes draft B and waits for local persistence.
  controllerB.setDraft("草稿 B");
  await journalB.awaitPendingWrites();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(controllerB.getSnapshot().localDraftState, "persisted");
  assert.equal((await journalB.loadNoteDraft("cls-1"))?.draft, "草稿 B");

  // Window A's PATCH succeeds and drains its journal write queue.
  resolvePatchA();
  assert.equal(await saveAPromise, true);
  await journalA.awaitPendingWrites();

  // Window B's persisted draft must remain intact in the shared journal.
  assert.equal(controllerA.getSnapshot().saveState, "saved");
  assert.equal(controllerB.getSnapshot().localDraftState, "persisted");
  const afterSaveA = await journalB.loadNoteDraft("cls-1");
  assert.ok(afterSaveA, "window B draft must not be deleted by window A");
  assert.equal(afterSaveA.draft, "草稿 B");
  assert.equal(afterSaveA.baseRevision, 1);

  controllerA.dispose();
  controllerB.dispose();

  // Reopening after closing window B restores draft B and triggers 409 conflict merge against revision 2.
  const journalC = new LocalJournal(backend);
  let recoveryRevision = null;
  const controllerC = new NotesAutosaveController({
    debounceMs: 5000,
    journal: makeAdapter(journalC),
    patchNotes: async (_id, _notes, revision) => {
      recoveryRevision = revision;
      throw new ApiError(409, "笔记已在其他窗口更新");
    },
    fetchLatest: async () => ({
      classroom: classroom({ id: "cls-1", notes: "草稿 A", revision: 2 }),
      segments: [],
      analyses: [],
      nextCursor: null,
    }),
  });

  controllerC.loadClassroom(
    classroom({ id: "cls-1", notes: "草稿 A", revision: 2 }),
  );
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(recoveryRevision, 1);
  assert.equal(controllerC.getSnapshot().conflict, true);
  assert.match(controllerC.getSnapshot().draft, /草稿 A/);
  assert.match(controllerC.getSnapshot().draft, /草稿 B/);
  controllerC.dispose();
});

test("createIndexedDbBackend checks expectedWriteId and deletes within a single readwrite transaction", async () => {
  const storeData = new Map();
  const txLog = [];

  const mockDb = {
    objectStoreNames: { contains: () => true },
    transaction(storeName, mode) {
      const ops = [];
      const tx = {
        oncomplete: null,
        onerror: null,
        onabort: null,
        objectStore(name) {
          assert.equal(name, storeName);
          return {
            put(value) {
              ops.push("put");
              storeData.set(value.classroomId, { ...value });
            },
            get(key) {
              ops.push("get");
              const req = { result: undefined, onsuccess: null, onerror: null };
              queueMicrotask(() => {
                req.result = storeData.has(key)
                  ? { ...storeData.get(key) }
                  : undefined;
                req.onsuccess?.();
              });
              return req;
            },
            delete(key) {
              ops.push("delete");
              storeData.delete(key);
            },
          };
        },
      };
      txLog.push({ storeName, mode, ops });
      setTimeout(() => tx.oncomplete?.(), 0);
      return tx;
    },
  };

  const mockFactory = {
    open() {
      const req = {
        result: mockDb,
        onupgradeneeded: null,
        onsuccess: null,
        onerror: null,
        onblocked: null,
      };
      queueMicrotask(() => req.onsuccess?.());
      return req;
    },
  };

  const backend = createIndexedDbBackend(mockFactory, "test-journal");
  await backend.putNote({
    classroomId: "cls-1",
    draft: "draft B",
    baseRevision: 1,
    updatedAt: 200,
    writeId: "tab-b:1",
  });

  // Deleting with mismatched writeId must happen in a single readwrite tx and NOT delete draft B.
  txLog.length = 0;
  await backend.deleteNote("cls-1", "tab-a:1");
  assert.equal(txLog.length, 1);
  assert.equal(txLog[0].mode, "readwrite");
  assert.deepEqual(txLog[0].ops, ["get"]);
  assert.equal((await backend.getNote("cls-1"))?.draft, "draft B");

  // Deleting with matching writeId must read and delete within the same readwrite transaction.
  txLog.length = 0;
  await backend.deleteNote("cls-1", "tab-b:1");
  assert.equal(txLog.length, 1);
  assert.equal(txLog[0].mode, "readwrite");
  assert.deepEqual(txLog[0].ops, ["get", "delete"]);
  assert.equal(await backend.getNote("cls-1"), null);

  // Legacy entry without writeId: null matches legacy, but does not delete a newer entry with writeId.
  await backend.putNote({
    classroomId: "cls-1",
    draft: "legacy draft",
    baseRevision: 1,
    updatedAt: 100,
  });
  await backend.deleteNote("cls-1", "tab-a:1");
  assert.equal((await backend.getNote("cls-1"))?.draft, "legacy draft");
  await backend.deleteNote("cls-1", null);
  assert.equal(await backend.getNote("cls-1"), null);
});
