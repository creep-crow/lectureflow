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
  if (isTsx) {
    source = source.replace(/^"use client";\s*/m, "");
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
const pollingUrl = asModule(await compileTs("../lib/classroom-polling.ts"));
const semanticUrl = asModule(await compileTs("../lib/semantic-translation.ts"));
const clientUrl = asModule(
  await compileTs("../lib/classroom-client.ts", [
    ['from "./classroom-types"', `from ${JSON.stringify(typesUrl)}`],
    ['from "./classroom-polling"', `from ${JSON.stringify(pollingUrl)}`],
    ['from "./semantic-translation"', `from ${JSON.stringify(semanticUrl)}`],
  ]),
);
const exportRecoveryUrl = asModule(
  await compileTs("../lib/export-recovery.ts", [
    ['from "./classroom-client"', `from ${JSON.stringify(clientUrl)}`],
  ]),
);
const navGuardUrl = asModule(await compileTs("../lib/navigation-guard.ts"));

const recoveryBannerUrl = asModule(
  await compileTs(
    "../components/recovery-banner.tsx",
    [
      ['"@/lib/classroom-client"', JSON.stringify(clientUrl)],
      ['"@/lib/navigation-guard"', JSON.stringify(navGuardUrl)],
    ],
    true,
  ),
);

const classroomLinkUrl = asModule(
  await compileTs(
    "../components/classroom-link.tsx",
    [['"@/lib/navigation-guard"', JSON.stringify(navGuardUrl)]],
    true,
  ),
);

const nextNavStubUrl = asModule(`
  export function usePathname() { return "/"; }
`);

const appShellUrl = asModule(
  await compileTs(
    "../components/app-shell.tsx",
    [
      ['"next/navigation"', JSON.stringify(nextNavStubUrl)],
      ['"@/components/classroom-link"', JSON.stringify(classroomLinkUrl)],
      ['"@/lib/navigation-guard"', JSON.stringify(navGuardUrl)],
    ],
    true,
  ),
);

const {
  api,
  ApiError,
  toRecoveryError,
  isAuthRecoveryError,
} = await import(clientUrl);
const { ClassroomExportController } = await import(exportRecoveryUrl);
const { guardClassroomLeave } = await import(navGuardUrl);
const { RecoveryBanner } = await import(recoveryBannerUrl);
const { default: ClassroomLink, NavigationGuardProvider } =
  await import(classroomLinkUrl);
const { AppShell } = await import(appShellUrl);

test("api() preserves HTTP status and structured error code on ApiError", async () => {
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(
      JSON.stringify({
        error: "请先打开本地课堂。",
        code: "LOCAL_SESSION_EXPIRED",
      }),
      { status: 401, headers: { "Content-Type": "application/json" } },
    );
  try {
    let caught;
    try {
      await api("/api/classrooms");
    } catch (e) {
      caught = e;
    }
    assert.ok(caught instanceof ApiError);
    assert.equal(caught.status, 401);
    assert.equal(caught.code, "LOCAL_SESSION_EXPIRED");
    assert.equal(caught.message, "请先打开本地课堂。");

    const recovery = toRecoveryError(caught);
    assert.deepEqual(recovery, {
      message: "请先打开本地课堂。",
      status: 401,
      code: "LOCAL_SESSION_EXPIRED",
    });
    assert.equal(isAuthRecoveryError(recovery), true);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("isAuthRecoveryError relies on typed status/code rather than localized Chinese substrings", () => {
  // 401 without Chinese login substring -> auth error
  assert.equal(
    isAuthRecoveryError({ message: "请先打开本地课堂。", status: 401 }),
    true,
  );
  // Auth error code even without status -> auth error
  assert.equal(
    isAuthRecoveryError({
      message: "Session expired",
      code: "LOCAL_SESSION_EXPIRED",
    }),
    true,
  );
  // 500 or plain string containing "登录" -> NOT an auth error
  assert.equal(
    isAuthRecoveryError({ message: "登录服务内部错误", status: 500 }),
    false,
  );
  assert.equal(isAuthRecoveryError({ message: "请先登录" }), false);
  assert.equal(isAuthRecoveryError(null), false);
});

test("RecoveryBanner renders reconnect link on typed auth errors, retry button, and dismiss button", () => {
  const authHtml = renderToStaticMarkup(
    React.createElement(RecoveryBanner, {
      error: {
        message: "请先打开本地课堂。",
        status: 401,
        code: "LOCAL_SESSION_EXPIRED",
      },
      reconnectHref: "/signin-with-chatgpt?return_to=%2Frecords",
      retryLabel: "重试加载",
      onRetry: () => {},
      onDismiss: () => {},
    }),
  );
  assert.match(authHtml, /role="alert"/);
  assert.match(authHtml, /请先打开本地课堂。/);
  assert.match(
    authHtml,
    /<a[^>]*href="\/signin-with-chatgpt\?return_to=%2Frecords"[^>]*>重新连接本地课堂<\/a>/,
  );
  assert.match(authHtml, />重试加载<\/button>/);
  assert.match(authHtml, /aria-label="关闭提示"/);

  // Non-auth error containing "登录" must NOT render reconnect link
  const nonAuthHtml = renderToStaticMarkup(
    React.createElement(RecoveryBanner, {
      error: { message: "登录接口超时", status: 504 },
      reconnectHref: "/signin-with-chatgpt?return_to=%2F",
      onDismiss: () => {},
    }),
  );
  assert.doesNotMatch(nonAuthHtml, /signin-with-chatgpt/);
  assert.match(nonAuthHtml, /aria-label="关闭提示"/);

  // Secondary action button + disabled states for export failure recovery
  const exportHtml = renderToStaticMarkup(
    React.createElement(RecoveryBanner, {
      error: {
        message: "同步最新课堂数据失败，尚未导出文件。",
        status: 504,
      },
      retryLabel: "重试导出",
      retryDisabled: true,
      onRetry: () => {},
      secondaryLabel: "仍导出本地快照",
      secondaryDisabled: true,
      onSecondaryAction: () => {},
      onDismiss: () => {},
    }),
  );
  assert.match(exportHtml, />重试导出<\/button>/);
  assert.match(exportHtml, />仍导出本地快照<\/button>/);
  assert.match(exportHtml, /recovery-secondary-btn/);
  assert.match(exportHtml, /disabled=""/);
});

test("ClassroomExportController clears stale state on switch and never downloads new classroom with stale:true", async () => {
  let activeClassroomId = "course-a";
  const controller = new ClassroomExportController({
    getActiveClassroomId: () => activeClassroomId,
  });
  controller.setScope("course-a");

  const delivered = [];
  const courseAFallback = {
    data: {
      classroom: { title: "CourseA", notes: "Notes A" },
      segments: [{ id: "seg-a1", offset_ms: 1000, english: "A", chinese: "甲" }],
      analyses: [],
    },
    options: { stale: true },
  };

  // Fail export for CourseA
  const failed = await controller.runExport({
    classroomId: "course-a",
    fallback: courseAFallback,
    refresh: async () => {
      throw new ApiError(504, "Gateway Timeout");
    },
    deliver: (payload) => delivered.push(payload),
  });
  assert.equal(failed, null);
  assert.equal(delivered.length, 0);
  assert.equal(controller.getSnapshot().exporting, false);
  assert.equal(controller.getSnapshot().errorClassroomId, "course-a");
  assert.equal(controller.getSnapshot().canExportLocalSnapshot, true);
  assert.equal(controller.getSnapshot().error?.status, 504);

  // Switch to CourseB (simulating newClassroom("CourseB"))
  activeClassroomId = "course-b";
  controller.setScope("course-b");

  assert.equal(controller.getSnapshot().exporting, false);
  assert.equal(controller.getSnapshot().error, null);
  assert.equal(controller.getSnapshot().errorClassroomId, null);
  assert.equal(controller.getSnapshot().canExportLocalSnapshot, false);

  // Clicking a stale local snapshot or retry callback after switching must be a no-op
  assert.equal(controller.exportLocalSnapshot(), false);
  assert.equal(await controller.retryExport(), null);
  assert.equal(delivered.length, 0);
});

test("ClassroomExportController binds local snapshot download and retry to the originating snapshot", async () => {
  let activeClassroomId = "course-a";
  const controller = new ClassroomExportController({
    getActiveClassroomId: () => activeClassroomId,
  });
  controller.setScope("course-a");

  const delivered = [];
  let refreshCalls = 0;
  let shouldFail = true;
  const courseAFallback = {
    data: {
      classroom: { title: "CourseA", notes: "Originating draft A" },
      segments: [{ id: "seg-a1", offset_ms: 1000, english: "Hello A", chinese: "你好 A" }],
      analyses: [],
    },
    options: { stale: true },
  };

  // Initial attempt fails -> banner shows recovery bound to CourseA
  await controller.runExport({
    classroomId: "course-a",
    fallback: courseAFallback,
    refresh: async () => {
      refreshCalls += 1;
      if (shouldFail) {
        throw new ApiError(503, "Service Unavailable");
      }
      return {
        data: {
          classroom: { title: "CourseA Refreshed", notes: "Originating draft A" },
          segments: [
            { id: "seg-a1", offset_ms: 1000, english: "Hello A", chinese: "你好 A" },
            { id: "seg-a2", offset_ms: 2000, english: "Fresh A", chinese: "最新 A" },
          ],
          analyses: [],
        },
      };
    },
    deliver: (payload) => delivered.push(payload),
  });
  assert.equal(refreshCalls, 1);
  assert.equal(delivered.length, 0);
  assert.equal(controller.getSnapshot().canExportLocalSnapshot, true);

  // Retry while still on CourseA succeeds and delivers originating classroom's fresh export
  shouldFail = false;
  const retried = await controller.retryExport();
  assert.ok(retried);
  assert.equal(refreshCalls, 2);
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].data.classroom.title, "CourseA Refreshed");
  assert.equal(delivered[0].options?.stale, undefined);
  assert.equal(controller.getSnapshot().error, null);

  // Fail again on CourseA, then explicitly export local snapshot -> delivers originating snapshot with stale:true
  shouldFail = true;
  await controller.runExport({
    classroomId: "course-a",
    fallback: courseAFallback,
    refresh: async () => {
      throw new ApiError(504, "Timeout");
    },
    deliver: (payload) => delivered.push(payload),
  });
  assert.equal(controller.exportLocalSnapshot(), true);
  assert.equal(delivered.length, 2);
  assert.equal(delivered[1].data.classroom.title, "CourseA");
  assert.equal(delivered[1].data.classroom.notes, "Originating draft A");
  assert.equal(delivered[1].options?.stale, true);
  assert.equal(controller.getSnapshot().error, null);
  assert.equal(controller.getSnapshot().canExportLocalSnapshot, false);
});

test("ClassroomExportController guards late async completions (resolve and reject) across classroom switches", async () => {
  let activeClassroomId = "course-a";
  const controller = new ClassroomExportController({
    getActiveClassroomId: () => activeClassroomId,
  });
  controller.setScope("course-a");

  const delivered = [];
  let resolveA;
  const pendingA = new Promise((resolve) => {
    resolveA = resolve;
  });

  // Start CourseA export (stays in-flight)
  const runA = controller.runExport({
    classroomId: "course-a",
    fallback: {
      data: { classroom: { title: "CourseA", notes: "" }, segments: [], analyses: [] },
      options: { stale: true },
    },
    refresh: async (isCurrent) => {
      await pendingA;
      if (!isCurrent()) {
        throw new Error("should not mutate stale classroom");
      }
      return {
        data: { classroom: { title: "CourseA Fresh", notes: "" }, segments: [], analyses: [] },
      };
    },
    deliver: (payload) => delivered.push(payload),
  });
  assert.equal(controller.getSnapshot().exporting, true);

  // Switch to CourseB while CourseA export is still in-flight
  activeClassroomId = "course-b";
  controller.setScope("course-b");
  assert.equal(controller.getSnapshot().exporting, false);

  // Start CourseB export while CourseA is still pending
  let resolveB;
  const pendingB = new Promise((resolve) => {
    resolveB = resolve;
  });
  const runB = controller.runExport({
    classroomId: "course-b",
    fallback: {
      data: { classroom: { title: "CourseB", notes: "" }, segments: [], analyses: [] },
      options: { stale: true },
    },
    refresh: async () => {
      await pendingB;
      return {
        data: { classroom: { title: "CourseB Fresh", notes: "" }, segments: [], analyses: [] },
      };
    },
    deliver: (payload) => delivered.push(payload),
  });
  assert.equal(controller.getSnapshot().exporting, true);

  // CourseA finishes late -> must NOT download CourseA, must NOT set error, must NOT clear CourseB exporting!
  resolveA();
  assert.equal(await runA, null);
  assert.equal(delivered.length, 0);
  assert.equal(controller.getSnapshot().exporting, true);
  assert.equal(controller.getSnapshot().error, null);

  // CourseB finishes -> delivers CourseB and clears exporting
  resolveB();
  const resultB = await runB;
  assert.ok(resultB);
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].data.classroom.title, "CourseB Fresh");
  assert.equal(controller.getSnapshot().exporting, false);

  // Late rejection after switching to demo (null scope) must NOT surface an error banner
  let rejectB2;
  const pendingB2 = new Promise((_, reject) => {
    rejectB2 = reject;
  });
  const runB2 = controller.runExport({
    classroomId: "course-b",
    fallback: {
      data: { classroom: { title: "CourseB", notes: "" }, segments: [], analyses: [] },
      options: { stale: true },
    },
    refresh: async () => {
      await pendingB2;
      return {
        data: { classroom: { title: "CourseB", notes: "" }, segments: [], analyses: [] },
      };
    },
    deliver: (payload) => delivered.push(payload),
  });
  activeClassroomId = null;
  controller.setScope(null);
  rejectB2(new ApiError(504, "Late timeout"));
  assert.equal(await runB2, null);
  assert.equal(controller.getSnapshot().error, null);
  assert.equal(controller.getSnapshot().canExportLocalSnapshot, false);
});

