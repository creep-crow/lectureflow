import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { renderToStaticMarkup } from "react-dom/server";
import React from "react";
import ts from "typescript";

const reactUrl = import.meta.resolve("react");
const lucideUrl = import.meta.resolve("lucide-react");

const asModule = (code) =>
  "data:text/javascript;base64," + Buffer.from(code).toString("base64");

async function compileTs(relativePath, replacements = [], isTsx = false) {
  let source = await readFile(new URL(relativePath, import.meta.url), "utf8");
  source = source.replace(/^"use client";\s*/m, "");
  if (isTsx) {
    source = source.replaceAll('"react"', JSON.stringify(reactUrl));
    source = source.replaceAll('"lucide-react"', JSON.stringify(lucideUrl));
  }
  for (const [pattern, replacement] of replacements) {
    source = source.replaceAll(pattern, replacement);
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

const typesUrl = asModule(await compileTs("../lib/classroom-types.ts"));
const semanticUrl = asModule(
  await compileTs("../lib/semantic-translation.ts", [
    ['"./classroom-types"', JSON.stringify(typesUrl)],
  ]),
);
const pollingUrl = asModule(
  await compileTs("../lib/classroom-polling.ts", [
    ['"./classroom-types"', JSON.stringify(typesUrl)],
  ]),
);
const clientUrl = asModule(
  await compileTs("../lib/classroom-client.ts", [
    ['"./classroom-types"', JSON.stringify(typesUrl)],
    ['"./classroom-polling"', JSON.stringify(pollingUrl)],
    ['"./semantic-translation"', JSON.stringify(semanticUrl)],
  ]),
);
const journalUrl = asModule(
  await compileTs("../lib/segment-journal.ts", [
    ['"./semantic-translation"', JSON.stringify(semanticUrl)],
  ]),
);
const saveQueueUrl = asModule(await compileTs("../lib/save-queue.ts"));
const navGuardUrl = asModule(await compileTs("../lib/navigation-guard.ts"));
const syncScopeUrl = asModule(await compileTs("../lib/sync-scope.ts"));
const drawerUrl = asModule(
  await compileTs(
    "../components/quarantine-recovery-drawer.tsx",
    [['"@/lib/classroom-types"', JSON.stringify(typesUrl)]],
    true,
  ),
);

const {
  isCompleteBackupForPending,
  summarizeWorkspaceSyncScope,
} = await import(syncScopeUrl);
const { guardClassroomLeave } = await import(navGuardUrl);
const { QuarantineRecoveryDrawer } = await import(drawerUrl);
const { createSegmentJournal, journalKey } = await import(journalUrl);
const { flushSegmentBatch } = await import(saveQueueUrl);
const { buildGroupedClassroomExport } = await import(clientUrl);

function makeQuarantined(overrides) {
  return {
    key: `${overrides.classroomId}:${overrides.id}`,
    classroomId: overrides.classroomId,
    segment: {
      id: overrides.id,
      offset_ms: overrides.offset_ms ?? 14000,
      english: overrides.english ?? "Gradient descent iteratively adjusts parameters.",
      chinese: overrides.chinese ?? "",
    },
    status: overrides.status ?? 422,
    reason: overrides.reason ?? "网络超时，等待重试",
    quarantinedAt: overrides.quarantinedAt ?? 1000,
  };
}

test("summarizeWorkspaceSyncScope reports background pause status without blocking active navigation", () => {
  const scope = summarizeWorkspaceSyncScope({
    activeClassroomId: "cls-active",
    unsavedByClassroom: { "cls-bg": 3 },
    pausedClassrooms: ["cls-bg"],
    quarantined: [
      makeQuarantined({
        classroomId: "cls-active",
        id: "seg-1",
        status: 422,
        offset_ms: 46000,
      }),
      makeQuarantined({
        classroomId: "cls-deleted",
        id: "seg-2",
        status: 404,
        offset_ms: 14000,
        reason: "Classroom not found",
      }),
      makeQuarantined({
        classroomId: "cls-deleted",
        id: "seg-3",
        status: 404,
        offset_ms: 31000,
        reason: "Classroom not found",
      }),
    ],
  });

  assert.equal(scope.unsaved, 3);
  assert.equal(scope.activeUnsaved, 0);
  assert.equal(scope.backgroundUnsaved, 3);
  assert.equal(scope.blockingUnsaved, 0);
  assert.equal(scope.syncPaused, true);
  assert.equal(scope.activeSyncPaused, false);
  assert.equal(scope.pausedClassroomCount, 1);
  assert.equal(scope.backgroundPausedCount, 1);
  assert.equal(scope.retryableQuarantinedCount, 1);
  assert.equal(scope.orphaned404Count, 2);
  assert.equal(scope.totalQuarantinedCount, 3);
  assert.equal(scope.hasRetryableWork, true);
  assert.equal(scope.isOrphaned404Only, false);
  assert.equal(scope.pendingSyncLabel, "3 段待保存（含 1 个后台课堂已暂停）");
  assert.equal(scope.primaryRetryLabel, "恢复全部同步");

  // Navigation guard must allow leaving to /records when only background queue is paused
  const allowed = guardClassroomLeave({
    recording: false,
    busy: false,
    summaryGenerating: false,
    unsaved: scope.blockingUnsaved,
    translationPending: 0,
    hasPendingNotes: () => false,
    flushSaves: async () => false,
    flushNotes: async () => true,
  });
  assert.equal(allowed, true);
});

test("summarizeWorkspaceSyncScope excludes orphaned 404-only items from retry button", () => {
  const scope = summarizeWorkspaceSyncScope({
    activeClassroomId: "cls-active",
    unsavedByClassroom: {},
    pausedClassrooms: [],
    quarantined: [
      makeQuarantined({
        classroomId: "cls-deleted",
        id: "seg-404-1",
        status: 404,
        reason: "Classroom not found",
      }),
      makeQuarantined({
        classroomId: "cls-deleted",
        id: "seg-404-2",
        status: 404,
        reason: "Classroom not found",
      }),
    ],
  });

  assert.equal(scope.showSyncBar, true);
  assert.equal(scope.hasRetryableWork, false);
  assert.equal(scope.isOrphaned404Only, true);
  assert.equal(scope.retryableQuarantinedCount, 0);
  assert.equal(scope.orphaned404Count, 2);
  assert.equal(scope.blockingUnsaved, 0);
});

test("summarizeWorkspaceSyncScope keeps leave guard for unexported paused active classroom and releases after explicit export", () => {
  const activeFlushing = summarizeWorkspaceSyncScope({
    activeClassroomId: "cls-active",
    unsavedByClassroom: { "cls-active": 2 },
    pausedClassrooms: [],
    quarantined: [],
  });
  assert.equal(activeFlushing.blockingUnsaved, 2);
  assert.equal(activeFlushing.syncPaused, false);
  assert.equal(activeFlushing.pendingSyncLabel, "2 段待保存");
  assert.equal(activeFlushing.primaryRetryLabel, "重试同步");

  const activePausedUnexported = summarizeWorkspaceSyncScope({
    activeClassroomId: "cls-active",
    unsavedByClassroom: { "cls-active": 2, "cls-bg": 1 },
    pausedClassrooms: ["cls-active", "cls-bg"],
    quarantined: [],
  });
  assert.equal(activePausedUnexported.blockingUnsaved, 2);
  assert.equal(activePausedUnexported.syncPaused, true);
  assert.equal(activePausedUnexported.activeSyncPaused, true);
  assert.equal(activePausedUnexported.pausedClassroomCount, 2);
  assert.equal(activePausedUnexported.backgroundPausedCount, 1);
  assert.equal(
    activePausedUnexported.pendingSyncLabel,
    "3 段待保存（当前及 1 个后台课堂已暂停）",
  );
  assert.equal(activePausedUnexported.primaryRetryLabel, "恢复全部同步");

  const activePausedExported = summarizeWorkspaceSyncScope({
    activeClassroomId: "cls-active",
    unsavedByClassroom: { "cls-active": 2, "cls-bg": 1 },
    pausedClassrooms: ["cls-active", "cls-bg"],
    quarantined: [],
    activeClassroomExported: true,
  });
  assert.equal(activePausedExported.blockingUnsaved, 0);
  assert.equal(activePausedExported.activeSyncPaused, true);
});

test("in-memory journal paused on 404 stale revision keeps leave guard until explicit export while unrelated saved classroom proceeds", async () => {
  const journal = createSegmentJournal(null);
  const classroomId = "cls-active";
  const segmentId = "seg-1";
  const key = journalKey(classroomId, segmentId);

  // Hold newer revision v2 in the in-memory journal
  await journal.putPending({
    key,
    classroomId,
    segment: {
      id: segmentId,
      offset_ms: 0,
      english: "Newer unpersisted revision",
      chinese: "较新的未保存译文",
    },
    version: 2,
    seq: 1,
    updatedAt: 2000,
  });

  // Flush an older revision v1 that returns 404; quarantine refuses v1 because v2 is held
  const staleQueue = new Map([
    [
      segmentId,
      {
        classroomId,
        segment: {
          id: segmentId,
          offset_ms: 0,
          english: "Older revision",
          chinese: "",
        },
        version: 1,
        seq: 1,
      },
    ],
  ]);

  const paused = new Set();
  const result = await flushSegmentBatch({
    queue: staleQueue,
    pausedClassrooms: paused,
    postBatch: async () => {
      const err = new Error("Classroom not found");
      err.status = 404;
      throw err;
    },
    onAck: async () => {},
    onQuarantine: async (item, status, reason) =>
      journal.quarantinePending(
        {
          key: journalKey(item.classroomId, item.segment.id),
          classroomId: item.classroomId,
          segment: item.segment,
          status,
          reason,
          quarantinedAt: 3000,
        },
        item.version,
      ),
  });

  assert.equal(result.quarantinedCount, 0);
  assert.deepEqual(result.deferredClassrooms, [classroomId]);
  for (const id of result.deferredClassrooms ?? []) {
    paused.add(id);
  }

  const remainingPending = await journal.listAllPending();
  assert.equal(remainingPending.length, 1);
  assert.equal(remainingPending[0].version, 2);

  const scope = summarizeWorkspaceSyncScope({
    activeClassroomId: classroomId,
    unsavedByClassroom: { [classroomId]: remainingPending.length },
    pausedClassrooms: [...paused],
    quarantined: await journal.listAllQuarantined(),
  });
  assert.equal(scope.unsaved, 1);
  assert.equal(scope.activeSyncPaused, true);
  assert.equal(scope.blockingUnsaved, 1);

  let blockedMessage = "";
  const allowedBeforeExport = await guardClassroomLeave({
    recording: false,
    busy: false,
    summaryGenerating: false,
    unsaved: scope.blockingUnsaved,
    translationPending: 0,
    hasPendingNotes: () => false,
    flushSaves: async () => false,
    flushNotes: async () => true,
    onBlocked: (msg) => {
      blockedMessage = msg;
    },
  });
  assert.equal(allowedBeforeExport, false);
  assert.match(blockedMessage, /导出备份/);

  // Explicit backup export releases the paused leave guard for that revision
  const scopeAfterExport = summarizeWorkspaceSyncScope({
    activeClassroomId: classroomId,
    unsavedByClassroom: { [classroomId]: remainingPending.length },
    pausedClassrooms: [...paused],
    quarantined: await journal.listAllQuarantined(),
    activeClassroomExported: true,
  });
  assert.equal(scopeAfterExport.blockingUnsaved, 0);
  const allowedAfterExport = guardClassroomLeave({
    recording: false,
    busy: false,
    summaryGenerating: false,
    unsaved: scopeAfterExport.blockingUnsaved,
    translationPending: 0,
    hasPendingNotes: () => false,
    flushSaves: async () => false,
    flushNotes: async () => true,
  });
  assert.equal(allowedAfterExport, true);

  // Unrelated saved classroom is still permitted to navigate freely
  const unrelatedScope = summarizeWorkspaceSyncScope({
    activeClassroomId: "cls-saved",
    unsavedByClassroom: { [classroomId]: remainingPending.length },
    pausedClassrooms: [...paused],
    quarantined: [],
  });
  assert.equal(unrelatedScope.unsaved, 1);
  assert.equal(unrelatedScope.activeUnsaved, 0);
  assert.equal(unrelatedScope.blockingUnsaved, 0);
  const unrelatedAllowed = guardClassroomLeave({
    recording: false,
    busy: false,
    summaryGenerating: false,
    unsaved: unrelatedScope.blockingUnsaved,
    translationPending: 0,
    hasPendingNotes: () => false,
    flushSaves: async () => false,
    flushNotes: async () => true,
  });
  assert.equal(unrelatedAllowed, true);
});

test("buildGroupedClassroomExport separates deleted classrooms at 00:00 with source classroom IDs", () => {
  const { filename, content } = buildGroupedClassroomExport({
    title: "已删除课堂备份 (2 个课堂)",
    groups: [
      {
        classroomId: "cls-deleted-alpha",
        segments: [
          {
            id: "seg-a1",
            offset_ms: 0,
            english: "Alpha opening remark.",
            chinese: "阿尔法开场白。",
          },
        ],
      },
      {
        classroomId: "cls-deleted-beta",
        title: "Linear Algebra",
        segments: [
          {
            id: "seg-b1",
            offset_ms: 0,
            english: "Beta opening remark.",
            chinese: "贝塔开场白。",
          },
        ],
      },
    ],
  });

  assert.equal(filename, "已删除课堂备份 (2 个课堂).md");
  const alphaHeadingIdx = content.indexOf("## 课堂 (cls-deleted-alpha)");
  const alphaTextIdx = content.indexOf("[00:00] Alpha opening remark.");
  const betaHeadingIdx = content.indexOf("## Linear Algebra (cls-deleted-beta)");
  const betaTextIdx = content.indexOf("[00:00] Beta opening remark.");

  assert.ok(alphaHeadingIdx >= 0, "expected section heading for cls-deleted-alpha");
  assert.ok(betaHeadingIdx >= 0, "expected section heading for cls-deleted-beta");
  assert.ok(alphaHeadingIdx < alphaTextIdx && alphaTextIdx < betaHeadingIdx);
  assert.ok(betaHeadingIdx < betaTextIdx);
});

test("QuarantineRecoveryDrawer renders grouped active retryable and 404 sections with batch and per-row controls", () => {
  const html = renderToStaticMarkup(
    React.createElement(QuarantineRecoveryDrawer, {
      open: true,
      onClose: () => {},
      activeRetryableItems: [
        makeQuarantined({
          classroomId: "cls-active",
          id: "seg-1",
          offset_ms: 46000,
          status: 422,
          reason: "网络超时，等待重试",
          english: "The goal is not to memorize the training data, but to generalize.",
        }),
      ],
      backgroundRetryableItems: [],
      orphaned404Items: [
        makeQuarantined({
          classroomId: "cls-deleted",
          id: "seg-2",
          offset_ms: 14000,
          status: 404,
          reason: "Classroom deleted",
          english: "Gradient descent iteratively adjusts parameters.",
        }),
        makeQuarantined({
          classroomId: "cls-deleted",
          id: "seg-3",
          offset_ms: 31000,
          status: 404,
          reason: "Classroom deleted",
          english: "Overfitting occurs when a model captures noise.",
        }),
      ],
      onExportActiveClassroom: () => {},
      onRetryActiveGroup: () => {},
      onExportBackgroundRetryable: () => {},
      onRetryBackgroundGroup: () => {},
      onExportOrphaned404: () => {},
      onDismissOrphaned404: () => {},
      onRetryItem: () => {},
      onDismissItem: () => {},
    }),
  );

  assert.match(html, /异常分段管理/);
  assert.match(html, /当前课堂 · 1 段可重试/);
  assert.match(html, /导出备份/);
  assert.match(html, /全部重试/);
  assert.match(html, /00:46/);
  assert.match(html, /网络超时，等待重试/);
  assert.match(html, /The goal is not to memorize the training data/);

  assert.match(html, /已删除或回收站课堂 \(404\) · 2 段/);
  assert.match(html, /导出全部备份/);
  assert.match(html, /全部移除/);
  assert.match(html, /00:14/);
  assert.match(html, /00:31/);
  assert.match(html, /对应课堂已移入回收站，可在课堂记录中恢复后重试/);
  assert.match(html, /重试同步/);
  assert.match(html, /移除/);
  // Confirmation bar is NOT visible before clicking 全部移除
  assert.doesNotMatch(html, /确认全部移除/);
});

test("app/page.tsx replaces stacked dead-letter-panel and duplicate sync-bar exports with recovery drawer", async () => {
  const [pageSource, cssSource] = await Promise.all([
    readFile(new URL("../app/page.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/globals.css", import.meta.url), "utf8"),
  ]);

  assert.doesNotMatch(pageSource, /className="dead-letter-panel"/);
  assert.doesNotMatch(cssSource, /\.dead-letter-panel\s*\{/);
  assert.match(pageSource, /c\.syncScope\.hasRetryableWork/);
  assert.match(pageSource, /管理异常分段/);
  assert.match(pageSource, /blockingUnsaved = c\.blockingUnsaved/);
  assert.match(
    pageSource,
    /onExportActiveClassroom=\{\(\) => void c\.exportClassroom\(\)\}/,
  );
  assert.doesNotMatch(
    pageSource,
    /onExportActiveClassroom=\{c\.exportClassroom\}/,
  );
});

test("isCompleteBackupForPending rejects partial copies, missing revisions, and outdated segment text", () => {
  const pending = [
    {
      segment: {
        id: "seg-1",
        offset_ms: 1000,
        english: "Updated v2",
        chinese: "更新版本2",
      },
    },
  ];

  assert.equal(
    isCompleteBackupForPending(
      { data: { segments: [pending[0].segment], nextCursor: null }, options: { partial: true } },
      pending,
    ),
    false,
    "partial option must not qualify as complete backup",
  );
  assert.equal(
    isCompleteBackupForPending(
      { data: { segments: [pending[0].segment], nextCursor: 2 } },
      pending,
    ),
    false,
    "non-null nextCursor must not qualify as complete backup",
  );
  assert.equal(
    isCompleteBackupForPending(
      {
        data: {
          segments: [{ id: "seg-1", offset_ms: 1000, english: "Stale v1", chinese: "" }],
          nextCursor: null,
        },
      },
      pending,
    ),
    false,
    "outdated segment text must not qualify as complete backup",
  );
  assert.equal(
    isCompleteBackupForPending(
      { data: { segments: [pending[0].segment], nextCursor: null }, options: { stale: true } },
      pending,
    ),
    true,
    "full local snapshot containing the exact pending revision qualifies as complete backup",
  );
});
