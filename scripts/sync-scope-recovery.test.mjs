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
const navGuardUrl = asModule(await compileTs("../lib/navigation-guard.ts"));
const syncScopeUrl = asModule(await compileTs("../lib/sync-scope.ts"));
const drawerUrl = asModule(
  await compileTs(
    "../components/quarantine-recovery-drawer.tsx",
    [['"@/lib/classroom-types"', JSON.stringify(typesUrl)]],
    true,
  ),
);

const { summarizeWorkspaceSyncScope } = await import(syncScopeUrl);
const { guardClassroomLeave } = await import(navGuardUrl);
const { QuarantineRecoveryDrawer } = await import(drawerUrl);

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

test("summarizeWorkspaceSyncScope blocks navigation only when active classroom has unpaused saves", () => {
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

  const activePaused = summarizeWorkspaceSyncScope({
    activeClassroomId: "cls-active",
    unsavedByClassroom: { "cls-active": 2, "cls-bg": 1 },
    pausedClassrooms: ["cls-active", "cls-bg"],
    quarantined: [],
  });
  assert.equal(activePaused.blockingUnsaved, 0);
  assert.equal(activePaused.syncPaused, true);
  assert.equal(activePaused.activeSyncPaused, true);
  assert.equal(activePaused.pausedClassroomCount, 2);
  assert.equal(activePaused.backgroundPausedCount, 1);
  assert.equal(
    activePaused.pendingSyncLabel,
    "3 段待保存（当前及 1 个后台课堂已暂停）",
  );
  assert.equal(activePaused.primaryRetryLabel, "恢复全部同步");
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
});