test("Shared export state guards live workspace, hook, and detail page with classroom-scoped recovery", async () => {
  const [hookSrc, homeSrc, detailSrc] = await Promise.all([
    readFile(new URL("../hooks/use-classroom.ts", import.meta.url), "utf8"),
    readFile(new URL("../app/page.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/records/[id]/page.tsx", import.meta.url), "utf8"),
  ]);

  assert.match(hookSrc, /new ClassroomExportController\(/);
  assert.match(hookSrc, /exportController\.setScope\(data\.classroom\.id\)/);
  assert.match(hookSrc, /exportController\.setScope\(row\.id\)/);
  assert.match(hookSrc, /exportController\.setScope\(null\)/);
  assert.match(hookSrc, /const retryExport = useCallback\(/);
  assert.match(hookSrc, /const exportLocalSnapshot = useCallback\(/);
  assert.match(hookSrc, /options:\s*\{\s*stale:\s*true\s*\}/);
  assert.doesNotMatch(hookSrc, /catch\s*\{\s*const existingIds/);

  const exportingRefsInHome = homeSrc.match(/c\.exporting/g) || [];
  assert.ok(
    exportingRefsInHome.length >= 10,
    `Expected all live workspace export controls and banner to bind c.exporting; found ${exportingRefsInHome.length}`,
  );
  assert.match(homeSrc, /onRetry=\{\s*exportBannerActive \? \(\) => void c\.retryExport\(\) : undefined/);
  assert.match(homeSrc, /secondaryLabel=\{exportBannerActive \? "仍导出本地快照" : undefined\}/);
  assert.match(homeSrc, /onSecondaryAction=\{\s*exportBannerActive \? \(\) => c\.exportLocalSnapshot\(\) : undefined/);
  assert.match(homeSrc, /<NotesEditor[\s\S]*exporting=\{c\.exporting\}/);

  assert.match(detailSrc, /new ClassroomExportController\(/);
  assert.match(detailSrc, /exportController\.setScope\(id\)/);
  assert.match(detailSrc, /onRetry=\{\s*exportBannerActive\s*\?\s*\(\) => void retryExport\(\)/);
  assert.match(detailSrc, /const exportDisabled = loadingMore \|\| exporting;/);
  assert.match(detailSrc, /<NotesEditor[\s\S]*exporting=\{exportDisabled\}/);
});

test("guardClassroomLeave enforces busy state alongside recording, translationPending, and unsaved", () => {
  const blocked = [];
  const allowed = guardClassroomLeave({
    recording: false,
    busy: true,
    unsaved: 0,
    translationPending: 0,
    hasPendingNotes: () => false,
    flushSaves: async () => true,
    flushNotes: async () => true,
    onBlocked: (msg) => blocked.push(msg),
  });
  assert.equal(allowed, false);
  assert.equal(blocked.length, 1);
  assert.match(blocked[0], /正在加载课堂数据/);
});

test("guardClassroomLeave blocks leaving while summaryGenerating is true", () => {
  const blocked = [];
  let savesFlushed = false;
  let notesFlushed = false;
  const allowed = guardClassroomLeave({
    recording: false,
    busy: false,
    summaryGenerating: true,
    unsaved: 0,
    translationPending: 0,
    hasPendingNotes: () => true,
    flushSaves: async () => {
      savesFlushed = true;
      return true;
    },
    flushNotes: async () => {
      notesFlushed = true;
      return true;
    },
    onBlocked: (msg) => blocked.push(msg),
  });
  assert.equal(allowed, false);
  assert.equal(savesFlushed, false);
  assert.equal(notesFlushed, false);
  assert.equal(blocked.length, 1);
  assert.match(blocked[0], /正在生成课堂总结/);
});

test("NavigationGuardProvider and AppShell mark header links aria-disabled and locked when navigationLocked is true", () => {
  const lockedHtml = renderToStaticMarkup(
    React.createElement(
      AppShell,
      {
        mainClassName: "workspace",
        navigationLocked: true,
        navigationLockedReason: "正在录音，请先停止听讲再离开当前页面。",
        headerContent: React.createElement(
          ClassroomLink,
          { className: "avatar", href: "/signin-with-chatgpt?return_to=/" },
          "L",
        ),
      },
      React.createElement("div", null, "content"),
    ),
  );
  // Both brand link and avatar link carry is-locked, aria-disabled="true", and lock tooltip
  assert.match(
    lockedHtml,
    /<a[^>]*class="brand is-locked"[^>]*aria-disabled="true"/,
  );
  assert.match(
    lockedHtml,
    /<a[^>]*class="avatar is-locked"[^>]*aria-disabled="true"/,
  );
  assert.match(lockedHtml, /brand-lock-icon/);
  assert.match(lockedHtml, /正在录音，请先停止听讲再离开当前页面。/);

  const unlockedHtml = renderToStaticMarkup(
    React.createElement(
      NavigationGuardProvider,
      { locked: false },
      React.createElement(
        ClassroomLink,
        { className: "avatar", href: "/records" },
        "L",
      ),
    ),
  );
  assert.doesNotMatch(unlockedHtml, /aria-disabled="true"/);
  assert.doesNotMatch(unlockedHtml, /is-locked/);
  assert.match(unlockedHtml, /href="\/records"/);
});

test("Routes use typed RecoveryBanner without Chinese substring auth checks and retain modal edits and clear-search", async () => {
  const [localServerSrc, homeSrc, recordsSrc, detailSrc] = await Promise.all([
    readFile(new URL("./local-server.mjs", import.meta.url), "utf8"),
    readFile(new URL("../app/page.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/records/page.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/records/[id]/page.tsx", import.meta.url), "utf8"),
  ]);

  // Requirement 1: local 401 includes structured code
  assert.match(localServerSrc, /code:\s*'LOCAL_SESSION_EXPIRED'/);

  // Requirement 2: no substring checks for "登录" or isAuthErrorMessage in the three routes
  for (const [name, src] of [
    ["app/page.tsx", homeSrc],
    ["app/records/page.tsx", recordsSrc],
    ["app/records/[id]/page.tsx", detailSrc],
  ]) {
    assert.doesNotMatch(
      src,
      /\.includes\(["']登录["']\)/,
      `${name} must not use substring auth detection`,
    );
    assert.doesNotMatch(
      src,
      /isAuthErrorMessage/,
      `${name} must use typed RecoveryBanner instead of isAuthErrorMessage`,
    );
    assert.match(src, /<RecoveryBanner/, `${name} must render RecoveryBanner`);
  }

  // Requirement 4: records modal retains state on dialog mutation failure
  assert.match(recordsSrc, /inDialog:\s*true/);
  assert.match(recordsSrc, /setDialogError\(err\)/);

  // Requirement 5: empty search state renders clear-search button
  assert.match(recordsSrc, /onClick=\{clearSearch\}/);
  assert.match(recordsSrc, /清空搜索/);

  // Requirement 6 & 7: home page enforces busy in guardClassroomLeave and locks AppShell navigation
  assert.match(homeSrc, /busy:\s*c\.busy/);
  assert.match(homeSrc, /navigationLocked=\{locked\}/);
});
