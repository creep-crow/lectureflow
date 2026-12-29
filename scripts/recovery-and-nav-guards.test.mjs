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

const abortableSleepUrl = asModule(await compileTs("../lib/abortable-sleep.ts"));
const typesUrl = asModule(await compileTs("../lib/classroom-types.ts"));
const pollingUrl = asModule(await compileTs("../lib/classroom-polling.ts"));
const semanticUrl = asModule(await compileTs("../lib/semantic-translation.ts"));
const clientUrl = asModule(
  await compileTs("../lib/classroom-client.ts", [
    ['from "./abortable-sleep"', `from ${JSON.stringify(abortableSleepUrl)}`],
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

const recordsShellUrl = asModule(
  await compileTs(
    "../components/records-shell.tsx",
    [
      ['"next/navigation"', JSON.stringify(nextNavStubUrl)],
      ['"@/components/classroom-link"', JSON.stringify(classroomLinkUrl)],
      ['"@/components/app-shell"', JSON.stringify(appShellUrl)],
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
const { RecordsShell } = await import(recordsShellUrl);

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

test("RecordsShell locks brand and navigation links while navigationLocked is true", () => {
  const reason = "正在导入音视频，请等待完成或取消后再离开当前页面。";
  const lockedHtml = renderToStaticMarkup(
    React.createElement(
      RecordsShell,
      {
        navigationLocked: true,
        navigationLockedReason: reason,
        onBeforeNavigate: () => false,
        onLockedNavigate: () => {},
      },
      React.createElement("div", null, "records"),
    ),
  );
  assert.match(
    lockedHtml,
    /<a[^>]*class="brand is-locked"[^>]*aria-disabled="true"/,
  );
  assert.match(
    lockedHtml,
    /<a[^>]*href="\/"[^>]*class="is-locked"[^>]*aria-disabled="true"/,
  );
  assert.match(
    lockedHtml,
    /<a[^>]*href="\/records"[^>]*class="is-locked"[^>]*aria-disabled="true"/,
  );
  assert.match(lockedHtml, new RegExp(reason));

  const unlockedHtml = renderToStaticMarkup(
    React.createElement(
      RecordsShell,
      {
        navigationLocked: false,
      },
      React.createElement("div", null, "records"),
    ),
  );
  assert.doesNotMatch(unlockedHtml, /aria-disabled="true"/);
  assert.doesNotMatch(unlockedHtml, /is-locked/);
});

test("RecordsPage and ImportMediaDialog wire beforeunload, navigation lock, unmount abort, and mounted guards", async () => {
  const [recordsSrc, dialogSrc] = await Promise.all([
    readFile(new URL("../app/records/page.tsx", import.meta.url), "utf8"),
    readFile(
      new URL("../components/import-media-dialog.tsx", import.meta.url),
      "utf8",
    ),
  ]);

  // RecordsPage tracks importing state/ref, mountedRef, and lastImportSignalRef
  assert.match(recordsSrc, /const importingRef = useRef\(false\);/);
  assert.match(recordsSrc, /const mountedRef = useRef\(true\);/);
  assert.match(recordsSrc, /const \[importing, setImporting\] = useState\(false\);/);

  // RecordsPage registers beforeunload guard on importingRef.current
  assert.match(recordsSrc, /window\.addEventListener\("beforeunload", unload\)/);
  assert.match(recordsSrc, /if \(importingRef\.current\)\s*\{\s*e\.preventDefault\(\);\s*e\.returnValue = "";/);

  // RecordsPage aborts active import on unmount and resets mountedRef on mount (Strict Mode safe)
  assert.match(
    recordsSrc,
    /mountedRef\.current = true;[\s\S]*return \(\) => \{[\s\S]*mountedRef\.current = false;[\s\S]*importAbortRef\.current\?\.abort\(\);/,
  );

  // RecordsPage passes navigation lock props to RecordsShell
  assert.match(recordsSrc, /<RecordsShell[\s\S]*onBeforeNavigate=\{beforeNavigate\}/);
  assert.match(recordsSrc, /<RecordsShell[\s\S]*navigationLocked=\{importing\}/);
  assert.match(recordsSrc, /<RecordsShell[\s\S]*navigationLockedReason=/);
  assert.match(recordsSrc, /<RecordsShell[\s\S]*onLockedNavigate=/);

  // RecordsPage clears active import refs/state only when importAbortRef.current === abort
  assert.match(
    recordsSrc,
    /if \(importAbortRef\.current === abort\)\s*\{\s*importAbortRef\.current = null;\s*importingRef\.current = false;/,
  );

  // RecordsPage guards cancelled reload() and onCompleted router.push against unmount / abort
  assert.match(
    recordsSrc,
    /if \(result\.cancelled && result\.classroomId && mountedRef\.current\)/,
  );
  assert.match(
    recordsSrc,
    /onCompleted=\{\(result\) => \{\s*if \(\s*!mountedRef\.current \|\|\s*result\.cancelled \|\|\s*lastImportSignalRef\.current\?\.aborted\s*\)/,
  );

  // ImportMediaDialog guards async progress, completion, and catch handlers with mountedRef
  assert.match(dialogSrc, /const mountedRef = useRef\(true\);/);
  assert.match(
    dialogSrc,
    /mountedRef\.current = true;[\s\S]*return \(\) => \{\s*mountedRef\.current = false;\s*\};/,
  );
  const mountedGuards = dialogSrc.match(/if \(!mountedRef\.current\) return;/g) || [];
  assert.ok(
    mountedGuards.length >= 3,
    `Expected mountedRef guards in onProgress, after await onRunImport, and catch; found ${mountedGuards.length}`,
  );
});

async function loadRecordsMediaImportForGuardTest() {
  const micUrl = asModule(await compileTs("../lib/mic-capture.ts"));
  const retryAfterUrl = asModule(await compileTs("../lib/retry-after.ts"));
  const chunksUrl = asModule(
    await compileTs("../lib/gemini-chunks.ts", [
      ['from "./abortable-sleep"', `from ${JSON.stringify(abortableSleepUrl)}`],
      ['from "./classroom-types"', `from ${JSON.stringify(typesUrl)}`],
      ['from "./mic-capture"', `from ${JSON.stringify(micUrl)}`],
      ['from "./retry-after"', `from ${JSON.stringify(retryAfterUrl)}`],
    ]),
  );
  const translationStreamUrl = asModule(
    await compileTs("../lib/translation-stream.ts"),
  );
  const zodUrl = import.meta.resolve("zod");
  const translationConfigUrl = asModule(
    await compileTs("../lib/translation-config.ts", [
      ['from "zod"', `from ${JSON.stringify(zodUrl)}`],
    ]),
  );
  const prefsUrl = asModule(
    await compileTs("../lib/connection-preferences.ts", [
      ['from "./translation-config"', `from ${JSON.stringify(translationConfigUrl)}`],
    ]),
  );
  const streamingClientUrl = asModule(
    await compileTs("../lib/streaming-client.ts", [
      ['from "./classroom-client"', `from ${JSON.stringify(clientUrl)}`],
      ['from "./connection-preferences"', `from ${JSON.stringify(prefsUrl)}`],
      ['from "./translation-stream"', `from ${JSON.stringify(translationStreamUrl)}`],
    ]),
  );
  const translationClientUrl = asModule(
    await compileTs("../lib/translation-client.ts", [
      ['from "./classroom-client"', `from ${JSON.stringify(clientUrl)}`],
      ['from "./retry-after"', `from ${JSON.stringify(retryAfterUrl)}`],
      ['from "./streaming-client"', `from ${JSON.stringify(streamingClientUrl)}`],
      ['from "./translation-stream"', `from ${JSON.stringify(translationStreamUrl)}`],
    ]),
  );
  const keyPoolUrl = asModule(
    await compileTs("../lib/translation-key-pool.ts", [
      ['from "./retry-after"', `from ${JSON.stringify(retryAfterUrl)}`],
    ]),
  );
  const saveQueueUrl = asModule(await compileTs("../lib/save-queue.ts"));
  const idbHelpersUrl = asModule(await compileTs("../lib/idb-helpers.ts"));
  const segmentJournalUrl = asModule(
    await compileTs("../lib/segment-journal.ts", [
      ['from "./idb-helpers"', `from ${JSON.stringify(idbHelpersUrl)}`],
      ['from "./semantic-translation"', `from ${JSON.stringify(semanticUrl)}`],
    ]),
  );
  const segmentSyncUrl = asModule(await compileTs("../lib/segment-sync.ts"));
  const fastTranslationUrl = asModule(
    await compileTs("../lib/fast-translation.ts", [
      ['from "./retry-after"', `from ${JSON.stringify(retryAfterUrl)}`],
      ['from "./semantic-translation"', `from ${JSON.stringify(semanticUrl)}`],
    ]),
  );
  const streamProcessorUrl = asModule(
    await compileTs("../lib/media-stream-processor.ts", [
      ['from "./gemini-chunks"', `from ${JSON.stringify(chunksUrl)}`],
    ]),
  );
  const demuxerUrl = asModule(await compileTs("../lib/media-demuxer.ts"));
  const decodeEngineUrl = asModule(
    await compileTs("../lib/media-decode-engine.ts", [
      ['from "./media-demuxer"', `from ${JSON.stringify(demuxerUrl)}`],
      ['from "./media-stream-processor"', `from ${JSON.stringify(streamProcessorUrl)}`],
    ]),
  );
  const mediaImportUrl = asModule(
    await compileTs("../lib/media-import.ts", [
      ['from "./abortable-sleep"', `from ${JSON.stringify(abortableSleepUrl)}`],
      ['from "./classroom-client"', `from ${JSON.stringify(clientUrl)}`],
      ['from "./classroom-types"', `from ${JSON.stringify(typesUrl)}`],
      ['from "./gemini-chunks"', `from ${JSON.stringify(chunksUrl)}`],
      ['from "./media-decode-engine"', `from ${JSON.stringify(decodeEngineUrl)}`],
      ['from "./media-demuxer"', `from ${JSON.stringify(demuxerUrl)}`],
      ['from "./media-stream-processor"', `from ${JSON.stringify(streamProcessorUrl)}`],
      ['from "./mic-capture"', `from ${JSON.stringify(micUrl)}`],
      ['from "./retry-after"', `from ${JSON.stringify(retryAfterUrl)}`],
    ]),
  );
  const audioStoreStubUrl = asModule(`
    export function getClassroomAudioStore() {
      return {
        async saveMediaBlob() { return { ok: true, totalBytes: 0 }; },
        async updateSessionDuration() {},
      };
    }
  `);
  const translationRequestUrl = asModule(
    await compileTs("../lib/translation-request.ts", [
      ['from "./translation-client"', `from ${JSON.stringify(translationClientUrl)}`],
      ['from "./translation-config"', `from ${JSON.stringify(translationConfigUrl)}`],
    ]),
  );
  const recordsImportUrl = asModule(
    await compileTs("../lib/records-media-import.ts", [
      ['from "@/lib/audio-store"', `from ${JSON.stringify(audioStoreStubUrl)}`],
      ['from "@/lib/abortable-sleep"', `from ${JSON.stringify(abortableSleepUrl)}`],
      ['from "@/lib/classroom-client"', `from ${JSON.stringify(clientUrl)}`],
      ['from "@/lib/connection-preferences"', `from ${JSON.stringify(prefsUrl)}`],
      ['from "@/lib/fast-translation"', `from ${JSON.stringify(fastTranslationUrl)}`],
      ['from "@/lib/media-import"', `from ${JSON.stringify(mediaImportUrl)}`],
      ['from "@/lib/mic-capture"', `from ${JSON.stringify(micUrl)}`],
      ['from "@/lib/save-queue"', `from ${JSON.stringify(saveQueueUrl)}`],
      ['from "@/lib/segment-journal"', `from ${JSON.stringify(segmentJournalUrl)}`],
      ['from "@/lib/segment-sync"', `from ${JSON.stringify(segmentSyncUrl)}`],
      ['from "@/lib/semantic-translation"', `from ${JSON.stringify(semanticUrl)}`],
      ['from "@/lib/translation-key-pool"', `from ${JSON.stringify(keyPoolUrl)}`],
      ['from "@/lib/translation-request"', `from ${JSON.stringify(translationRequestUrl)}`],
    ]),
  );
  return import(recordsImportUrl);
}

test("Records import lifecycle: beforeunload blocks during import, unmount abort stops post-unmount API/journal writes and suppresses router.push", async () => {
  const { runRecordsMediaImport } = await loadRecordsMediaImportForGuardTest();

  const origFetch = globalThis.fetch;
  const origAudioContext = globalThis.AudioContext;
  const origOfflineAudioContext = globalThis.OfflineAudioContext;

  let unmounted = false;
  let importing = false;
  let activeAbort = null;
  let lastSignal = null;
  const postUnmountApiCalls = [];
  const postUnmountJournalWrites = [];
  const routerPushCalls = [];
  const reloadCalls = [];
  const progressAfterUnmount = [];

  // Simulate RecordsPage beforeunload handler
  const dispatchBeforeUnload = () => {
    let prevented = false;
    const event = {
      returnValue: undefined,
      preventDefault() {
        prevented = true;
      },
    };
    if (importing) {
      event.preventDefault();
      event.returnValue = "";
    }
    return { prevented, returnValue: event.returnValue };
  };

  // Before import starts, beforeunload must not block
  assert.deepEqual(dispatchBeforeUnload(), {
    prevented: false,
    returnValue: undefined,
  });

  // 2-chunk audio (50s -> 2 chunks at 45s/chunk)
  const durationSeconds = 50;
  class MockAudioContext {
    async decodeAudioData() {
      return {
        duration: durationSeconds,
        length: Math.round(durationSeconds * 48000),
        sampleRate: 48000,
      };
    }
    async close() {}
  }
  class MockOfflineAudioContext {
    constructor(_channels, length) {
      this.length = length;
      this.destination = {};
    }
    createBufferSource() {
      return { buffer: null, connect() {}, start() {} };
    }
    async startRendering() {
      return { getChannelData: () => new Float32Array(this.length) };
    }
  }
  globalThis.AudioContext = MockAudioContext;
  globalThis.OfflineAudioContext = MockOfflineAudioContext;

  let resolveTranscribeGate;
  const transcribeStarted = new Promise((resolve) => {
    resolveTranscribeGate = resolve;
  });

  globalThis.fetch = async (url, init = {}) => {
    const path = String(url);
    if (unmounted) {
      postUnmountApiCalls.push(path);
    }
    if (path === "/api/classrooms") {
      return new Response(
        JSON.stringify({ id: "cls-unmount-1", title: "Lecture" }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (path === "/api/gemini/transcribe") {
      resolveTranscribeGate();
      return await new Promise((resolve, reject) => {
        const signal = init.signal;
        if (signal?.aborted) {
          reject(new DOMException("Aborted", "AbortError"));
          return;
        }
        const onAbort = () => reject(new DOMException("Aborted", "AbortError"));
        signal?.addEventListener("abort", onAbort, { once: true });
        // Would resolve later if not aborted
        setTimeout(() => {
          signal?.removeEventListener("abort", onAbort);
          resolve(
            new Response(
              JSON.stringify({ text: "This should never be processed after unmount." }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            ),
          );
        }, 50);
      });
    }
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };

  const fakeJournal = {
    async isDurable() {
      return true;
    },
    async putPending() {
      if (unmounted) postUnmountJournalWrites.push("putPending");
    },
    async ackPending() {
      if (unmounted) postUnmountJournalWrites.push("ackPending");
    },
    close() {},
  };

  const fakeFile = {
    name: "lecture.mp3",
    size: 4096,
    type: "audio/mpeg",
    async arrayBuffer() {
      return new Uint8Array([1, 2, 3, 4]).buffer;
    },
  };

  try {
    const abort = new AbortController();
    activeAbort = abort;
    lastSignal = abort.signal;
    importing = true;

    // During active import, beforeunload must block
    assert.deepEqual(dispatchBeforeUnload(), {
      prevented: true,
      returnValue: "",
    });

    const runPromise = (async () => {
      try {
        const result = await runRecordsMediaImport({
          file: fakeFile,
          title: "Lecture",
          settings: {
            geminiKey: "test-key",
            deepseekKey: "",
            chunkModel: "gemini-2.5-flash",
            translationKeys: "",
            translationModel: "deepseek-chat",
            translationUrl: "",
            translationProtocol: "openai",
            translationStream: false,
            translationConcurrency: 1,
            translationThinking: "off",
            translationThinkingControl: "auto",
          },
          signal: abort.signal,
          journal: fakeJournal,
          onProgress: (ev) => {
            if (unmounted) {
              // ImportMediaDialog checks mountedRef.current before calling setProgress
              return;
            }
            progressAfterUnmount.push(ev.phase);
          },
        });
        if (result.cancelled && result.classroomId && !unmounted) {
          reloadCalls.push("cancelled-reload");
        }
        return result;
      } finally {
        if (activeAbort === abort) {
          activeAbort = null;
          importing = false;
        }
      }
    })();

    // Wait until transcribe is in-flight, then simulate RecordsPage + ImportMediaDialog unmount
    await transcribeStarted;
    unmounted = true;
    importing = false;
    activeAbort?.abort();
    activeAbort = null;

    const result = await runPromise;
    assert.equal(result.cancelled, true);

    // Simulate guarded onCompleted callback from RecordsPage
    const onCompleted = (res) => {
      if (unmounted || res.cancelled || lastSignal?.aborted) {
        return;
      }
      reloadCalls.push("completed-reload");
      if (res.phase === "completed" && res.classroomId) {
        routerPushCalls.push(`/?classroom=${encodeURIComponent(res.classroomId)}`);
      }
    };
    onCompleted(result);
    // Even if a stale completed result somehow arrived after unmount, router.push is still suppressed
    onCompleted({ ...result, cancelled: false, phase: "completed" });

    // Wait past the mock timer window to confirm no stray background calls fire
    await new Promise((r) => setTimeout(r, 80));

    assert.deepEqual(postUnmountApiCalls, []);
    assert.deepEqual(postUnmountJournalWrites, []);
    assert.deepEqual(routerPushCalls, []);
    assert.deepEqual(reloadCalls, []);
    assert.deepEqual(dispatchBeforeUnload(), {
      prevented: false,
      returnValue: undefined,
    });
  } finally {
    globalThis.fetch = origFetch;
    globalThis.AudioContext = origAudioContext;
    globalThis.OfflineAudioContext = origOfflineAudioContext;
  }
});

test("ImportMediaDialog renders translation key warning, hides unavailable append toggle on records, and wires mid-run error recovery", async () => {
  const dialogStubUrl = asModule(`
    import React from ${JSON.stringify(reactUrl)};
    export function Dialog({ open, children }) {
      return open ? React.createElement("div", { "data-dialog": "open" }, children) : null;
    }
    export function DialogContent({ children, className }) {
      return React.createElement("div", { className }, children);
    }
    export function DialogTitle({ children, className }) {
      return React.createElement("h2", { className }, children);
    }
    export function DialogDescription({ children, className }) {
      return React.createElement("p", { className }, children);
    }
  `);
  const mediaImportStubUrl = asModule(`
    export const IMPORT_CHUNK_SECONDS = 30;
    export const MAX_IMPORT_DURATION_SECONDS = 14400;
    export const MAX_IMPORT_FILE_BYTES = 200 * 1024 * 1024;
    export const MEDIA_FILE_ACCEPT = "audio/*,video/*";
    export function deriveClassroomTitle(name) { return name; }
    export function formatFileSize(bytes) { return bytes + " B"; }
    export function formatMediaDuration(sec) { return sec + "s"; }
    export function isAbortError(err) { return err?.name === "AbortError"; }
    export function validateMediaFile() { return { ok: true, kind: "audio" }; }
  `);
  const importDialogUrl = asModule(
    await compileTs(
      "../components/import-media-dialog.tsx",
      [
        ['"@/components/ui/dialog"', JSON.stringify(dialogStubUrl)],
        ['"@/lib/classroom-types"', JSON.stringify(typesUrl)],
        ['"@/lib/classroom-client"', JSON.stringify(clientUrl)],
        ['"@/lib/media-import"', JSON.stringify(mediaImportStubUrl)],
      ],
      true,
    ),
  );
  const { ImportMediaDialog } = await import(importDialogUrl);

  // 1. Records page modal (canAppendCurrent=false, no disabled reason) hides append toggle
  // and shows missing translation key banner + settings shortcut
  const recordsHtml = renderToStaticMarkup(
    React.createElement(ImportMediaDialog, {
      open: true,
      onOpenChange: () => {},
      canAppendCurrent: false,
      missingConnectionKeys: { gemini: false, translation: true },
      onOpenSettings: () => {},
      onRunImport: async () => ({
        classroomId: "cls-1",
        phase: "completed",
        savedSegments: 1,
        queuedSegments: 0,
        failedTranslations: 0,
        transcribedSegments: 1,
        cancelled: false,
      }),
      onCancelImport: () => {},
    }),
  );
  assert.match(recordsHtml, /尚未配置翻译 API Key/);
  assert.match(recordsHtml, /打开连接设置/);
  assert.match(recordsHtml, /import-destination-badge/);
  assert.match(recordsHtml, />新建课堂<\/span>/);
  assert.doesNotMatch(recordsHtml, /追加到当前课堂/);
  assert.doesNotMatch(recordsHtml, /import-segment-control/);

  // 2. Home page modal with appendCurrentDisabledReason retains the two-button toggle
  const homeHtml = renderToStaticMarkup(
    React.createElement(ImportMediaDialog, {
      open: true,
      onOpenChange: () => {},
      canAppendCurrent: false,
      appendCurrentDisabledReason: "当前页面没有可追加的活跃课堂",
      missingConnectionKeys: { gemini: true, translation: true },
      onOpenSettings: () => {},
      onRunImport: async () => ({
        classroomId: "cls-1",
        phase: "completed",
        savedSegments: 1,
        queuedSegments: 0,
        failedTranslations: 0,
        transcribedSegments: 1,
        cancelled: false,
      }),
      onCancelImport: () => {},
    }),
  );
  assert.match(homeHtml, /尚未配置 Gemini API Key 和翻译 API Key/);
  assert.match(homeHtml, /import-segment-control/);
  assert.match(homeHtml, /追加到当前课堂/);

  // 3. Verify page callers and ImportMediaDialog source wiring for preflight, cancelling, and error reload
  const [homeSrc, recordsSrc, dialogSrc] = await Promise.all([
    readFile(new URL("../app/page.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/records/page.tsx", import.meta.url), "utf8"),
    readFile(
      new URL("../components/import-media-dialog.tsx", import.meta.url),
      "utf8",
    ),
  ]);
  assert.match(homeSrc, /resolveMissingConnectionKeys/);
  assert.match(homeSrc, /missingConnectionKeys=\{importMissingKeys\}/);
  assert.doesNotMatch(homeSrc, /missingGeminiKey=/);
  assert.match(recordsSrc, /resolveMissingConnectionKeys/);
  assert.match(recordsSrc, /missingConnectionKeys=\{resolveMissingConnectionKeys\(/);
  assert.doesNotMatch(recordsSrc, /missingGeminiKey=/);
  assert.match(
    recordsSrc,
    /catch \(err\) \{\s*if \(createdClassroomId && mountedRef\.current\) \{\s*reload\(\);\s*\}\s*throw err;\s*\}/,
  );
  assert.match(dialogSrc, /const \[isCancelling, setIsCancelling\] = useState\(false\);/);
  assert.match(dialogSrc, /正在取消并清理…/);
  assert.match(dialogSrc, /重新导入（新建课堂）/);
  assert.match(dialogSrc, /查看已保留内容/);
});
