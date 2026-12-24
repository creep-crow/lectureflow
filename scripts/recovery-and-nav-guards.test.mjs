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

test("Shared export state guards live workspace and hook against re-entrancy and silent stale downloads", async () => {
  const [hookSrc, homeSrc, detailSrc] = await Promise.all([
    readFile(new URL("../hooks/use-classroom.ts", import.meta.url), "utf8"),
    readFile(new URL("../app/page.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/records/[id]/page.tsx", import.meta.url), "utf8"),
  ]);

  assert.match(hookSrc, /exportingRef = useRef\(false\)/);
  assert.match(hookSrc, /if \(exportingRef\.current\) return;/);
  assert.match(hookSrc, /function exportLocalSnapshot\(/);
  assert.match(hookSrc, /\{ stale: true \}/);
  assert.match(hookSrc, /const parsed = toRecoveryError\(e\)/);
  assert.doesNotMatch(hookSrc, /catch\s*\{\s*const existingIds/);

  const exportingRefsInHome = homeSrc.match(/c\.exporting/g) || [];
  assert.ok(
    exportingRefsInHome.length >= 10,
    `Expected all live workspace export controls and banner to bind c.exporting; found ${exportingRefsInHome.length}`,
  );
  assert.match(homeSrc, /secondaryLabel=\{exportBannerActive \? "仍导出本地快照" : undefined\}/);
  assert.match(homeSrc, /onSecondaryAction=\{\s*exportBannerActive \? \(\) => c\.exportLocalSnapshot\(\) : undefined/);
  assert.match(homeSrc, /<NotesEditor[\s\S]*exporting=\{c\.exporting\}/);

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
