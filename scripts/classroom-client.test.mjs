import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const asModule = (code) =>
  "data:text/javascript;base64," + Buffer.from(code).toString("base64");

async function compileTs(relativePath) {
  const source = await readFile(new URL(relativePath, import.meta.url), "utf8");
  return ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ES2022,
    },
  }).outputText;
}

const abortableSleepUrl = asModule(await compileTs("../lib/abortable-sleep.ts"));
const typesUrl = asModule(await compileTs("../lib/classroom-types.ts"));
const summaryMarkdownLibUrl = asModule(
  await compileTs("../lib/summary-markdown.ts"),
);
const pollingUrl = asModule(await compileTs("../lib/classroom-polling.ts"));
const semanticUrl = asModule(await compileTs("../lib/semantic-translation.ts"));
const clientCode = (await compileTs("../lib/classroom-client.ts"))
  .replace(
    'from "./abortable-sleep"',
    "from " + JSON.stringify(abortableSleepUrl),
  )
  .replace('from "./classroom-types"', "from " + JSON.stringify(typesUrl))
  .replace('from "./classroom-polling"', "from " + JSON.stringify(pollingUrl))
  .replace(
    'from "./semantic-translation"',
    "from " + JSON.stringify(semanticUrl),
  );
const clientUrl = asModule(clientCode);
const exportRecoveryUrl = asModule(
  (await compileTs("../lib/export-recovery.ts")).replace(
    'from "./classroom-client"',
    "from " + JSON.stringify(clientUrl),
  ),
);
const {
  api,
  readFullClassroom,
  buildClassroomExport,
  formatTranscriptForCopy,
  formatSubtitleTimestamp,
  isCompleteDurableBackupOptions,
  sanitizeExportFilename,
  escapeCsvField,
  escapeHtml,
  escapeVttCueText,
  DEFAULT_CUE_DURATION_MS,
  refreshClassroomIfStale,
  ApiError,
} = await import(clientUrl);

function makeClassroom() {
  return {
    id: "cls-1",
    title: "Algorithms 101",
    notes: "Review notes",
    created_at: "2026-01-01T00:00:00Z",
    revision: 1,
  };
}

function makeSegment(i) {
  return {
    id: `seg-${i}`,
    offset_ms: i * 1000,
    english: `Line ${i}`,
    chinese: `第 ${i} 行`,
  };
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

test("readFullClassroom emits incremental pages and retries transient 5xx and network errors", async () => {
  const origFetch = globalThis.fetch;
  let page1Attempts = 0;
  let page2Attempts = 0;

  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("cursor=0")) {
      return jsonResponse({
        classroom: makeClassroom(),
        analyses: [],
        segments: [makeSegment(0), makeSegment(1)],
        nextCursor: 2,
      });
    }
    if (u.includes("cursor=2")) {
      page1Attempts++;
      if (page1Attempts === 1) {
        return jsonResponse({ error: "Service Unavailable" }, 503);
      }
      return jsonResponse({
        segments: [makeSegment(2), makeSegment(3)],
        nextCursor: 4,
      });
    }
    if (u.includes("cursor=4")) {
      page2Attempts++;
      if (page2Attempts === 1) {
        throw new TypeError("network down");
      }
      return jsonResponse({
        segments: [makeSegment(4)],
        nextCursor: null,
      });
    }
    throw new Error("unexpected url: " + u);
  };

  try {
    const progress = [];
    const result = await readFullClassroom("cls-1", undefined, {
      maxRetries: 2,
      retryBaseDelayMs: 5,
      retryMaxDelayMs: 20,
      onProgress: (partial, info) => {
        progress.push({
          count: partial.segments.length,
          pagesLoaded: info.pagesLoaded,
          complete: info.complete,
        });
      },
    });

    assert.equal(page1Attempts, 2, "expected 1 retry after 503");
    assert.equal(page2Attempts, 2, "expected 1 retry after network failure");
    assert.deepEqual(progress, [
      { count: 2, pagesLoaded: 1, complete: false },
      { count: 4, pagesLoaded: 2, complete: false },
      { count: 5, pagesLoaded: 3, complete: true },
    ]);
    assert.equal(result.segments.length, 5);
    assert.equal(result.nextCursor, null);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("readFullClassroom fails immediately on 4xx and preserves partial progress on unrecoverable error or abort", async () => {
  const origFetch = globalThis.fetch;

  // 1. Non-retryable 401 fails immediately without retries
  let authAttempts = 0;
  globalThis.fetch = async () => {
    authAttempts++;
    return jsonResponse({ error: "请先登录" }, 401);
  };
  try {
    await assert.rejects(
      readFullClassroom("cls-1", undefined, {
        maxRetries: 3,
        retryBaseDelayMs: 5,
      }),
      (err) => err instanceof ApiError && err.status === 401,
    );
    assert.equal(authAttempts, 1, "401 must not be retried");
  } finally {
    globalThis.fetch = origFetch;
  }

  // 2. Unrecoverable 500 on page 2 preserves page 1 progress via onProgress and error.partial
  let page2Attempts = 0;
  globalThis.fetch = async (url) => {
    if (String(url).includes("cursor=0")) {
      return jsonResponse({
        classroom: makeClassroom(),
        analyses: [],
        segments: [makeSegment(0), makeSegment(1)],
        nextCursor: 2,
      });
    }
    page2Attempts++;
    return jsonResponse({ error: "Internal Error" }, 500);
  };
  try {
    const progressSnapshots = [];
    let caught;
    try {
      await readFullClassroom("cls-1", undefined, {
        maxRetries: 2,
        retryBaseDelayMs: 5,
        retryMaxDelayMs: 10,
        onProgress: (partial) => progressSnapshots.push(partial),
      });
    } catch (err) {
      caught = err;
    }
    assert.ok(caught instanceof ApiError);
    assert.equal(caught.status, 500);
    assert.equal(page2Attempts, 3, "initial attempt + 2 retries");
    assert.equal(progressSnapshots.length, 1);
    assert.equal(progressSnapshots[0].segments.length, 2);
    assert.equal(caught.partial?.segments.length, 2);
    assert.equal(caught.partial?.nextCursor, 2);
  } finally {
    globalThis.fetch = origFetch;
  }

  // 3. Abort mid-load preserves partial progress from page 1
  const abort = new AbortController();
  globalThis.fetch = async (url, init) => {
    if (String(url).includes("cursor=0")) {
      return jsonResponse({
        classroom: makeClassroom(),
        analyses: [],
        segments: [makeSegment(0)],
        nextCursor: 1,
      });
    }
    abort.abort();
    if (init?.signal?.aborted) {
      const err = new Error("Aborted");
      err.name = "AbortError";
      throw err;
    }
    return jsonResponse({ segments: [], nextCursor: null });
  };
  try {
    const seen = [];
    let caught;
    try {
      await readFullClassroom("cls-1", abort.signal, {
        maxRetries: 2,
        retryBaseDelayMs: 5,
        onProgress: (partial) => seen.push(partial),
      });
    } catch (err) {
      caught = err;
    }
    assert.equal(caught?.name, "AbortError");
    assert.equal(seen.length, 1);
    assert.equal(seen[0].segments.length, 1);
    assert.equal(caught?.partial?.segments.length, 1);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("api() and readFullClassroom() throw AbortError without retrying when caller aborts during initial fetch or after local 401 refresh", async () => {
  const origFetch = globalThis.fetch;
  const origLocation = globalThis.location;

  globalThis.location = {
    protocol: "http:",
    hostname: "127.0.0.1",
  };

  try {
    // 1. Caller aborts during initial page-2 fetch -> must throw AbortError and never retry.
    const abortInitial = new AbortController();
    let initialPage2Calls = 0;
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes("cursor=0")) {
        return jsonResponse({
          classroom: makeClassroom(),
          analyses: [],
          segments: [makeSegment(0)],
          nextCursor: 1,
        });
      }
      initialPage2Calls++;
      abortInitial.abort();
      throw new TypeError("fetch aborted");
    };

    let caughtInitial;
    try {
      await readFullClassroom("cls-1", abortInitial.signal, {
        maxRetries: 3,
        retryBaseDelayMs: 5,
      });
    } catch (err) {
      caughtInitial = err;
    }
    assert.equal(caughtInitial?.name, "AbortError");
    assert.equal(
      initialPage2Calls,
      1,
      "initial abort must not be retried as a network failure",
    );
    assert.equal(caughtInitial?.partial?.segments.length, 1);

    // 2. Caller aborts during retry fetch after local 401 session refresh -> must throw AbortError and never retry.
    const abortAfterReauth = new AbortController();
    let page2CallsAfter401 = 0;
    let reauthCalls = 0;
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes("cursor=0")) {
        return jsonResponse({
          classroom: makeClassroom(),
          analyses: [],
          segments: [makeSegment(0), makeSegment(1)],
          nextCursor: 2,
        });
      }
      if (u.startsWith("/signin-with-chatgpt")) {
        reauthCalls++;
        return new Response(null, { status: 200 });
      }
      if (u.includes("cursor=2")) {
        page2CallsAfter401++;
        if (page2CallsAfter401 === 1) {
          return jsonResponse({ error: "请先登录" }, 401);
        }
        abortAfterReauth.abort();
        throw new TypeError("fetch aborted on reauth retry");
      }
      throw new Error("unexpected url: " + u);
    };

    let caughtAfterReauth;
    try {
      await readFullClassroom("cls-1", abortAfterReauth.signal, {
        maxRetries: 3,
        retryBaseDelayMs: 5,
      });
    } catch (err) {
      caughtAfterReauth = err;
    }
    assert.equal(reauthCalls, 1, "expected local 401 session refresh");
    assert.equal(
      page2CallsAfter401,
      2,
      "expected initial 401 + single post-refresh attempt, with no network retry after abort",
    );
    assert.equal(caughtAfterReauth?.name, "AbortError");
    assert.equal(caughtAfterReauth?.partial?.segments.length, 2);
  } finally {
    globalThis.fetch = origFetch;
    if (origLocation === undefined) {
      delete globalThis.location;
    } else {
      globalThis.location = origLocation;
    }
  }
});

test("buildClassroomExport distinguishes complete and partial exports in filename and body", () => {
  const base = {
    classroom: makeClassroom(),
    segments: [makeSegment(0), makeSegment(1)],
    analyses: [{ id: "a1", title: "Summary", content: "Key points", created_at: "2026-01-01T00:00:00Z" }],
  };

  const full = buildClassroomExport({ ...base, nextCursor: null });
  assert.equal(full.partial, false);
  assert.equal(full.filename, "Algorithms 101.md");
  assert.doesNotMatch(full.content, /尚未完整读取/);
  assert.match(full.content, /Line 0/);
  assert.match(full.content, /Line 1/);

  const partialByCursor = buildClassroomExport({ ...base, nextCursor: 2 });
  assert.equal(partialByCursor.partial, true);
  assert.equal(partialByCursor.filename, "Algorithms 101-部分.md");
  assert.match(partialByCursor.content, /尚未完整读取/);
  assert.match(partialByCursor.content, /前 2 段原文/);

  const partialByOption = buildClassroomExport(
    { ...base, nextCursor: null },
    { partial: true },
  );
  assert.equal(partialByOption.partial, true);
  assert.equal(partialByOption.stale, false);
  assert.equal(partialByOption.filename, "Algorithms 101-部分.md");
  assert.match(partialByOption.content, /尚未完整读取/);

  const staleOnly = buildClassroomExport(
    { ...base, nextCursor: null },
    { stale: true },
  );
  assert.equal(staleOnly.partial, false);
  assert.equal(staleOnly.stale, true);
  assert.equal(staleOnly.filename, "Algorithms 101-本地快照.md");
  assert.match(staleOnly.content, /^# Algorithms 101\n\n> 注意：导出前同步最新课堂数据失败/);
  assert.doesNotMatch(staleOnly.content, /尚未完整读取/);

  const partialAndStale = buildClassroomExport(
    { ...base, nextCursor: 2 },
    { stale: true },
  );
  assert.equal(partialAndStale.partial, true);
  assert.equal(partialAndStale.stale, true);
  assert.equal(partialAndStale.filename, "Algorithms 101-部分-本地快照.md");
  assert.match(partialAndStale.content, /尚未完整读取/);
  assert.match(partialAndStale.content, /导出前同步最新课堂数据失败/);
});

function createFakeDom() {
  class FakeNode {
    constructor(nodeType, nodeName) {
      this.nodeType = nodeType;
      this.nodeName = nodeName;
      this.childNodes = [];
      this.parentNode = null;
      this.ownerDocument = null;
      this._listeners = new Map();
    }
    get firstChild() {
      return this.childNodes[0] || null;
    }
    get lastChild() {
      return this.childNodes[this.childNodes.length - 1] || null;
    }
    get nextSibling() {
      if (!this.parentNode) return null;
      const idx = this.parentNode.childNodes.indexOf(this);
      return idx >= 0 ? this.parentNode.childNodes[idx + 1] || null : null;
    }
    appendChild(child) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      this.childNodes.push(child);
      return child;
    }
    insertBefore(child, ref) {
      if (!ref) return this.appendChild(child);
      if (child.parentNode) child.parentNode.removeChild(child);
      const idx = this.childNodes.indexOf(ref);
      child.parentNode = this;
      this.childNodes.splice(idx, 0, child);
      return child;
    }
    removeChild(child) {
      const idx = this.childNodes.indexOf(child);
      if (idx >= 0) this.childNodes.splice(idx, 1);
      child.parentNode = null;
      return child;
    }
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, new Set());
      this._listeners.get(type).add(fn);
    }
    removeEventListener(type, fn) {
      this._listeners.get(type)?.delete(fn);
    }
    dispatchEvent(event) {
      const own = this._listeners.get(event.type);
      if (own) {
        for (const fn of own) fn(event);
      }
      let node = event.bubbles ? this.parentNode : null;
      while (node) {
        const listeners = node._listeners.get(event.type);
        if (listeners) {
          for (const fn of listeners) fn(event);
        }
        node = node.parentNode;
      }
      return true;
    }
    get textContent() {
      return this.childNodes.map((c) => c.textContent).join("");
    }
    set textContent(v) {
      this.childNodes = [];
      if (v !== "") {
        this.appendChild(this.ownerDocument.createTextNode(String(v)));
      }
    }
  }

  class FakeText extends FakeNode {
    constructor(v) {
      super(3, "#text");
      this._v = String(v);
    }
    get nodeValue() {
      return this._v;
    }
    set nodeValue(v) {
      this._v = String(v);
    }
    get textContent() {
      return this._v;
    }
  }

  class FakeElement extends FakeNode {
    constructor(tagName) {
      super(1, tagName.toUpperCase());
      this.tagName = this.nodeName;
      this.attributes = new Map();
      this.style = {};
      this.disabled = false;
      this.className = "";
      this.value = "";
    }
    setAttribute(k, v) {
      const val = String(v);
      this.attributes.set(k, val);
      if (k === "class") this.className = val;
      if (k === "disabled") this.disabled = true;
      if (k === "value") this.value = val;
    }
    removeAttribute(k) {
      this.attributes.delete(k);
      if (k === "disabled") this.disabled = false;
    }
    getAttribute(k) {
      return this.attributes.has(k) ? this.attributes.get(k) : null;
    }
    focus() {
      if (this.ownerDocument) this.ownerDocument.activeElement = this;
    }
    select() {}
    click() {
      if (this.disabled) return;
      this.dispatchEvent({
        type: "click",
        bubbles: true,
        target: this,
        currentTarget: this,
        preventDefault() {},
        stopPropagation() {},
      });
    }
  }

  class FakeIFrameElement extends FakeElement {}

  const fakeDoc = {
    nodeType: 9,
    title: "",
    activeElement: null,
    createElement(tag) {
      const el = new FakeElement(tag);
      el.ownerDocument = fakeDoc;
      return el;
    },
    createTextNode(v) {
      const t = new FakeText(v);
      t.ownerDocument = fakeDoc;
      return t;
    },
    createElementNS(_ns, tag) {
      return this.createElement(tag);
    },
    addEventListener() {},
    removeEventListener() {},
  };
  fakeDoc.documentElement = fakeDoc.createElement("html");
  fakeDoc.body = fakeDoc.createElement("body");
  fakeDoc.documentElement.appendChild(fakeDoc.body);

  const fakeWindow = {
    document: fakeDoc,
    HTMLElement: FakeElement,
    HTMLIFrameElement: FakeIFrameElement,
    addEventListener() {},
    removeEventListener() {},
  };

  return { fakeWindow, fakeDoc, FakeNode, FakeElement, FakeIFrameElement };
}

function findAll(root, predicate, out = []) {
  if (predicate(root)) out.push(root);
  for (const child of root.childNodes || []) findAll(child, predicate, out);
  return out;
}

test("RecordDetail disables export while loading pages, distinguishes partial export on page failure, and restores full export after retry recovery", async () => {
  const { act, createElement: h } = await import("react");
  const { fakeWindow, fakeDoc, FakeElement, FakeIFrameElement } = createFakeDom();

  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevHTMLElement = globalThis.HTMLElement;
  const prevHTMLIFrameElement = globalThis.HTMLIFrameElement;
  const prevActEnv = globalThis.IS_REACT_ACT_ENVIRONMENT;

  globalThis.window = fakeWindow;
  globalThis.document = fakeDoc;
  globalThis.HTMLElement = FakeElement;
  globalThis.HTMLIFrameElement = FakeIFrameElement;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;

  const { createRoot } = await import("react-dom/client");

  const reactUrl = import.meta.resolve("react");
  const lucideUrl = import.meta.resolve("lucide-react");
  const downloads = [];
  let loadCalls = 0;
  let pollCalls = 0;
  let currentReadImpl = null;
  let currentPollImpl = async () => ({ unchanged: true });

  // Expose helpers on globalThis for the shim
  globalThis.__testRecordDetail = {
    setReadImpl(fn) {
      currentReadImpl = fn;
    },
    setPollImpl(fn) {
      currentPollImpl = fn;
    },
    read(id, signal, options) {
      loadCalls++;
      return currentReadImpl(id, signal, options);
    },
    refresh(params) {
      return refreshClassroomIfStale({
        ...params,
        pollFn: async (path, signal) => {
          pollCalls++;
          return currentPollImpl(path, signal);
        },
        readFullFn: (id, signal) => currentReadImpl(id, signal),
      });
    },
    recordDownload(data, options) {
      downloads.push({ data, options, built: buildClassroomExport(data, options) });
    },
  };

  const wiredClientShimUrl = asModule(`
    export function readFullClassroom(id, signal, options) {
      return globalThis.__testRecordDetail.read(id, signal, options);
    }
    export function refreshClassroomIfStale(params) {
      return globalThis.__testRecordDetail.refresh(params);
    }
    export function downloadClassroom(data, options) {
      return globalThis.__testRecordDetail.recordDownload(data, options);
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
    export function isAuthRecoveryError(error) {
      if (!error) return false;
      return error.status === 401 || ["LOCAL_SESSION_EXPIRED", "UNAUTHORIZED", "AUTH_REQUIRED", "SESSION_EXPIRED"].includes(error.code);
    }
  `);

  const navGuardUrl = asModule(await compileTs("../lib/navigation-guard.ts"));
  let recoveryBannerSource = await readFile(
    new URL("../components/recovery-banner.tsx", import.meta.url),
    "utf8",
  );
  recoveryBannerSource = recoveryBannerSource
    .replace(/^"use client";\s*/m, "")
    .replaceAll('"react"', JSON.stringify(reactUrl))
    .replaceAll('"lucide-react"', JSON.stringify(lucideUrl))
    .replaceAll('"@/lib/classroom-client"', JSON.stringify(wiredClientShimUrl))
    .replaceAll('"@/lib/navigation-guard"', JSON.stringify(navGuardUrl));
  const compiledBanner = ts.transpileModule(recoveryBannerSource, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ES2022,
      jsx: ts.JsxEmit.React,
    },
  }).outputText;
  const recoveryBannerUrl = asModule(
    `import React from ${JSON.stringify(reactUrl)};\n${compiledBanner}`,
  );

  const nextNavShimUrl = asModule(`
    export function useParams() { return { id: "cls-1" }; }
  `);
  const linkShimUrl = asModule(`
    import React from ${JSON.stringify(reactUrl)};
    export default function Link({ children, href, className }) {
      return React.createElement("a", { href, className }, children);
    }
  `);
  const shellShimUrl = asModule(`
    import React from ${JSON.stringify(reactUrl)};
    export function RecordsShell({ children }) {
      return React.createElement("div", { className: "shell" }, children);
    }
  `);
  const notesEditorShimUrl = asModule(`
    import React from ${JSON.stringify(reactUrl)};
    export function NotesEditor() {
      return React.createElement("div", { className: "notes-stub" });
    }
  `);
  const notesHookShimUrl = asModule(`
    import { useCallback, useState } from ${JSON.stringify(reactUrl)};
    export function useNotesAutosave() {
      const [draft, setDraft] = useState("");
      const loadClassroom = useCallback((cls) => setDraft(cls.notes || ""), []);
      const hasPendingWork = useCallback(() => false, []);
      const flush = useCallback(async () => true, []);
      return {
        draft,
        setDraft,
        saveState: "saved",
        dirty: false,
        error: "",
        conflict: null,
        saveNow: () => {},
        discard: () => {},
        loadClassroom,
        syncFromServer: () => true,
        hasPendingWork,
        flush,
      };
    }
  `);
  const reauthUrl = asModule(await compileTs("../lib/reauth.ts"));
  const transcriptSearchUrl = asModule(
    (await compileTs("../lib/transcript-search.ts")).replaceAll(
      "@/lib/summary-markdown",
      summaryMarkdownLibUrl,
    ),
  );
  const switchShimUrl = asModule(`
    import React from ${JSON.stringify(reactUrl)};
    export function Switch({ checked, onCheckedChange, ...props }) {
      return React.createElement("button", {
        type: "button",
        role: "switch",
        "aria-checked": String(Boolean(checked)),
        onClick: () => onCheckedChange?.(!checked),
        ...props,
      });
    }
  `);
  const summaryMarkdownShimUrl = asModule(`
    import React from ${JSON.stringify(reactUrl)};
    export function SummaryMarkdown({ content }) {
      return React.createElement("div", { className: "summary-markdown" }, content);
    }
  `);
  const mcpDialogShimUrl = asModule(`
    import React from ${JSON.stringify(reactUrl)};
    export function McpSummaryDialog() {
      return null;
    }
  `);
  const exportDialogShimUrl = asModule(`
    import React from ${JSON.stringify(reactUrl)};
    export function ClassroomExportDialog({ open, onOpenChange, data, partial, stale, onDownload }) {
      if (!open || !data) return null;
      return React.createElement(
        "div",
        { className: "export-dialog-stub", "data-stale": stale ? "true" : "false" },
        React.createElement(
          "button",
          {
            type: "button",
            className: "export-dialog-download-stub",
            onClick: () => {
              onDownload?.(data, { partial, stale });
              onOpenChange?.(false);
            },
          },
          "确认下载",
        ),
      );
    }
  `);
  const copyTranscriptShimUrl = asModule(`
    import React from ${JSON.stringify(reactUrl)};
    export function CopyTranscriptButton({ disabled }) {
      return React.createElement("button", { type: "button", disabled }, "复制转写");
    }
  `);
  const transcriptListShimUrl = asModule(`
    import React from ${JSON.stringify(reactUrl)};
    export function TranscriptList({ segments }) {
      return React.createElement("div", { className: "transcript-stub" }, String(segments.length));
    }
  `);
  const inlineTitleRenameShimUrl = asModule(`
    import React from ${JSON.stringify(reactUrl)};
    export function InlineTitleRename({ children }) {
      return React.createElement("div", { className: "inline-rename-stub" }, children);
    }
  `);
  const transcriptSearchBarShimUrl = asModule(`
    import React from ${JSON.stringify(reactUrl)};
    export function TranscriptSearchBar() {
      return React.createElement("div", { className: "transcript-search-stub" });
    }
  `);

  const dialogShimUrl = asModule(`
    export function Dialog({ children }) { return children || null; }
    export function DialogContent({ children }) { return children || null; }
  `);
  const connectionSettingsShimUrl = asModule(`
    export function ConnectionSettings() { return null; }
  `);
  const summaryPanelActionsShimUrl = asModule(`
    export function SummaryActionControls() { return null; }
  `);
  const classroomSummaryHookShimUrl = asModule(`
    export function useClassroomSummary() {
      return {
        generating: false,
        progress: { characters: 0, thinking: false },
        error: null,
        missingKeyPrompt: false,
        hasKey: false,
        start: async () => {},
        stop: () => {},
        clearError: () => {},
        clearMissingKeyPrompt: () => {},
      };
    }
  `);
  const useClassroomShimUrl = asModule(`
    export const initialSettings = {
      geminiKey: "",
      deepseekKey: "",
      translationKeys: [],
      translationConcurrency: 2,
      translationStream: false,
      translationThinking: false,
      translationThinkingControl: false,
      translationUrl: "https://api.deepseek.com",
      translationProtocol: "deepseek",
      liveModel: "gemini-3.5-transcribe-live",
      translationModel: "deepseek-flash",
      deviceId: "",
      mode: "live",
      chunkModel: "gemini-3.5-transcribe",
    };
  `);
  const connectionPreferencesShimUrl = asModule(`
    export function readConnectionSettings(_storage, defaults) { return { ...defaults }; }
    export function saveConnectionSettings() {}
    export function clearConnectionSettings() {}
  `);
  const recordAudioPlayerHookShimUrl = asModule(`
    export function useRecordAudioPlayer() {
      return {
        audioLoaded: false,
        hasAudio: false,
        currentSrc: "",
        playing: false,
        currentAudioMs: 0,
        durationMs: 0,
        playbackRate: 1,
        activeAudioSegmentId: null,
        deleting: false,
        attaching: false,
        warning: null,
        dismissWarning() {},
        togglePlay() {},
        seekToTimelineMs() {},
        seekToAudioMs() {},
        skipSeconds() {},
        cycleSpeed() {},
        downloadAudio() {},
        async deleteAudio() {},
        async attachLocalFile() {},
        audioHandlers: {
          onTimeUpdate() {},
          onLoadedMetadata() {},
          onCanPlay() {},
          onPlay() {},
          onPause() {},
          onEnded() {},
        },
      };
    }
  `);
  const recordAudioPlayerShimUrl = asModule(`
    export function RecordAudioPlayer() { return null; }
    export function MissingAudioPrompt() { return null; }
  `);

  let pageSource = await readFile(
    new URL("../app/records/[id]/page.tsx", import.meta.url),
    "utf8",
  );
  pageSource = pageSource
    .replace(/^"use client";\s*/m, "")
    .replaceAll('"react"', JSON.stringify(reactUrl))
    .replaceAll('"lucide-react"', JSON.stringify(lucideUrl))
    .replaceAll('"next/navigation"', JSON.stringify(nextNavShimUrl))
    .replaceAll('"@/components/classroom-link"', JSON.stringify(linkShimUrl))
    .replaceAll('"@/components/record-audio-player"', JSON.stringify(recordAudioPlayerShimUrl))
    .replaceAll('"@/hooks/use-record-audio-player"', JSON.stringify(recordAudioPlayerHookShimUrl))
    .replaceAll('"@/components/ui/switch"', JSON.stringify(switchShimUrl))
    .replaceAll('"@/components/ui/dialog"', JSON.stringify(dialogShimUrl))
    .replaceAll('"@/components/classroom-export-dialog"', JSON.stringify(exportDialogShimUrl))
    .replaceAll('"@/components/connection-settings"', JSON.stringify(connectionSettingsShimUrl))
    .replaceAll('"@/components/copy-transcript-button"', JSON.stringify(copyTranscriptShimUrl))
    .replaceAll('"@/components/inline-title-rename"', JSON.stringify(inlineTitleRenameShimUrl))
    .replaceAll('"@/components/mcp-summary-dialog"', JSON.stringify(mcpDialogShimUrl))
    .replaceAll('"@/components/summary-markdown"', JSON.stringify(summaryMarkdownShimUrl))
    .replaceAll(
      '"@/components/summary-card"',
      JSON.stringify(
        asModule(
          `import React from ${JSON.stringify(reactUrl)}; export function SummaryCard({ analysis }) { return React.createElement("article", { className: "record-analysis" }, React.createElement("h3", null, analysis.title), React.createElement("div", { className: "summary-markdown" }, analysis.content)); }`,
        ),
      ),
    )
    .replaceAll(
      '"@/lib/summary-markdown"',
      JSON.stringify(
        asModule("export function collectSummaryMarkdownTimestampOffsets() { return new Set(); }"),
      ),
    )
    .replaceAll('"@/components/summary-panel-actions"', JSON.stringify(summaryPanelActionsShimUrl))
    .replaceAll(
      '"@/components/lecture-chat-panel"',
      JSON.stringify(asModule("export function LectureChatPanel() { return null; }")),
    )
    .replaceAll(
      '"@/components/lecture-chat-container"',
      JSON.stringify(asModule("export function LectureChatContainer() { return null; }")),
    )
    .replaceAll('"@/components/transcript-search-bar"', JSON.stringify(transcriptSearchBarShimUrl))
    .replaceAll('"@/components/notes-editor"', JSON.stringify(notesEditorShimUrl))
    .replaceAll('"@/components/recovery-banner"', JSON.stringify(recoveryBannerUrl))
    .replaceAll('"@/components/records-shell"', JSON.stringify(shellShimUrl))
    .replaceAll('"@/hooks/use-notes-autosave"', JSON.stringify(notesHookShimUrl))
    .replaceAll('"@/hooks/use-classroom-summary"', JSON.stringify(classroomSummaryHookShimUrl))
    .replaceAll(
      '"@/hooks/use-classroom-chat"',
      JSON.stringify(
        asModule(
          "export function useClassroomChat() { return { messages: [], loadingHistory: false, sending: false, clearing: false, pendingQuestion: null, streamingContent: '', thinking: false, error: null, missingKeyPrompt: false, hasKey: false, send: async () => false, stop() {}, clear: async () => {}, clearError() {} }; }",
        ),
      ),
    )
    .replaceAll(
      '"@/hooks/use-segment-editor"',
      JSON.stringify(
        asModule(
          "export function useSegmentEditor() { return { activeEdit: null, retranslatePrompt: null, isSegmentEditable: () => false, startEdit() {}, updateDraft() {}, cancelEdit() {}, commitEdit: async () => true, retryCommit: async () => true, dismissError() {}, triggerRetranslate: async () => {}, dismissRetranslate() {}, hasActiveEdit: () => false }; }",
        ),
      ),
    )
    .replaceAll(
      '"@/lib/segment-edit"',
      JSON.stringify(
        asModule(
          "export function applyLocalSegmentEdit(rows) { return rows; } export function applyOptimisticSegmentEdit(rows) { return { segments: rows, patch: null }; } export function revertOptimisticSegmentEdit(rows) { return rows; } export function applyTokenGuardedSegmentPatch(rows) { return rows; } export function patchRowBookmark(row) { return row; } export function patchRowSpeaker(row) { return row; } export async function patchSegmentBookmark() { return { segment: {}, cleared_segment_ids: [], segments_revision: 0 }; } export function patchSegmentRows(rows) { return rows; } export async function patchSegmentSpeaker() { return { segment: {}, cleared_segment_ids: [], segments_revision: 0 }; } export function pruneSupersededPendingEntries() { return []; } export function resolveSegmentGroupTargetIds(seg) { return [seg.id]; } export function rollbackTokenGuardedSegmentPatch(rows) { return rows; } export function snapshotConfirmedSegmentValues() { return new Map(); }",
        ),
      ),
    )
    .replaceAll('"@/hooks/use-classroom"', JSON.stringify(useClassroomShimUrl))
    .replaceAll('"@/lib/connection-preferences"', JSON.stringify(connectionPreferencesShimUrl))
    .replaceAll('"@/components/transcript-list"', JSON.stringify(transcriptListShimUrl))
    .replaceAll('"@/lib/classroom-client"', JSON.stringify(wiredClientShimUrl))
    .replaceAll('"@/lib/classroom-polling"', JSON.stringify(pollingUrl))
    .replaceAll('"@/lib/export-recovery"', JSON.stringify(exportRecoveryUrl))
    .replaceAll('"@/lib/reauth"', JSON.stringify(reauthUrl))
    .replaceAll('"@/lib/semantic-translation"', JSON.stringify(semanticUrl))
    .replaceAll('"@/lib/transcript-search"', JSON.stringify(transcriptSearchUrl))
    .replaceAll('"@/lib/classroom-types"', JSON.stringify(typesUrl));

  const compiledPage = ts.transpileModule(pageSource, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ES2022,
      jsx: ts.JsxEmit.React,
    },
  }).outputText;
  const wrappedPage = `import React from ${JSON.stringify(reactUrl)};\n${compiledPage}`;
  const { default: RecordDetail } = await import(asModule(wrappedPage));

  const container = fakeDoc.createElement("div");
  fakeDoc.body.appendChild(container);
  let root;

  try {
    // Attempt 1: page 1 succeeds, page 2 hangs then fails after retries exhausted.
    let rejectPage2;
    globalThis.__testRecordDetail.setReadImpl(async (_id, _signal, options) => {
      const page1 = {
        classroom: makeClassroom(),
        analyses: [],
        segments: [makeSegment(0), makeSegment(1)],
        nextCursor: 2,
      };
      options?.onProgress?.(page1, { pagesLoaded: 1, complete: false });
      await new Promise((_resolve, reject) => {
        rejectPage2 = reject;
      });
    });

    root = createRoot(container);
    await act(async () => {
      root.render(h(RecordDetail));
    });

    // While page 2 is still loading, export button must be disabled.
    const findExportBtn = () =>
      findAll(container, (n) => n.tagName === "BUTTON" && n.textContent.includes("导出"))[0];
    const findConfirmDownloadBtn = () =>
      findAll(container, (n) => n.tagName === "BUTTON" && n.textContent.includes("确认下载"))[0];
    const findRetryBtn = () =>
      findAll(container, (n) => n.tagName === "BUTTON" && n.textContent.includes("重试加载"))[0];

    let exportBtn = findExportBtn();
    assert.ok(exportBtn, "expected export button after page 1 loads");
    assert.equal(exportBtn.disabled, true, "export button must be disabled while loadingMore");
    assert.match(exportBtn.textContent, /读取中/);
    assert.equal(findRetryBtn(), undefined);

    // Exhaust retries on page 2 -> error banner + retry button + explicit partial export.
    await act(async () => {
      rejectPage2(new ApiError(500, "第二页加载失败，请重试。"));
    });

    exportBtn = findExportBtn();
    const retryBtn = findRetryBtn();
    assert.ok(exportBtn, "expected export button after page 2 failure");
    assert.equal(exportBtn.disabled, false, "partial export should be explicitly available after failure");
    assert.match(exportBtn.textContent, /导出部分内容/);
    assert.ok(retryBtn, "expected retry button when subsequent page fails");

    // Server revision/segments_revision unchanged -> must still export as partial, never full.
    globalThis.__testRecordDetail.setPollImpl(async () => ({ unchanged: true }));
    await act(async () => {
      exportBtn.click();
    });
    assert.equal(pollCalls, 1, "export should poll for newer revisions");
    let confirmDownloadBtn = findConfirmDownloadBtn();
    assert.ok(confirmDownloadBtn, "expected export dialog to open");
    await act(async () => {
      confirmDownloadBtn.click();
    });
    assert.equal(downloads.length, 1);
    assert.equal(downloads[0].built.partial, true);
    assert.equal(downloads[0].built.filename, "Algorithms 101-部分.md");
    assert.match(downloads[0].built.content, /尚未完整读取/);

    // Analyses updated while segments_revision unchanged -> still partial with fresh analyses.
    globalThis.__testRecordDetail.setPollImpl(async () => ({
      classroom: { ...makeClassroom(), segments_revision: 0 },
      segments: [],
      analyses: [
        {
          id: "ana-1",
          classroom_id: "cls-1",
          title: "Summary",
          content: "Fresh summary",
          created_at: "2026-01-01T00:05:00Z",
        },
      ],
      nextCursor: null,
    }));
    await act(async () => {
      exportBtn.click();
    });
    assert.equal(pollCalls, 2);
    confirmDownloadBtn = findConfirmDownloadBtn();
    assert.ok(confirmDownloadBtn, "expected export dialog to remain available");
    await act(async () => {
      confirmDownloadBtn.click();
    });
    assert.equal(downloads.length, 2);
    assert.equal(downloads[1].built.partial, true);
    assert.equal(downloads[1].built.filename, "Algorithms 101-部分.md");
    assert.match(downloads[1].built.content, /尚未完整读取/);
    assert.match(downloads[1].built.content, /Fresh summary/);
    assert.ok(findRetryBtn(), "retry button must remain visible when segments were not reloaded");

    // Click retry -> page 1 then page 2 succeed -> full export restored.
    globalThis.__testRecordDetail.setPollImpl(async () => ({ unchanged: true }));
    let resolveRetryPage2;
    globalThis.__testRecordDetail.setReadImpl(async (_id, _signal, options) => {
      const page1 = {
        classroom: makeClassroom(),
        analyses: [],
        segments: [makeSegment(0), makeSegment(1)],
        nextCursor: 2,
      };
      options?.onProgress?.(page1, { pagesLoaded: 1, complete: false });
      await new Promise((resolve) => {
        resolveRetryPage2 = resolve;
      });
      const full = {
        classroom: makeClassroom(),
        analyses: [],
        segments: [makeSegment(0), makeSegment(1), makeSegment(2), makeSegment(3)],
        nextCursor: null,
      };
      options?.onProgress?.(full, { pagesLoaded: 2, complete: true });
      return full;
    });

    await act(async () => {
      retryBtn.click();
    });
    assert.equal(loadCalls, 2, "clicking retry must trigger a reload");
    exportBtn = findExportBtn();
    assert.equal(exportBtn.disabled, true, "export must be disabled again while retrying page 2");

    await act(async () => {
      resolveRetryPage2();
    });
    exportBtn = findExportBtn();
    assert.equal(exportBtn.disabled, false, "full export must be enabled after retry recovery");
    assert.equal(exportBtn.textContent.trim(), "导出");
    assert.equal(findRetryBtn(), undefined, "retry button should disappear after recovery");

    await act(async () => {
      exportBtn.click();
    });
    confirmDownloadBtn = findConfirmDownloadBtn();
    assert.ok(confirmDownloadBtn, "expected export dialog to open for full export");
    await act(async () => {
      confirmDownloadBtn.click();
    });
    assert.equal(downloads.length, 3);
    assert.equal(downloads[2].built.partial, false);
    assert.equal(downloads[2].built.stale, false);
    assert.equal(downloads[2].built.filename, "Algorithms 101.md");
    assert.doesNotMatch(downloads[2].built.content, /尚未完整读取/);
    assert.match(downloads[2].built.content, /Line 3/);

    // Slow refresh disables export button and blocks re-entrant clicks.
    let resolveSlowPoll;
    const pollsBeforeSlow = pollCalls;
    globalThis.__testRecordDetail.setPollImpl(
      () =>
        new Promise((resolve) => {
          resolveSlowPoll = resolve;
        }),
    );
    await act(async () => {
      exportBtn.click();
    });
    const busyExportBtn = findAll(
      container,
      (n) => n.tagName === "BUTTON" && n.textContent.includes("正在导出"),
    )[0];
    assert.ok(busyExportBtn, "expected busy export button while exporting");
    assert.equal(busyExportBtn.disabled, true, "export button must disable while exporting");
    assert.equal(busyExportBtn.getAttribute("aria-busy"), "true");
    await act(async () => {
      busyExportBtn.click();
    });
    assert.equal(pollCalls, pollsBeforeSlow + 1, "re-entrant click must not trigger duplicate poll");
    await act(async () => {
      resolveSlowPoll({ unchanged: true });
    });
    exportBtn = findExportBtn();
    assert.equal(exportBtn.disabled, false, "export button restores after export finishes");
    confirmDownloadBtn = findConfirmDownloadBtn();
    assert.ok(confirmDownloadBtn, "expected export dialog to open after slow refresh");
    await act(async () => {
      confirmDownloadBtn.click();
    });
    assert.equal(downloads.length, 4);

    // Refresh failure stops automatic dialog/download and renders inline recovery banner with retry, local snapshot, and dismiss.
    globalThis.__testRecordDetail.setPollImpl(async () => {
      throw new ApiError(504, "请求超时，请重试。");
    });
    await act(async () => {
      exportBtn.click();
    });
    assert.equal(downloads.length, 4, "refresh failure must not silently download");
    assert.equal(findConfirmDownloadBtn(), undefined, "refresh failure must not silently open export dialog");
    const findRetryExportBtn = () =>
      findAll(container, (n) => n.tagName === "BUTTON" && n.textContent.includes("重试导出"))[0];
    const findLocalSnapshotBtn = () =>
      findAll(container, (n) => n.tagName === "BUTTON" && n.textContent.includes("仍导出本地快照"))[0];
    const findDismissBtn = () =>
      findAll(container, (n) => n.tagName === "BUTTON" && n.getAttribute("aria-label") === "关闭提示")[0];

    const retryExportBtn = findRetryExportBtn();
    const localSnapshotBtn = findLocalSnapshotBtn();
    assert.ok(retryExportBtn, "expected retry export button in RecoveryBanner");
    assert.ok(localSnapshotBtn, "expected local snapshot button in RecoveryBanner");
    assert.ok(findDismissBtn(), "expected dismiss button in RecoveryBanner");

    // Clicking retry re-runs refreshClassroomIfStale, opens dialog with fresh data, and clears the banner on success.
    globalThis.__testRecordDetail.setPollImpl(async () => ({ unchanged: true }));
    await act(async () => {
      retryExportBtn.click();
    });
    assert.equal(findRetryExportBtn(), undefined, "retry banner should clear after successful retry");
    confirmDownloadBtn = findConfirmDownloadBtn();
    assert.ok(confirmDownloadBtn, "expected export dialog to open after successful retry");
    await act(async () => {
      confirmDownloadBtn.click();
    });
    assert.equal(downloads.length, 5);
    assert.equal(downloads[4].built.stale, false);

    // On failure, clicking local snapshot opens dialog with stale-marked snapshot and clears banner.
    globalThis.__testRecordDetail.setPollImpl(async () => {
      throw new ApiError(503, "服务暂时不可用");
    });
    await act(async () => {
      findExportBtn().click();
    });
    assert.equal(downloads.length, 5);
    assert.equal(findConfirmDownloadBtn(), undefined, "refresh failure must require explicit local snapshot confirmation");
    await act(async () => {
      findLocalSnapshotBtn().click();
    });
    assert.equal(findLocalSnapshotBtn(), undefined, "banner should clear after local snapshot confirmation");
    confirmDownloadBtn = findConfirmDownloadBtn();
    assert.ok(confirmDownloadBtn, "expected export dialog to open with stale snapshot");
    await act(async () => {
      confirmDownloadBtn.click();
    });
    assert.equal(downloads.length, 6);
    assert.equal(downloads[5].built.stale, true);
    assert.equal(downloads[5].built.filename, "Algorithms 101-本地快照.md");
    assert.match(downloads[5].built.content, /^# Algorithms 101\n\n> 注意：导出前同步最新课堂数据失败/);

    // On failure, clicking dismiss hides the banner without opening dialog or downloading.
    await act(async () => {
      findExportBtn().click();
    });
    assert.equal(downloads.length, 6);
    await act(async () => {
      findDismissBtn().click();
    });
    assert.equal(downloads.length, 6);
    assert.equal(findConfirmDownloadBtn(), undefined);
    assert.equal(findRetryExportBtn(), undefined, "dismiss should hide the export recovery banner");
  } finally {
    if (root) {
      await act(async () => {
        root.unmount();
      });
    }
    delete globalThis.__testRecordDetail;
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
    globalThis.HTMLElement = prevHTMLElement;
    globalThis.HTMLIFrameElement = prevHTMLIFrameElement;
    globalThis.IS_REACT_ACT_ENVIRONMENT = prevActEnv;
  }
});

test("RecordDetail archived view preserves local segments_revision on PUT and 409 refresh and coordinates rename with pending notes, intentional clears, and retries", async () => {
  const { createElement: h, act } = await import("react");
  const { createRoot } = await import("react-dom/client");
  const reactUrl = import.meta.resolve("react");
  const lucideUrl = import.meta.resolve("lucide-react");

  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevHTMLElement = globalThis.HTMLElement;
  const prevHTMLIFrameElement = globalThis.HTMLIFrameElement;
  const prevActEnv = globalThis.IS_REACT_ACT_ENVIRONMENT;
  const prevRAF = globalThis.requestAnimationFrame;

  const { fakeWindow, fakeDoc, FakeElement, FakeIFrameElement } = createFakeDom();
  globalThis.window = fakeWindow;
  globalThis.document = fakeDoc;
  globalThis.HTMLElement = FakeElement;
  globalThis.HTMLIFrameElement = FakeIFrameElement;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.requestAnimationFrame = (cb) => {
    cb(0);
    return 1;
  };

  let serverClassroom = {
    id: "cls-arch-1",
    title: "Archived Lecture",
    created_at: "2026-01-01T00:00:00Z",
    notes: "Archived initial notes",
    revision: 1,
    segments_revision: 1,
  };
  let serverSegments = [
    { id: "seg-0", offset_ms: 0, english: "Segment 0", chinese: "第0段" },
  ];
  const apiLog = [];
  const downloads = [];
  let forceNextPut409 = false;
  let capturedNotesProps = null;

  globalThis.__testArchRename = {
    setNotesProps(props) {
      capturedNotesProps = props;
    },
    async api(path, options) {
      const method = options?.method ?? "GET";
      const body = options?.body ? JSON.parse(options.body) : undefined;
      apiLog.push({ method, path, body });

      if (path === "/api/classrooms/cls-arch-1" && method === "PATCH") {
        if (body.revision !== serverClassroom.revision) {
          throw new ApiError(409, "Conflict");
        }
        serverClassroom = {
          ...serverClassroom,
          notes: body.notes,
          revision: serverClassroom.revision + 1,
        };
        return { ...serverClassroom };
      }
      if (path === "/api/classrooms/cls-arch-1" && method === "PUT") {
        if (forceNextPut409) {
          forceNextPut409 = false;
          throw new ApiError(409, "版本冲突，请刷新后重试。");
        }
        if (body.revision !== serverClassroom.revision) {
          throw new ApiError(409, "版本冲突，请刷新后重试。");
        }
        serverClassroom = {
          ...serverClassroom,
          title: body.title,
          revision: serverClassroom.revision + 1,
        };
        return { ...serverClassroom };
      }
      if (path === "/api/classrooms/cls-arch-1?segments=0" && method === "GET") {
        return {
          classroom: { ...serverClassroom },
          segments: [],
          analyses: [],
          nextCursor: null,
        };
      }
      throw new Error(`Unexpected api call: ${method} ${path}`);
    },
    async read() {
      return {
        classroom: { ...serverClassroom },
        segments: [...serverSegments],
        analyses: [],
        nextCursor: null,
      };
    },
    async refresh(params) {
      return await refreshClassroomIfStale({
        ...params,
        pollFn: async (path) => {
          apiLog.push({ method: "POLL", path });
          return {
            classroom: { ...serverClassroom },
            segments: [],
            analyses: [],
            nextCursor: null,
          };
        },
        readFullFn: async () => ({
          classroom: { ...serverClassroom },
          segments: [...serverSegments],
          analyses: [],
          nextCursor: null,
        }),
      });
    },
    recordDownload(data, options) {
      downloads.push({ data, options });
    },
  };

  const wiredClientShimUrl = asModule(`
    export class ApiError extends Error {
      constructor(status, message, meta) {
        super(message);
        this.status = status;
        this.code = typeof meta === "object" && meta ? meta.code : undefined;
      }
    }
    export function api(path, options) {
      return globalThis.__testArchRename.api(path, options);
    }
    export function readFullClassroom(id, signal, options) {
      return globalThis.__testArchRename.read(id, signal, options);
    }
    export function refreshClassroomIfStale(params) {
      return globalThis.__testArchRename.refresh(params);
    }
    export function downloadClassroom(data, options) {
      return globalThis.__testArchRename.recordDownload(data, options);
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
    export function isAuthRecoveryError(error) {
      if (!error) return false;
      return error.status === 401;
    }
  `);

  const notesCoreUrl = asModule(
    (await compileTs("../lib/notes-autosave.ts")).replaceAll(
      'from "./classroom-client"',
      `from ${JSON.stringify(wiredClientShimUrl)}`,
    ),
  );
  const realNotesHookUrl = asModule(`
    import { useEffect, useState, useSyncExternalStore, useCallback } from ${JSON.stringify(reactUrl)};
    import { api } from ${JSON.stringify(wiredClientShimUrl)};
    import { NotesAutosaveController } from ${JSON.stringify(notesCoreUrl)};
    export function useNotesAutosave(options = {}) {
      const { debounceMs = 800, onSaved, onConflictLoaded } = options;
      const [controller] = useState(
        () =>
          new NotesAutosaveController({
            debounceMs,
            patchNotes: (id, notes, revision) =>
              api("/api/classrooms/" + encodeURIComponent(id), {
                method: "PATCH",
                body: JSON.stringify({ notes, revision }),
              }),
            fetchLatest: (id) =>
              api("/api/classrooms/" + encodeURIComponent(id) + "?segments=0"),
          }),
      );
      useEffect(() => {
        controller.setCallbacks({ onSaved, onConflictLoaded });
      }, [controller, onSaved, onConflictLoaded]);
      useEffect(() => () => controller.dispose(), [controller]);
      const snapshot = useSyncExternalStore(
        controller.subscribe,
        controller.getSnapshot,
        controller.getSnapshot,
      );
      return {
        ...snapshot,
        setDraft: useCallback((next) => controller.setDraft(next), [controller]),
        saveNow: useCallback(() => controller.saveNow(), [controller]),
        flush: useCallback(() => controller.flush(), [controller]),
        discard: useCallback(() => controller.discard(), [controller]),
        loadClassroom: useCallback((cls) => controller.loadClassroom(cls), [controller]),
        syncFromServer: useCallback((cls) => controller.syncFromServer(cls), [controller]),
        hasPendingWork: useCallback(() => controller.hasPendingWork(), [controller]),
        retryPending: useCallback(() => controller.retryPending(), [controller]),
      };
    }
  `);

  const navGuardUrl = asModule(await compileTs("../lib/navigation-guard.ts"));
  let recoveryBannerSource = await readFile(
    new URL("../components/recovery-banner.tsx", import.meta.url),
    "utf8",
  );
  recoveryBannerSource = recoveryBannerSource
    .replace(/^"use client";\s*/m, "")
    .replaceAll('"react"', JSON.stringify(reactUrl))
    .replaceAll('"lucide-react"', JSON.stringify(lucideUrl))
    .replaceAll('"@/lib/classroom-client"', JSON.stringify(wiredClientShimUrl))
    .replaceAll('"@/lib/navigation-guard"', JSON.stringify(navGuardUrl));
  const recoveryBannerUrl = asModule(
    `import React from ${JSON.stringify(reactUrl)};\n` +
      ts.transpileModule(recoveryBannerSource, {
        compilerOptions: {
          target: ts.ScriptTarget.ES2022,
          module: ts.ModuleKind.ES2022,
          jsx: ts.JsxEmit.React,
        },
      }).outputText,
  );

  let inlineRenameSource = await readFile(
    new URL("../components/inline-title-rename.tsx", import.meta.url),
    "utf8",
  );
  inlineRenameSource = inlineRenameSource
    .replace(/^"use client";\s*/m, "")
    .replaceAll('"react"', JSON.stringify(reactUrl))
    .replaceAll('"lucide-react"', JSON.stringify(lucideUrl))
    .replaceAll('"@/components/recovery-banner"', JSON.stringify(recoveryBannerUrl))
    .replaceAll('"@/lib/classroom-client"', JSON.stringify(wiredClientShimUrl))
    .replaceAll('"@/lib/classroom-types"', JSON.stringify(typesUrl));
  const realInlineRenameUrl = asModule(
    `import React from ${JSON.stringify(reactUrl)};\n` +
      ts.transpileModule(inlineRenameSource, {
        compilerOptions: {
          target: ts.ScriptTarget.ES2022,
          module: ts.ModuleKind.ES2022,
          jsx: ts.JsxEmit.React,
        },
      }).outputText,
  );

  const nextNavShimUrl = asModule(`export function useParams() { return { id: "cls-arch-1" }; }`);
  const linkShimUrl = asModule(`
    import React from ${JSON.stringify(reactUrl)};
    export default function Link({ children, href, className }) {
      return React.createElement("a", { href, className }, children);
    }
  `);
  const shellShimUrl = asModule(`
    import React from ${JSON.stringify(reactUrl)};
    export function RecordsShell({ children }) {
      return React.createElement("div", { className: "shell" }, children);
    }
  `);
  const notesEditorShimUrl = asModule(`
    import React from ${JSON.stringify(reactUrl)};
    export function NotesEditor(props) {
      globalThis.__testArchRename.setNotesProps(props);
      return React.createElement("div", { className: "notes-stub" }, props.value);
    }
  `);
  const switchShimUrl = asModule(`
    import React from ${JSON.stringify(reactUrl)};
    export function Switch() { return React.createElement("button", { type: "button" }); }
  `);
  const summaryMarkdownShimUrl = asModule(`
    import React from ${JSON.stringify(reactUrl)};
    export function SummaryMarkdown({ content }) { return React.createElement("div", null, content); }
  `);
  const mcpDialogShimUrl = asModule(`export function McpSummaryDialog() { return null; }`);
  const transcriptListShimUrl = asModule(`
    import React from ${JSON.stringify(reactUrl)};
    export function TranscriptList({ segments }) {
      return React.createElement("div", { className: "transcript-stub" }, String(segments.length));
    }
  `);
  const transcriptSearchBarShimUrl = asModule(`
    import React from ${JSON.stringify(reactUrl)};
    export function TranscriptSearchBar() { return React.createElement("div"); }
  `);
  const dialogShimUrl = asModule(`
    export function Dialog({ children }) { return children || null; }
    export function DialogContent({ children }) { return children || null; }
  `);
  const connectionSettingsShimUrl = asModule(`
    export function ConnectionSettings() { return null; }
  `);
  const summaryPanelActionsShimUrl = asModule(`
    export function SummaryActionControls() { return null; }
  `);
  const classroomSummaryHookShimUrl = asModule(`
    export function useClassroomSummary() {
      return {
        generating: false,
        progress: { characters: 0, thinking: false },
        error: null,
        missingKeyPrompt: false,
        hasKey: false,
        start: async () => {},
        stop: () => {},
        clearError: () => {},
        clearMissingKeyPrompt: () => {},
      };
    }
  `);
  const useClassroomShimUrl = asModule(`
    export const initialSettings = {
      geminiKey: "",
      deepseekKey: "",
      translationKeys: [],
      translationConcurrency: 2,
      translationStream: false,
      translationThinking: false,
      translationThinkingControl: false,
      translationUrl: "https://api.deepseek.com",
      translationProtocol: "deepseek",
      liveModel: "gemini-3.5-transcribe-live",
      translationModel: "deepseek-flash",
      deviceId: "",
      mode: "live",
      chunkModel: "gemini-3.5-transcribe",
    };
  `);
  const connectionPreferencesShimUrl = asModule(`
    export function readConnectionSettings(_storage, defaults) { return { ...defaults }; }
    export function saveConnectionSettings() {}
    export function clearConnectionSettings() {}
  `);
  const reauthUrl = asModule(await compileTs("../lib/reauth.ts"));
  const transcriptSearchUrl = asModule(
    (await compileTs("../lib/transcript-search.ts")).replaceAll(
      "@/lib/summary-markdown",
      summaryMarkdownLibUrl,
    ),
  );

  const exportDialogShimUrl = asModule(`
    import React from ${JSON.stringify(reactUrl)};
    export function ClassroomExportDialog({ open, data, partial, onDownload }) {
      if (!open || !data) return null;
      return React.createElement(
        "button",
        {
          type: "button",
          onClick: () => onDownload?.(data, { partial }),
        },
        "确认下载",
      );
    }
  `);
  const copyTranscriptShimUrl = asModule(`
    export function CopyTranscriptButton() { return null; }
  `);
  const recordAudioPlayerHookShimUrl = asModule(`
    export function useRecordAudioPlayer() {
      return {
        audioLoaded: false,
        hasAudio: false,
        currentSrc: "",
        playing: false,
        currentAudioMs: 0,
        durationMs: 0,
        playbackRate: 1,
        activeAudioSegmentId: null,
        deleting: false,
        attaching: false,
        warning: null,
        dismissWarning() {},
        togglePlay() {},
        seekToTimelineMs() {},
        seekToAudioMs() {},
        skipSeconds() {},
        cycleSpeed() {},
        downloadAudio() {},
        async deleteAudio() {},
        async attachLocalFile() {},
        audioHandlers: {
          onTimeUpdate() {},
          onLoadedMetadata() {},
          onCanPlay() {},
          onPlay() {},
          onPause() {},
          onEnded() {},
        },
      };
    }
  `);
  const recordAudioPlayerShimUrl = asModule(`
    export function RecordAudioPlayer() { return null; }
    export function MissingAudioPrompt() { return null; }
  `);
  let pageSource = await readFile(
    new URL("../app/records/[id]/page.tsx", import.meta.url),
    "utf8",
  );
  pageSource = pageSource
    .replace(/^"use client";\s*/m, "")
    .replaceAll('"react"', JSON.stringify(reactUrl))
    .replaceAll('"lucide-react"', JSON.stringify(lucideUrl))
    .replaceAll('"next/navigation"', JSON.stringify(nextNavShimUrl))
    .replaceAll('"@/components/classroom-link"', JSON.stringify(linkShimUrl))
    .replaceAll('"@/components/record-audio-player"', JSON.stringify(recordAudioPlayerShimUrl))
    .replaceAll('"@/hooks/use-record-audio-player"', JSON.stringify(recordAudioPlayerHookShimUrl))
    .replaceAll('"@/components/ui/switch"', JSON.stringify(switchShimUrl))
    .replaceAll('"@/components/ui/dialog"', JSON.stringify(dialogShimUrl))
    .replaceAll('"@/components/classroom-export-dialog"', JSON.stringify(exportDialogShimUrl))
    .replaceAll('"@/components/connection-settings"', JSON.stringify(connectionSettingsShimUrl))
    .replaceAll('"@/components/copy-transcript-button"', JSON.stringify(copyTranscriptShimUrl))
    .replaceAll('"@/components/inline-title-rename"', JSON.stringify(realInlineRenameUrl))
    .replaceAll('"@/components/mcp-summary-dialog"', JSON.stringify(mcpDialogShimUrl))
    .replaceAll('"@/components/summary-markdown"', JSON.stringify(summaryMarkdownShimUrl))
    .replaceAll(
      '"@/components/summary-card"',
      JSON.stringify(
        asModule(
          `import React from ${JSON.stringify(reactUrl)}; export function SummaryCard({ analysis }) { return React.createElement("article", { className: "record-analysis" }, React.createElement("h3", null, analysis.title), React.createElement("div", { className: "summary-markdown" }, analysis.content)); }`,
        ),
      ),
    )
    .replaceAll(
      '"@/lib/summary-markdown"',
      JSON.stringify(
        asModule("export function collectSummaryMarkdownTimestampOffsets() { return new Set(); }"),
      ),
    )
    .replaceAll('"@/components/summary-panel-actions"', JSON.stringify(summaryPanelActionsShimUrl))
    .replaceAll(
      '"@/components/lecture-chat-panel"',
      JSON.stringify(asModule("export function LectureChatPanel() { return null; }")),
    )
    .replaceAll(
      '"@/components/lecture-chat-container"',
      JSON.stringify(asModule("export function LectureChatContainer() { return null; }")),
    )
    .replaceAll('"@/components/transcript-search-bar"', JSON.stringify(transcriptSearchBarShimUrl))
    .replaceAll('"@/components/notes-editor"', JSON.stringify(notesEditorShimUrl))
    .replaceAll('"@/components/recovery-banner"', JSON.stringify(recoveryBannerUrl))
    .replaceAll('"@/components/records-shell"', JSON.stringify(shellShimUrl))
    .replaceAll('"@/hooks/use-notes-autosave"', JSON.stringify(realNotesHookUrl))
    .replaceAll('"@/hooks/use-classroom-summary"', JSON.stringify(classroomSummaryHookShimUrl))
    .replaceAll(
      '"@/hooks/use-classroom-chat"',
      JSON.stringify(
        asModule(
          "export function useClassroomChat() { return { messages: [], loadingHistory: false, sending: false, clearing: false, pendingQuestion: null, streamingContent: '', thinking: false, error: null, missingKeyPrompt: false, hasKey: false, send: async () => false, stop() {}, clear: async () => {}, clearError() {} }; }",
        ),
      ),
    )
    .replaceAll(
      '"@/hooks/use-segment-editor"',
      JSON.stringify(
        asModule(
          "export function useSegmentEditor() { return { activeEdit: null, retranslatePrompt: null, isSegmentEditable: () => false, startEdit() {}, updateDraft() {}, cancelEdit() {}, commitEdit: async () => true, retryCommit: async () => true, dismissError() {}, triggerRetranslate: async () => {}, dismissRetranslate() {}, hasActiveEdit: () => false }; }",
        ),
      ),
    )
    .replaceAll(
      '"@/lib/segment-edit"',
      JSON.stringify(
        asModule(
          "export function applyLocalSegmentEdit(rows) { return rows; } export function applyOptimisticSegmentEdit(rows) { return { segments: rows, patch: null }; } export function revertOptimisticSegmentEdit(rows) { return rows; } export function applyTokenGuardedSegmentPatch(rows) { return rows; } export function patchRowBookmark(row) { return row; } export function patchRowSpeaker(row) { return row; } export async function patchSegmentBookmark() { return { segment: {}, cleared_segment_ids: [], segments_revision: 0 }; } export function patchSegmentRows(rows) { return rows; } export async function patchSegmentSpeaker() { return { segment: {}, cleared_segment_ids: [], segments_revision: 0 }; } export function pruneSupersededPendingEntries() { return []; } export function resolveSegmentGroupTargetIds(seg) { return [seg.id]; } export function rollbackTokenGuardedSegmentPatch(rows) { return rows; } export function snapshotConfirmedSegmentValues() { return new Map(); }",
        ),
      ),
    )
    .replaceAll('"@/hooks/use-classroom"', JSON.stringify(useClassroomShimUrl))
    .replaceAll('"@/lib/connection-preferences"', JSON.stringify(connectionPreferencesShimUrl))
    .replaceAll('"@/components/transcript-list"', JSON.stringify(transcriptListShimUrl))
    .replaceAll('"@/lib/classroom-client"', JSON.stringify(wiredClientShimUrl))
    .replaceAll('"@/lib/classroom-polling"', JSON.stringify(pollingUrl))
    .replaceAll('"@/lib/export-recovery"', JSON.stringify(exportRecoveryUrl))
    .replaceAll('"@/lib/reauth"', JSON.stringify(reauthUrl))
    .replaceAll('"@/lib/semantic-translation"', JSON.stringify(semanticUrl))
    .replaceAll('"@/lib/transcript-search"', JSON.stringify(transcriptSearchUrl))
    .replaceAll('"@/lib/classroom-types"', JSON.stringify(typesUrl));

  const { default: RecordDetail } = await import(
    asModule(
      `import React from ${JSON.stringify(reactUrl)};\n` +
        ts.transpileModule(pageSource, {
          compilerOptions: {
            target: ts.ScriptTarget.ES2022,
            module: ts.ModuleKind.ES2022,
            jsx: ts.JsxEmit.React,
          },
        }).outputText,
    )
  );

  const container = fakeDoc.createElement("div");
  fakeDoc.body.appendChild(container);
  let root;

  const findBtn = (pred) =>
    findAll(container, (n) => n.tagName === "BUTTON" && pred(n))[0];
  const findInput = () =>
    findAll(container, (n) => n.tagName === "INPUT" && n.getAttribute("aria-label") === "课堂标题")[0];
  const findForm = () =>
    findAll(container, (n) => n.tagName === "FORM" && n.getAttribute("class") === "inline-title-form")[0];

  function reactPropsOf(node) {
    const key = Object.keys(node).find((k) => k.startsWith("__reactProps$"));
    return key ? node[key] : null;
  }

  async function triggerInlineRename(nextTitle) {
    const trigger = findBtn((b) => b.getAttribute("aria-label") === "重命名课堂");
    assert.ok(trigger, "expected inline rename trigger button");
    await act(async () => {
      trigger.click();
    });
    const input = findInput();
    assert.ok(input, "expected inline rename input");
    await act(async () => {
      input.value = nextTitle;
      reactPropsOf(input)?.onChange?.({ target: input, currentTarget: input });
    });
    const form = findForm();
    assert.ok(form, "expected inline rename form");
    await act(async () => {
      reactPropsOf(form)?.onSubmit?.({
        target: form,
        currentTarget: form,
        preventDefault() {},
      });
    });
  }

  try {
    root = createRoot(container);
    await act(async () => {
      root.render(h(RecordDetail));
    });
    assert.ok(capturedNotesProps, "expected NotesEditor to mount");
    assert.equal(capturedNotesProps.value, "Archived initial notes");

    // 1. Another tab appends a segment (server segments_revision -> 4) while we edit notes during debounce and rename.
    serverClassroom = { ...serverClassroom, segments_revision: 4 };
    serverSegments = [
      ...serverSegments,
      { id: "seg-1", offset_ms: 1000, english: "Other tab segment", chinese: "其他标签页原文" },
    ];

    await act(async () => {
      capturedNotesProps.onChange("Archived draft during debounce");
    });
    assert.equal(capturedNotesProps.dirty, true);

    await triggerInlineRename("Renamed Archived Lecture");

    // PATCH must flush first (rev 1 -> 2), then PUT uses rev 2 -> 3. Zero 409s, no draft duplication.
    const mutations1 = apiLog.filter((e) => e.method === "PATCH" || e.method === "PUT");
    assert.equal(mutations1.length, 2);
    assert.equal(mutations1[0].method, "PATCH");
    assert.equal(mutations1[0].body.revision, 1);
    assert.equal(mutations1[0].body.notes, "Archived draft during debounce");
    assert.equal(mutations1[1].method, "PUT");
    assert.equal(mutations1[1].body.revision, 2);
    assert.equal(mutations1[1].body.title, "Renamed Archived Lecture");
    assert.equal(capturedNotesProps.value, "Archived draft during debounce");
    assert.equal(capturedNotesProps.conflict, false);

    // 2. Intentional clear during debounce + rename with a 409 conflict & retry:
    //    First PUT hits 409, user clicks "刷新并重试", GET ?segments=0 returns segments_revision 4,
    //    PUT succeeds, intentional clear stays "", AND export still reloads unseen segment because local segments_revision stayed 1!
    await act(async () => {
      capturedNotesProps.onChange("");
    });
    assert.equal(capturedNotesProps.value, "");
    forceNextPut409 = true;
    await triggerInlineRename("Renamed After 409");

    // Verify 409 banner is shown with "刷新并重试" button and clear was already flushed cleanly.
    const retryRenameBtn = findBtn((b) => b.textContent.includes("刷新并重试"));
    assert.ok(retryRenameBtn, "expected 409 refresh-and-retry button");
    assert.equal(capturedNotesProps.value, "");
    assert.equal(capturedNotesProps.conflict, false);

    await act(async () => {
      retryRenameBtn.click();
    });

    assert.equal(serverClassroom.title, "Renamed After 409");
    assert.equal(serverClassroom.notes, "");
    assert.equal(capturedNotesProps.value, "");
    assert.equal(capturedNotesProps.conflict, false);

    // Export must poll with known.segmentsRevision === 1 (NOT 4!) and reload the unseen segment!
    const exportBtn = findBtn((b) => b.textContent.trim() === "导出");
    assert.ok(exportBtn, "expected export button");
    await act(async () => {
      exportBtn.click();
    });
    const confirmBtn = findBtn((b) => b.textContent.includes("确认下载"));
    assert.ok(confirmBtn, "expected export dialog confirm download button");
    await act(async () => {
      confirmBtn.click();
    });

    const pollEntry = apiLog.find((e) => e.method === "POLL");
    assert.ok(pollEntry, "expected export to poll for stale segments");
    assert.match(
      pollEntry.path,
      /knownSegmentsRevision=1\b/,
      "metadata PUT and 409 refresh must preserve local loaded segments_revision until segments refresh",
    );
    assert.equal(downloads.length, 1);
    assert.equal(downloads[0].data.segments.length, 2);
    assert.equal(downloads[0].data.segments[1].english, "Other tab segment");
    assert.equal(downloads[0].data.classroom.title, "Renamed After 409");
    assert.equal(downloads[0].data.classroom.notes, "");
  } finally {
    if (root) {
      await act(async () => {
        root.unmount();
      });
    }
    delete globalThis.__testArchRename;
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
    globalThis.HTMLElement = prevHTMLElement;
    globalThis.HTMLIFrameElement = prevHTMLIFrameElement;
    globalThis.IS_REACT_ACT_ENVIRONMENT = prevActEnv;
    globalThis.requestAnimationFrame = prevRAF;
  }
});

test("RecordDetail reads q and t query params on load, pre-fills search input, and jumps to matched timestamp across paginated segments", async () => {
  const { default: React, act } = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { fakeWindow, fakeDoc, FakeElement, FakeIFrameElement } = createFakeDom();

  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevHTMLElement = globalThis.HTMLElement;
  const prevHTMLIFrameElement = globalThis.HTMLIFrameElement;
  const prevActEnv = globalThis.IS_REACT_ACT_ENVIRONMENT;

  fakeWindow.location = { search: "?q=backpropagation&t=12000" };
  fakeWindow.setTimeout = setTimeout;
  fakeWindow.clearTimeout = clearTimeout;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.document = fakeDoc;
  globalThis.window = fakeWindow;
  globalThis.HTMLElement = FakeElement;
  globalThis.HTMLIFrameElement = FakeIFrameElement;

  const reactUrl = import.meta.resolve("react");
  const lucideUrl = import.meta.resolve("lucide-react");
  const h = React.createElement;

  const transcriptProps = [];
  globalThis.__testDeepLink = {
    readImpl: async () => ({
      classroom: makeClassroom(),
      analyses: [],
      segments: [],
      nextCursor: null,
    }),
    onTranscriptProps: (props) => transcriptProps.push(props),
  };

  const clientShimUrl = asModule(`
    export async function readFullClassroom(...args) {
      return globalThis.__testDeepLink.readImpl(...args);
    }
    export function downloadClassroom() {}
    export async function refreshClassroomIfStale(x) { return { ...x, changed: false, segmentsReloaded: false }; }
    export function isAuthRecoveryError() { return false; }
    export function toRecoveryError(e) { return { message: String(e?.message || e) }; }
  `);
  const nextNavShimUrl = asModule(`
    export function useParams() { return { id: "cls-deep" }; }
  `);
  const linkShimUrl = asModule(`
    import React from ${JSON.stringify(reactUrl)};
    export default function Link({ children, href, className }) {
      return React.createElement("a", { href, className }, children);
    }
  `);
  const shellShimUrl = asModule(`
    import React from ${JSON.stringify(reactUrl)};
    export function RecordsShell({ children }) {
      return React.createElement("div", { className: "shell" }, children);
    }
  `);
  const notesEditorShimUrl = asModule(`
    import React from ${JSON.stringify(reactUrl)};
    export function NotesEditor() {
      return React.createElement("div", { className: "notes-stub" });
    }
  `);
  const notesHookShimUrl = asModule(`
    import { useCallback, useState } from ${JSON.stringify(reactUrl)};
    export function useNotesAutosave() {
      const [draft, setDraft] = useState("");
      const loadClassroom = useCallback((cls) => setDraft(cls.notes || ""), []);
      const hasPendingWork = useCallback(() => false, []);
      const flush = useCallback(async () => true, []);
      return {
        draft, setDraft, saveState: "saved", dirty: false, error: "", conflict: null,
        saveNow: () => {}, discard: () => {}, loadClassroom, syncFromServer: () => true, hasPendingWork, flush,
      };
    }
  `);
  const switchShimUrl = asModule(`
    import React from ${JSON.stringify(reactUrl)};
    export function Switch({ checked, onCheckedChange }) {
      return React.createElement("button", { type: "button", onClick: () => onCheckedChange?.(!checked) });
    }
  `);
  const summaryShimUrl = asModule(`
    import React from ${JSON.stringify(reactUrl)};
    export function SummaryMarkdown({ content }) {
      return React.createElement("div", null, content);
    }
  `);
  const mcpShimUrl = asModule(`export function McpSummaryDialog() { return null; }`);
  const recoveryShimUrl = asModule(`export function RecoveryBanner() { return null; }`);
  const inlineTitleRenameShimUrl = asModule(`
    import React from ${JSON.stringify(reactUrl)};
    export function InlineTitleRename({ children }) {
      return React.createElement("div", { className: "inline-rename-stub" }, children);
    }
  `);
  const transcriptSearchBarShimUrl = asModule(`
    import React from ${JSON.stringify(reactUrl)};
    export function TranscriptSearchBar({ query, onQueryChange }) {
      return React.createElement("input", {
        type: "search",
        value: query,
        onChange: (e) => onQueryChange?.(e.target.value),
      });
    }
  `);
  const dialogShimUrl = asModule(`
    export function Dialog({ children }) { return children || null; }
    export function DialogContent({ children }) { return children || null; }
  `);
  const connectionSettingsShimUrl = asModule(`
    export function ConnectionSettings() { return null; }
  `);
  const summaryPanelActionsShimUrl = asModule(`
    export function SummaryActionControls() { return null; }
  `);
  const classroomSummaryHookShimUrl = asModule(`
    export function useClassroomSummary() {
      return {
        generating: false,
        progress: { characters: 0, thinking: false },
        error: null,
        missingKeyPrompt: false,
        hasKey: false,
        start: async () => {},
        stop: () => {},
        clearError: () => {},
        clearMissingKeyPrompt: () => {},
      };
    }
  `);
  const useClassroomShimUrl = asModule(`
    export const initialSettings = {
      geminiKey: "",
      deepseekKey: "",
      translationKeys: [],
      translationConcurrency: 2,
      translationStream: false,
      translationThinking: false,
      translationThinkingControl: false,
      translationUrl: "https://api.deepseek.com",
      translationProtocol: "deepseek",
      liveModel: "gemini-3.5-transcribe-live",
      translationModel: "deepseek-flash",
      deviceId: "",
      mode: "live",
      chunkModel: "gemini-3.5-transcribe",
    };
  `);
  const connectionPreferencesShimUrl = asModule(`
    export function readConnectionSettings(_storage, defaults) { return { ...defaults }; }
    export function saveConnectionSettings() {}
    export function clearConnectionSettings() {}
  `);
  const transcriptListShimUrl = asModule(`
    import React from ${JSON.stringify(reactUrl)};
    export function TranscriptList(props) {
      globalThis.__testDeepLink.onTranscriptProps({
        highlightedSegmentId: props.highlightedSegmentId,
        searchQuery: props.searchQuery,
        scrollTarget: props.scrollTarget,
      });
      return React.createElement("div", { className: "transcript-stub" }, String(props.segments.length));
    }
  `);
  const reauthUrl = asModule(await compileTs("../lib/reauth.ts"));
  const transcriptSearchUrl = asModule(
    (await compileTs("../lib/transcript-search.ts")).replaceAll(
      "@/lib/summary-markdown",
      summaryMarkdownLibUrl,
    ),
  );

  const exportDialogShimUrl = asModule(`
    export function ClassroomExportDialog() { return null; }
  `);
  const copyTranscriptShimUrl = asModule(`
    export function CopyTranscriptButton() { return null; }
  `);
  const recordAudioPlayerHookShimUrl = asModule(`
    export function useRecordAudioPlayer() {
      return {
        audioLoaded: false,
        hasAudio: false,
        currentSrc: "",
        playing: false,
        currentAudioMs: 0,
        durationMs: 0,
        playbackRate: 1,
        activeAudioSegmentId: null,
        deleting: false,
        attaching: false,
        warning: null,
        dismissWarning() {},
        togglePlay() {},
        seekToTimelineMs() {},
        seekToAudioMs() {},
        skipSeconds() {},
        cycleSpeed() {},
        downloadAudio() {},
        async deleteAudio() {},
        async attachLocalFile() {},
        audioHandlers: {
          onTimeUpdate() {},
          onLoadedMetadata() {},
          onCanPlay() {},
          onPlay() {},
          onPause() {},
          onEnded() {},
        },
      };
    }
  `);
  const recordAudioPlayerShimUrl = asModule(`
    export function RecordAudioPlayer() { return null; }
    export function MissingAudioPrompt() { return null; }
  `);
  let pageSource = await readFile(
    new URL("../app/records/[id]/page.tsx", import.meta.url),
    "utf8",
  );
  pageSource = pageSource
    .replace(/^"use client";\s*/m, "")
    .replaceAll('"react"', JSON.stringify(reactUrl))
    .replaceAll('"lucide-react"', JSON.stringify(lucideUrl))
    .replaceAll('"next/navigation"', JSON.stringify(nextNavShimUrl))
    .replaceAll('"@/components/classroom-link"', JSON.stringify(linkShimUrl))
    .replaceAll('"@/components/record-audio-player"', JSON.stringify(recordAudioPlayerShimUrl))
    .replaceAll('"@/hooks/use-record-audio-player"', JSON.stringify(recordAudioPlayerHookShimUrl))
    .replaceAll('"@/components/ui/switch"', JSON.stringify(switchShimUrl))
    .replaceAll('"@/components/ui/dialog"', JSON.stringify(dialogShimUrl))
    .replaceAll('"@/components/classroom-export-dialog"', JSON.stringify(exportDialogShimUrl))
    .replaceAll('"@/components/connection-settings"', JSON.stringify(connectionSettingsShimUrl))
    .replaceAll('"@/components/copy-transcript-button"', JSON.stringify(copyTranscriptShimUrl))
    .replaceAll('"@/components/inline-title-rename"', JSON.stringify(inlineTitleRenameShimUrl))
    .replaceAll('"@/components/mcp-summary-dialog"', JSON.stringify(mcpShimUrl))
    .replaceAll('"@/components/summary-markdown"', JSON.stringify(summaryShimUrl))
    .replaceAll(
      '"@/components/summary-card"',
      JSON.stringify(
        asModule(
          `import React from ${JSON.stringify(reactUrl)}; export function SummaryCard({ analysis }) { return React.createElement("article", { className: "record-analysis" }, React.createElement("h3", null, analysis.title), React.createElement("div", { className: "summary-markdown" }, analysis.content)); }`,
        ),
      ),
    )
    .replaceAll(
      '"@/lib/summary-markdown"',
      JSON.stringify(
        asModule("export function collectSummaryMarkdownTimestampOffsets() { return new Set(); }"),
      ),
    )
    .replaceAll('"@/components/summary-panel-actions"', JSON.stringify(summaryPanelActionsShimUrl))
    .replaceAll(
      '"@/components/lecture-chat-panel"',
      JSON.stringify(asModule("export function LectureChatPanel() { return null; }")),
    )
    .replaceAll(
      '"@/components/lecture-chat-container"',
      JSON.stringify(asModule("export function LectureChatContainer() { return null; }")),
    )
    .replaceAll('"@/components/transcript-search-bar"', JSON.stringify(transcriptSearchBarShimUrl))
    .replaceAll('"@/components/notes-editor"', JSON.stringify(notesEditorShimUrl))
    .replaceAll('"@/components/recovery-banner"', JSON.stringify(recoveryShimUrl))
    .replaceAll('"@/components/records-shell"', JSON.stringify(shellShimUrl))
    .replaceAll('"@/hooks/use-notes-autosave"', JSON.stringify(notesHookShimUrl))
    .replaceAll('"@/hooks/use-classroom-summary"', JSON.stringify(classroomSummaryHookShimUrl))
    .replaceAll(
      '"@/hooks/use-classroom-chat"',
      JSON.stringify(
        asModule(
          "export function useClassroomChat() { return { messages: [], loadingHistory: false, sending: false, clearing: false, pendingQuestion: null, streamingContent: '', thinking: false, error: null, missingKeyPrompt: false, hasKey: false, send: async () => false, stop() {}, clear: async () => {}, clearError() {} }; }",
        ),
      ),
    )
    .replaceAll(
      '"@/hooks/use-segment-editor"',
      JSON.stringify(
        asModule(
          "export function useSegmentEditor() { return { activeEdit: null, retranslatePrompt: null, isSegmentEditable: () => false, startEdit() {}, updateDraft() {}, cancelEdit() {}, commitEdit: async () => true, retryCommit: async () => true, dismissError() {}, triggerRetranslate: async () => {}, dismissRetranslate() {}, hasActiveEdit: () => false }; }",
        ),
      ),
    )
    .replaceAll(
      '"@/lib/segment-edit"',
      JSON.stringify(
        asModule(
          "export function applyLocalSegmentEdit(rows) { return rows; } export function applyOptimisticSegmentEdit(rows) { return { segments: rows, patch: null }; } export function revertOptimisticSegmentEdit(rows) { return rows; } export function applyTokenGuardedSegmentPatch(rows) { return rows; } export function patchRowBookmark(row) { return row; } export function patchRowSpeaker(row) { return row; } export async function patchSegmentBookmark() { return { segment: {}, cleared_segment_ids: [], segments_revision: 0 }; } export function patchSegmentRows(rows) { return rows; } export async function patchSegmentSpeaker() { return { segment: {}, cleared_segment_ids: [], segments_revision: 0 }; } export function pruneSupersededPendingEntries() { return []; } export function resolveSegmentGroupTargetIds(seg) { return [seg.id]; } export function rollbackTokenGuardedSegmentPatch(rows) { return rows; } export function snapshotConfirmedSegmentValues() { return new Map(); }",
        ),
      ),
    )
    .replaceAll('"@/hooks/use-classroom"', JSON.stringify(useClassroomShimUrl))
    .replaceAll('"@/lib/connection-preferences"', JSON.stringify(connectionPreferencesShimUrl))
    .replaceAll('"@/components/transcript-list"', JSON.stringify(transcriptListShimUrl))
    .replaceAll('"@/lib/classroom-client"', JSON.stringify(clientShimUrl))
    .replaceAll('"@/lib/classroom-polling"', JSON.stringify(pollingUrl))
    .replaceAll('"@/lib/export-recovery"', JSON.stringify(exportRecoveryUrl))
    .replaceAll('"@/lib/reauth"', JSON.stringify(reauthUrl))
    .replaceAll('"@/lib/semantic-translation"', JSON.stringify(semanticUrl))
    .replaceAll('"@/lib/transcript-search"', JSON.stringify(transcriptSearchUrl))
    .replaceAll('"@/lib/classroom-types"', JSON.stringify(typesUrl));

  const compiledPage = ts.transpileModule(pageSource, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ES2022,
      jsx: ts.JsxEmit.React,
    },
  }).outputText;
  const { default: RecordDetail } = await import(
    asModule(`import React from ${JSON.stringify(reactUrl)};\n${compiledPage}`)
  );

  const container = fakeDoc.createElement("div");
  fakeDoc.body.appendChild(container);
  let root;

  try {
    let resolvePage2;
    globalThis.__testDeepLink.readImpl = async (_id, _signal, options) => {
      const seg0 = {
        seq: 1,
        id: "seg-early",
        offset_ms: 1000,
        english: "Intro sentence.",
        chinese: "开场白。",
        translation_group: [],
      };
      const segTarget = {
        seq: 2,
        id: "seg-target",
        offset_ms: 12000,
        english: "We compute gradients using backpropagation here.",
        chinese: "这里使用反向传播计算梯度。",
        translation_group: [],
      };
      options?.onProgress?.(
        {
          classroom: makeClassroom({ id: "cls-deep" }),
          analyses: [],
          segments: [seg0],
          nextCursor: 1,
        },
        { pagesLoaded: 1, complete: false },
      );
      await new Promise((resolve) => {
        resolvePage2 = resolve;
      });
      const full = {
        classroom: makeClassroom({ id: "cls-deep" }),
        analyses: [],
        segments: [seg0, segTarget],
        nextCursor: null,
      };
      options?.onProgress?.(full, { pagesLoaded: 2, complete: true });
      return full;
    };

    root = createRoot(container);
    await act(async () => {
      root.render(h(RecordDetail));
    });

    // Search input must be pre-filled with q=backpropagation
    const searchInput = findAll(
      container,
      (n) =>
        n.tagName === "INPUT" &&
        (n.type === "search" || n.getAttribute("type") === "search"),
    )[0];
    assert.ok(searchInput, "Expected transcript search input");
    assert.equal(searchInput.value, "backpropagation");

    // Target timestamp 12000ms has not arrived on page 1 yet (max offset is 1000ms)
    const beforePage2 = transcriptProps.at(-1);
    assert.equal(beforePage2?.searchQuery, "backpropagation");
    assert.equal(beforePage2?.highlightedSegmentId, null);

    // Page 2 arrives with offset_ms=12000 -> must highlight and scroll to seg-target
    await act(async () => {
      resolvePage2();
    });

    const afterPage2 = transcriptProps.at(-1);
    assert.equal(afterPage2?.searchQuery, "backpropagation");
    assert.equal(afterPage2?.highlightedSegmentId, "seg-target");
    assert.equal(afterPage2?.scrollTarget?.segmentId, "seg-target");
  } finally {
    if (root) {
      await act(async () => {
        root.unmount();
      });
    }
    delete globalThis.__testDeepLink;
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
    globalThis.HTMLElement = prevHTMLElement;
    globalThis.HTMLIFrameElement = prevHTMLIFrameElement;
    globalThis.IS_REACT_ACT_ENVIRONMENT = prevActEnv;
  }
});

test("api() enforces 55s timeout even when options.signal is passed and preserves AbortError on caller cancel (with and without AbortSignal.any)", async () => {
  const origFetch = globalThis.fetch;
  const origAny = AbortSignal.any;
  const origTimeout = AbortSignal.timeout;

  try {
    // 1. With AbortSignal.any present: timeout triggers ApiError(0, timeout message) even when options.signal is supplied.
    let timeoutArgMs;
    AbortSignal.timeout = (ms) => {
      timeoutArgMs = ms;
      return origTimeout.call(AbortSignal, 25);
    };
    const caller1 = new AbortController();
    globalThis.fetch = (_url, init) =>
      new Promise((_resolve, reject) => {
        const keepAlive = setTimeout(() => {}, 1000);
        init.signal.addEventListener(
          "abort",
          () => {
            clearTimeout(keepAlive);
            reject(init.signal.reason ?? new Error("aborted"));
          },
          { once: true },
        );
      });

    await assert.rejects(
      () => api("/api/gemini/token", { signal: caller1.signal }),
      (err) =>
        err instanceof ApiError &&
        err.status === 0 &&
        err.message === "请求超时，请检查网络后重试。",
    );
    assert.equal(timeoutArgMs, 55000);
    assert.equal(caller1.signal.aborted, false);

    // 2. With AbortSignal.any present: caller abort before timeout throws AbortError.
    AbortSignal.timeout = () => origTimeout.call(AbortSignal, 5000);
    const caller2 = new AbortController();
    globalThis.fetch = (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener(
          "abort",
          () => reject(init.signal.reason ?? new Error("aborted")),
          { once: true },
        );
        setTimeout(() => caller2.abort(), 10);
      });

    await assert.rejects(
      () => api("/api/gemini/token", { signal: caller2.signal }),
      (err) => err?.name === "AbortError",
    );

    // 3. Fallback when AbortSignal.any is absent: manual AbortController times out with ApiError(0, timeout message).
    AbortSignal.any = undefined;
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    let fallbackDelay;
    const clearedIds = [];
    const scheduledIds = [];
    globalThis.setTimeout = (fn, ms, ...args) => {
      fallbackDelay = ms;
      const id = origSetTimeout(fn, ms === 55000 ? 25 : ms, ...args);
      scheduledIds.push(id);
      return id;
    };
    globalThis.clearTimeout = (id) => {
      clearedIds.push(id);
      return origClearTimeout(id);
    };

    try {
      const caller3 = new AbortController();
      globalThis.fetch = (_url, init) =>
        new Promise((_resolve, reject) => {
          init.signal.addEventListener(
            "abort",
            () => reject(init.signal.reason ?? new Error("aborted")),
            { once: true },
          );
        });

      await assert.rejects(
        () => api("/api/gemini/token", { signal: caller3.signal }),
        (err) =>
          err instanceof ApiError &&
          err.status === 0 &&
          err.message === "请求超时，请检查网络后重试。",
      );
      assert.equal(fallbackDelay, 55000);
      assert.equal(caller3.signal.aborted, false);
      assert.ok(
        clearedIds.includes(scheduledIds.at(-1)),
        "expected fallback timeout timer to be cleared on settlement",
      );

      // 4. Fallback when AbortSignal.any is absent: caller abort before timeout throws AbortError and clears timer.
      const caller4 = new AbortController();
      globalThis.setTimeout = (fn, ms, ...args) => {
        const id = origSetTimeout(fn, ms, ...args);
        scheduledIds.push(id);
        return id;
      };
      globalThis.fetch = (_url, init) =>
        new Promise((_resolve, reject) => {
          init.signal.addEventListener(
            "abort",
            () => reject(init.signal.reason ?? new Error("aborted")),
            { once: true },
          );
          origSetTimeout(() => caller4.abort(), 10);
        });

      await assert.rejects(
        () => api("/api/gemini/token", { signal: caller4.signal }),
        (err) => err?.name === "AbortError",
      );
      assert.ok(
        clearedIds.includes(scheduledIds.at(-1)),
        "expected fallback timeout timer to be cleared on caller abort",
      );
    } finally {
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
    }
  } finally {
    AbortSignal.any = origAny;
    AbortSignal.timeout = origTimeout;
    globalThis.fetch = origFetch;
  }
});

test("api() cleans up fallback timeout timers and abort listeners when a request succeeds before 55s", async () => {
  const origFetch = globalThis.fetch;
  const origAny = AbortSignal.any;
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;

  const activeTimers = new Set();
  let addedListeners = 0;
  let removedListeners = 0;

  AbortSignal.any = undefined;
  globalThis.setTimeout = (fn, ms, ...args) => {
    const id = origSetTimeout(fn, ms, ...args);
    activeTimers.add(id);
    return id;
  };
  globalThis.clearTimeout = (id) => {
    activeTimers.delete(id);
    return origClearTimeout(id);
  };
  globalThis.fetch = async () => jsonResponse({ ok: true });

  const caller = new AbortController();
  const origAdd = caller.signal.addEventListener.bind(caller.signal);
  const origRemove = caller.signal.removeEventListener.bind(caller.signal);
  caller.signal.addEventListener = (...args) => {
    addedListeners++;
    return origAdd(...args);
  };
  caller.signal.removeEventListener = (...args) => {
    removedListeners++;
    return origRemove(...args);
  };

  try {
    const data = await api("/api/health", { signal: caller.signal });
    assert.deepEqual(data, { ok: true });
    assert.equal(
      activeTimers.size,
      0,
      "expected timeout timer to be cleared immediately after request succeeds",
    );
    assert.equal(addedListeners, 1);
    assert.equal(
      removedListeners,
      1,
      "expected caller abort listener to be removed after request succeeds",
    );
  } finally {
    AbortSignal.any = origAny;
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
    globalThis.fetch = origFetch;
  }
});

test("api() keeps cancellation active through response.json() for stalled bodies on initial and 401 retry requests (native AbortSignal.any and fallback)", async () => {
  const origFetch = globalThis.fetch;
  const origAny = AbortSignal.any;
  const origTimeout = AbortSignal.timeout;
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  const origLocation = globalThis.location;

  function stalledBodyResponse(signal, status = 200) {
    const stream = new ReadableStream({
      start(controller) {
        const keepAlive = origSetTimeout(() => {}, 1000);
        const onAbort = () => {
          origClearTimeout(keepAlive);
          controller.error(
            signal.reason ??
              Object.assign(new Error("aborted"), { name: "AbortError" }),
          );
        };
        if (signal.aborted) {
          onAbort();
        } else {
          signal.addEventListener("abort", onAbort, { once: true });
        }
      },
    });
    return new Response(stream, {
      status,
      headers: { "Content-Type": "application/json" },
    });
  }

  for (const useNativeAny of [true, false]) {
    const modeLabel = useNativeAny ? "native AbortSignal.any" : "fallback";
    const activeTimers = new Set();

    try {
      AbortSignal.any = useNativeAny ? origAny : undefined;
      globalThis.location = {
        protocol: "http:",
        hostname: "127.0.0.1",
      };

      const instrumentFallbackTimers = (accelerateApiTimeout) => {
        globalThis.setTimeout = (fn, ms, ...args) => {
          const delay = accelerateApiTimeout && ms === 55000 ? 25 : ms;
          const id = origSetTimeout(
            (...cbArgs) => {
              activeTimers.delete(id);
              fn(...cbArgs);
            },
            delay,
            ...args,
          );
          activeTimers.add(id);
          return id;
        };
        globalThis.clearTimeout = (id) => {
          activeTimers.delete(id);
          return origClearTimeout(id);
        };
      };

      const trackCallerListeners = (caller) => {
        const counts = { added: 0, removed: 0 };
        const origAdd = caller.signal.addEventListener.bind(caller.signal);
        const origRemove = caller.signal.removeEventListener.bind(
          caller.signal,
        );
        caller.signal.addEventListener = (...args) => {
          counts.added++;
          return origAdd(...args);
        };
        caller.signal.removeEventListener = (...args) => {
          counts.removed++;
          return origRemove(...args);
        };
        return counts;
      };

      // 1. Initial 200 headers + stalled body -> caller cancellation throws AbortError.
      AbortSignal.timeout = () => origTimeout.call(AbortSignal, 5000);
      if (!useNativeAny) instrumentFallbackTimers(false);
      const callerCancel = new AbortController();
      const cancelListeners = trackCallerListeners(callerCancel);
      globalThis.fetch = async (_url, init) => {
        origSetTimeout(() => callerCancel.abort(), 15);
        return stalledBodyResponse(init.signal, 200);
      };

      await assert.rejects(
        () => api("/api/gemini/token", { signal: callerCancel.signal }),
        (err) => err?.name === "AbortError",
        `${modeLabel}: expected AbortError on caller cancellation during stalled body`,
      );
      if (!useNativeAny) {
        assert.equal(activeTimers.size, 0, `${modeLabel}: timer leak on cancel`);
        assert.equal(cancelListeners.added, 1);
        assert.equal(cancelListeners.removed, 1);
      }

      // 2. Initial 200 headers + stalled body -> accelerated timeout throws ApiError(0, timeout).
      AbortSignal.timeout = () => origTimeout.call(AbortSignal, 25);
      if (!useNativeAny) instrumentFallbackTimers(true);
      const callerTimeout = new AbortController();
      const timeoutListeners = trackCallerListeners(callerTimeout);
      globalThis.fetch = async (_url, init) =>
        stalledBodyResponse(init.signal, 200);

      await assert.rejects(
        () => api("/api/gemini/token", { signal: callerTimeout.signal }),
        (err) =>
          err instanceof ApiError &&
          err.status === 0 &&
          err.message === "请求超时，请检查网络后重试。",
        `${modeLabel}: expected ApiError(0) on timeout during stalled body`,
      );
      assert.equal(callerTimeout.signal.aborted, false);
      if (!useNativeAny) {
        assert.equal(
          activeTimers.size,
          0,
          `${modeLabel}: timer leak on timeout`,
        );
        assert.equal(timeoutListeners.added, 1);
        assert.equal(timeoutListeners.removed, 1);
      }

      // 3. 401 retry -> 200 headers + stalled body -> caller cancellation throws AbortError.
      AbortSignal.timeout = () => origTimeout.call(AbortSignal, 5000);
      if (!useNativeAny) instrumentFallbackTimers(false);
      const retryCallerCancel = new AbortController();
      const retryCancelListeners = trackCallerListeners(retryCallerCancel);
      let retryCancelApiCalls = 0;
      let retryCancelReauthCalls = 0;
      globalThis.fetch = async (url, init) => {
        const u = String(url);
        if (u.startsWith("/signin-with-chatgpt")) {
          retryCancelReauthCalls++;
          return new Response(null, { status: 200 });
        }
        retryCancelApiCalls++;
        if (retryCancelApiCalls === 1) {
          return jsonResponse({ error: "请先登录" }, 401);
        }
        origSetTimeout(() => retryCallerCancel.abort(), 15);
        return stalledBodyResponse(init.signal, 200);
      };

      await assert.rejects(
        () => api("/api/gemini/token", { signal: retryCallerCancel.signal }),
        (err) => err?.name === "AbortError",
        `${modeLabel}: expected AbortError on caller cancellation during 401 retry stalled body`,
      );
      assert.equal(retryCancelReauthCalls, 1);
      assert.equal(retryCancelApiCalls, 2);
      if (!useNativeAny) {
        assert.equal(
          activeTimers.size,
          0,
          `${modeLabel}: timer leak on 401 retry cancel`,
        );
        assert.equal(retryCancelListeners.added, 2);
        assert.equal(retryCancelListeners.removed, 2);
      }

      // 4. 401 retry -> 200 headers + stalled body -> accelerated timeout throws ApiError(0, timeout).
      AbortSignal.timeout = () => origTimeout.call(AbortSignal, 25);
      if (!useNativeAny) instrumentFallbackTimers(true);
      const retryCallerTimeout = new AbortController();
      const retryTimeoutListeners = trackCallerListeners(retryCallerTimeout);
      let retryTimeoutApiCalls = 0;
      let retryTimeoutReauthCalls = 0;
      globalThis.fetch = async (url, init) => {
        const u = String(url);
        if (u.startsWith("/signin-with-chatgpt")) {
          retryTimeoutReauthCalls++;
          return new Response(null, { status: 200 });
        }
        retryTimeoutApiCalls++;
        if (retryTimeoutApiCalls === 1) {
          return jsonResponse({ error: "请先登录" }, 401);
        }
        return stalledBodyResponse(init.signal, 200);
      };

      await assert.rejects(
        () => api("/api/gemini/token", { signal: retryCallerTimeout.signal }),
        (err) =>
          err instanceof ApiError &&
          err.status === 0 &&
          err.message === "请求超时，请检查网络后重试。",
        `${modeLabel}: expected ApiError(0) on timeout during 401 retry stalled body`,
      );
      assert.equal(retryTimeoutReauthCalls, 1);
      assert.equal(retryTimeoutApiCalls, 2);
      assert.equal(retryCallerTimeout.signal.aborted, false);
      if (!useNativeAny) {
        assert.equal(
          activeTimers.size,
          0,
          `${modeLabel}: timer leak on 401 retry timeout`,
        );
        assert.equal(retryTimeoutListeners.added, 2);
        assert.equal(retryTimeoutListeners.removed, 2);
      }
    } finally {
      AbortSignal.any = origAny;
      AbortSignal.timeout = origTimeout;
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
      globalThis.fetch = origFetch;
      if (origLocation === undefined) {
        delete globalThis.location;
      } else {
        globalThis.location = origLocation;
      }
    }
  }
});

test("buildClassroomExport serializes Markdown, TXT, SRT, VTT, CSV, JSON, and HTML with filtering, escaping, cue ordering, and partial notices", () => {
  const sampleData = {
    classroom: {
      title: 'CS 101: Quicksort <script>alert("x")</script>',
      notes: 'Focus on O(n log n), "pivot", & <in-place>\nLine 2',
    },
    segments: [
      {
        id: "seg-2",
        offset_ms: 17100,
        english: "In the average case, it runs in O(n log n) time.",
        chinese: "在平均情况下，它的运行时间为 O(n log n)。",
      },
      {
        id: "seg-1",
        offset_ms: 12400,
        english: 'Today we\'ll analyze "quicksort" & mergesort.',
        chinese: "今天我们来分析快速排序与归并排序。",
      },
      {
        id: "seg-3",
        offset_ms: 3661500,
        english: "Finally, worst case is O(n^2).",
        chinese: "最后，最坏情况为 O(n^2)。",
      },
    ],
    analyses: [
      {
        id: "a-1",
        classroom_id: "cls-1",
        title: "AI Summary <1>",
        content: 'Key point: "divide, conquer" & pivot',
        created_at: "2026-01-01T00:10:00Z",
      },
    ],
    nextCursor: null,
  };

  // Filename sanitization
  assert.equal(
    sanitizeExportFilename('CS 101: "Test"/A?B*.. ', "srt", false),
    "CS 101- -Test--A-B-.srt",
  );
  assert.equal(sanitizeExportFilename("   ", "md", true), "课堂导出-部分.md");

  // Subtitle timestamp formatting
  assert.equal(formatSubtitleTimestamp(12400, ","), "00:00:12,400");
  assert.equal(formatSubtitleTimestamp(3661500, "."), "01:01:01.500");
  assert.equal(formatSubtitleTimestamp(-500, ","), "00:00:00,000");

  // 1. Markdown: section filtering + language + timestamp toggle
  const mdNotesAndSummaryOnly = buildClassroomExport(sampleData, {
    format: "md",
    sections: { transcript: false, notes: true, summaries: true },
  });
  assert.equal(mdNotesAndSummaryOnly.extension, "md");
  assert.doesNotMatch(mdNotesAndSummaryOnly.content, /Today we'll analyze/);
  assert.match(mdNotesAndSummaryOnly.content, /## 我的笔记/);
  assert.match(mdNotesAndSummaryOnly.content, /## AI Summary <1>/);

  const mdEnNoTs = buildClassroomExport(sampleData, {
    format: "md",
    sections: { transcript: true, notes: false, summaries: false },
    language: "en",
    includeTimestamps: false,
  });
  assert.match(mdEnNoTs.content, /Today we'll analyze/);
  assert.doesNotMatch(mdEnNoTs.content, /今天我们来分析/);
  assert.doesNotMatch(mdEnNoTs.content, /\[00:12\]/);
  assert.doesNotMatch(mdEnNoTs.content, /## 我的笔记/);

  // 2. Plain text
  const txtPartial = buildClassroomExport(sampleData, {
    format: "txt",
    language: "zh",
    includeTimestamps: true,
    partial: true,
  });
  assert.equal(txtPartial.extension, "txt");
  assert.match(txtPartial.filename, /-部分\.txt$/);
  assert.match(txtPartial.content, /尚未完整读取/);
  assert.match(txtPartial.content, /\[00:12\] 今天我们来分析快速排序与归并排序。/);
  assert.doesNotMatch(txtPartial.content, /Today we'll analyze/);
  assert.match(txtPartial.content, /=== 我的笔记 ===/);
  assert.match(txtPartial.content, /=== AI Summary <1> ===/);

  // 3. SRT: sorted by offset_ms, end from next segment, deterministic fallback for final cue
  const srt = buildClassroomExport(sampleData, {
    format: "srt",
    language: "bilingual",
  });
  assert.equal(srt.extension, "srt");
  assert.equal(srt.mimeType, "application/x-subrip;charset=utf-8");
  const srtBlocks = srt.content.split("\n\n");
  assert.equal(srtBlocks.length, 3);
  assert.match(
    srtBlocks[0],
    /^1\n00:00:12,400 --> 00:00:17,100\nToday we'll analyze "quicksort" & mergesort\.\n今天我们来分析快速排序与归并排序。$/,
  );
  assert.match(
    srtBlocks[1],
    /^2\n00:00:17,100 --> 01:01:01,500\nIn the average case/,
  );
  assert.match(
    srtBlocks[2],
    new RegExp(
      `^3\\n01:01:01,500 --> ${formatSubtitleTimestamp(3661500 + DEFAULT_CUE_DURATION_MS, ",")}\\nFinally, worst case`,
    ),
  );

  // 4. WebVTT: WEBVTT header, dot ms, partial NOTE block, English-only cues
  const vtt = buildClassroomExport(sampleData, {
    format: "vtt",
    language: "en",
    partial: true,
  });
  assert.equal(vtt.extension, "vtt");
  assert.ok(vtt.content.startsWith("WEBVTT\n\nNOTE 注意：课堂转写尚未完整读取"));
  assert.match(vtt.content, /00:00:12\.400 --> 00:00:17\.100/);
  assert.doesNotMatch(vtt.content, /今天我们来分析/);

  // 4b. SRT & WebVTT timing edge cases: equal timestamps, trailing merged groups, empty rows
  const parseSubtitleBounds = (content, separator) => {
    const escapedSep = separator === "." ? "\\." : ",";
    const tsRe = new RegExp(
      `^(\\d{2}):(\\d{2}):(\\d{2})${escapedSep}(\\d{3}) --> (\\d{2}):(\\d{2}):(\\d{2})${escapedSep}(\\d{3})$`,
    );
    const toMs = (h, m, s, ms) =>
      ((Number(h) * 60 + Number(m)) * 60 + Number(s)) * 1000 + Number(ms);
    const bounds = [];
    for (const line of content.split("\n")) {
      const match = line.match(tsRe);
      if (match) {
        bounds.push({
          startMs: toMs(match[1], match[2], match[3], match[4]),
          endMs: toMs(match[5], match[6], match[7], match[8]),
        });
      }
    }
    return bounds;
  };
  const assertMonotonicNonOverlapping = (bounds) => {
    for (let i = 0; i < bounds.length; i++) {
      assert.ok(
        bounds[i].startMs < bounds[i].endMs,
        `cue ${i + 1} startMs (${bounds[i].startMs}) < endMs (${bounds[i].endMs})`,
      );
      if (i > 0) {
        assert.ok(
          bounds[i - 1].endMs <= bounds[i].startMs,
          `cue ${i} endMs (${bounds[i - 1].endMs}) <= cue ${i + 1} startMs (${bounds[i].startMs})`,
        );
      }
    }
  };

  // Equal-timestamp run followed by a later cue (1000, 1000, 2000 ms)
  const tiedRunData = {
    ...sampleData,
    segments: [
      { id: "t1", offset_ms: 1000, english: "First line.", chinese: "第一句。" },
      { id: "t2", offset_ms: 1000, english: "Second line.", chinese: "第二句。" },
      { id: "t3", offset_ms: 2000, english: "Third line.", chinese: "第三句。" },
    ],
  };
  const tiedSrt = buildClassroomExport(tiedRunData, {
    format: "srt",
    language: "bilingual",
  });
  const tiedSrtBounds = parseSubtitleBounds(tiedSrt.content, ",");
  assert.deepEqual(tiedSrtBounds, [
    { startMs: 1000, endMs: 1500 },
    { startMs: 1500, endMs: 2000 },
    { startMs: 2000, endMs: 2000 + DEFAULT_CUE_DURATION_MS },
  ]);
  assertMonotonicNonOverlapping(tiedSrtBounds);
  const tiedVtt = buildClassroomExport(tiedRunData, {
    format: "vtt",
    language: "bilingual",
  });
  const tiedVttBounds = parseSubtitleBounds(tiedVtt.content, ".");
  assert.deepEqual(tiedVttBounds, tiedSrtBounds);
  assertMonotonicNonOverlapping(tiedVttBounds);

  // Tight tied run with fewer milliseconds than cues (3 cues at 1000 ms before 1001 ms)
  // Combines simultaneous cues into a single positive-duration cue preserving all lines
  const tightTiedData = {
    ...sampleData,
    segments: [
      { id: "k1", offset_ms: 1000, english: "One.", chinese: "一。" },
      { id: "k2", offset_ms: 1000, english: "Two.", chinese: "二。" },
      { id: "k3", offset_ms: 1000, english: "Three.", chinese: "三。" },
      { id: "k4", offset_ms: 1001, english: "Four.", chinese: "四。" },
    ],
  };
  const tightSrt = buildClassroomExport(tightTiedData, {
    format: "srt",
    language: "en",
  });
  const tightSrtBounds = parseSubtitleBounds(tightSrt.content, ",");
  assert.deepEqual(tightSrtBounds, [
    { startMs: 1000, endMs: 1001 },
    { startMs: 1001, endMs: 1001 + DEFAULT_CUE_DURATION_MS },
  ]);
  assertMonotonicNonOverlapping(tightSrtBounds);
  assert.equal(
    tightSrt.content,
    [
      "1\n00:00:01,000 --> 00:00:01,001\nOne.\nTwo.\nThree.",
      "2\n00:00:01,001 --> 00:00:05,001\nFour.",
    ].join("\n\n"),
  );

  const tightVtt = buildClassroomExport(tightTiedData, {
    format: "vtt",
    language: "en",
  });
  const tightVttBounds = parseSubtitleBounds(tightVtt.content, ".");
  assert.deepEqual(tightVttBounds, tightSrtBounds);
  assertMonotonicNonOverlapping(tightVttBounds);
  assert.equal(
    tightVtt.content,
    [
      "WEBVTT",
      "1\n00:00:01.000 --> 00:00:01.001\nOne.\nTwo.\nThree.",
      "2\n00:00:01.001 --> 00:00:05.001\nFour.",
    ].join("\n\n"),
  );

  // Exact 1 ms per cue boundary (2 cues at 1000 ms before 1002 ms) stays split with positive duration
  const exactMsPerCueData = {
    ...sampleData,
    segments: [
      { id: "ex1", offset_ms: 1000, english: "First.", chinese: "一。" },
      { id: "ex2", offset_ms: 1000, english: "Second.", chinese: "二。" },
      { id: "ex3", offset_ms: 1002, english: "Third.", chinese: "三。" },
    ],
  };
  const exactSrtBounds = parseSubtitleBounds(
    buildClassroomExport(exactMsPerCueData, { format: "srt", language: "en" }).content,
    ",",
  );
  assert.deepEqual(exactSrtBounds, [
    { startMs: 1000, endMs: 1001 },
    { startMs: 1001, endMs: 1002 },
    { startMs: 1002, endMs: 1002 + DEFAULT_CUE_DURATION_MS },
  ]);
  assertMonotonicNonOverlapping(exactSrtBounds);
  const exactVttBounds = parseSubtitleBounds(
    buildClassroomExport(exactMsPerCueData, { format: "vtt", language: "en" }).content,
    ".",
  );
  assert.deepEqual(exactVttBounds, exactSrtBounds);
  assertMonotonicNonOverlapping(exactVttBounds);

  // Trailing tied run (two cues at 1000 ms with no following cue)
  const trailingTiedData = {
    ...sampleData,
    segments: [
      { id: "tr1", offset_ms: 1000, english: "Alpha.", chinese: "甲。" },
      { id: "tr2", offset_ms: 1000, english: "Beta.", chinese: "乙。" },
    ],
  };
  const trailingTiedBounds = parseSubtitleBounds(
    buildClassroomExport(trailingTiedData, { format: "vtt", language: "en" }).content,
    ".",
  );
  assert.deepEqual(trailingTiedBounds, [
    { startMs: 1000, endMs: 1000 + DEFAULT_CUE_DURATION_MS },
    {
      startMs: 1000 + DEFAULT_CUE_DURATION_MS,
      endMs: 1000 + 2 * DEFAULT_CUE_DURATION_MS,
    },
  ]);
  assertMonotonicNonOverlapping(trailingTiedBounds);

  // Trailing multi-fragment merged translation_group (1000, 6000, 11000 ms)
  const mergedTrailingData = {
    ...sampleData,
    segments: [
      {
        id: "m1",
        offset_ms: 1000,
        english: "Part one",
        chinese: "合并后的完整译文。",
        translation_group: ["m1", "m2", "m3"],
      },
      {
        id: "m2",
        offset_ms: 6000,
        english: "part two",
        chinese: "",
        translation_group: ["m1", "m2", "m3"],
      },
      {
        id: "m3",
        offset_ms: 11000,
        english: "part three.",
        chinese: "",
        translation_group: ["m1", "m2", "m3"],
      },
    ],
  };
  const mergedSrt = buildClassroomExport(mergedTrailingData, {
    format: "srt",
    language: "bilingual",
  });
  assert.deepEqual(parseSubtitleBounds(mergedSrt.content, ","), [
    { startMs: 1000, endMs: 11000 + DEFAULT_CUE_DURATION_MS },
  ]);
  const mergedVtt = buildClassroomExport(mergedTrailingData, {
    format: "vtt",
    language: "bilingual",
  });
  assert.deepEqual(parseSubtitleBounds(mergedVtt.content, "."), [
    { startMs: 1000, endMs: 11000 + DEFAULT_CUE_DURATION_MS },
  ]);

  // Partial export with missing translation_group member falls back to anchor offset_ms
  const partialMergedData = {
    ...sampleData,
    segments: [
      {
        id: "pm1",
        offset_ms: 1000,
        english: "Part one",
        chinese: "第一部分。",
        translation_group: ["pm1", "pm2", "pm3"],
      },
      {
        id: "pm2",
        offset_ms: 6000,
        english: "part two",
        chinese: "第二部分。",
        translation_group: ["pm1", "pm2", "pm3"],
      },
    ],
  };
  const partialMergedBounds = parseSubtitleBounds(
    buildClassroomExport(partialMergedData, {
      format: "srt",
      language: "bilingual",
      partial: true,
    }).content,
    ",",
  );
  assert.deepEqual(partialMergedBounds, [
    { startMs: 1000, endMs: 6000 },
    { startMs: 6000, endMs: 6000 + DEFAULT_CUE_DURATION_MS },
  ]);
  assertMonotonicNonOverlapping(partialMergedBounds);

  // Empty-line rows in single-language export are filtered before end-time calculation
  const emptyLineData = {
    ...sampleData,
    segments: [
      { id: "e1", offset_ms: 1000, english: "First", chinese: "第一段。" },
      { id: "e2", offset_ms: 2000, english: "English only", chinese: "   " },
      { id: "e3", offset_ms: 7000, english: "Third", chinese: "第三段。" },
      { id: "e4", offset_ms: 9000, english: "Trailing English only", chinese: "" },
    ],
  };
  const zhOnlySrt = buildClassroomExport(emptyLineData, {
    format: "srt",
    language: "zh",
  });
  const zhOnlyBounds = parseSubtitleBounds(zhOnlySrt.content, ",");
  assert.deepEqual(zhOnlyBounds, [
    { startMs: 1000, endMs: 7000 },
    { startMs: 7000, endMs: 7000 + DEFAULT_CUE_DURATION_MS },
  ]);
  assertMonotonicNonOverlapping(zhOnlyBounds);
  const zhOnlyVttBounds = parseSubtitleBounds(
    buildClassroomExport(emptyLineData, { format: "vtt", language: "zh" }).content,
    ".",
  );
  assert.deepEqual(zhOnlyVttBounds, zhOnlyBounds);

  // 5. CSV: RFC 4180 escaping for commas, quotes, and newlines + partial notice row
  assert.equal(escapeCsvField('a, "b"\nc'), '"a, ""b""\nc"');
  assert.equal(escapeCsvField("=1+1"), "'=1+1");
  assert.equal(escapeCsvField("+1+1"), "'+1+1");
  assert.equal(escapeCsvField("-1+1"), "'-1+1");
  assert.equal(escapeCsvField("@SUM(1,1)"), "\"'@SUM(1,1)\"");
  assert.equal(escapeCsvField("\t=2+2"), "'\t=2+2");
  assert.equal(escapeCsvField("  =2+2"), "'  =2+2");
  assert.equal(escapeCsvField("\r=2+2"), "\"'\r=2+2\"");
  assert.equal(escapeCsvField("\n=2+2"), "\"'\n=2+2\"");
  assert.equal(escapeCsvField("\tplain"), "'\tplain");
  assert.equal(escapeCsvField("\rplain"), "\"'\rplain\"");
  assert.equal(
    escapeCsvField("+1+1, note with comma"),
    "\"'+1+1, note with comma\"",
  );
  assert.equal(
    escapeCsvField('=HYPERLINK("https://evil.test","click")'),
    "\"'=HYPERLINK(\"\"https://evil.test\"\",\"\"click\"\")\"",
  );
  assert.equal(escapeCsvField(0), "0");
  assert.equal(escapeCsvField(12000), "12000");
  assert.equal(escapeCsvField("  plain text"), "  plain text");
  assert.equal(escapeCsvField(null), "");
  assert.equal(escapeCsvField(undefined), "");
  const csv = buildClassroomExport(sampleData, {
    format: "csv",
    partial: true,
  });
  assert.equal(csv.extension, "csv");
  assert.match(csv.content, /^section,timestamp,offset_ms,english,chinese,title,content\n/);
  assert.match(csv.content, /\nnotice,.*尚未完整读取/);
  assert.match(csv.content, /"Today we'll analyze ""quicksort"" & mergesort\."/);
  assert.match(csv.content, /"Focus on O\(n log n\), ""pivot"", & <in-place>\nLine 2"/);

  // 5b. CSV formula injection neutralization across all exported sections
  const parseCsvCells = (csvText) => {
    const rows = [];
    let row = [];
    let field = "";
    let inQuotes = false;
    for (let i = 0; i < csvText.length; i += 1) {
      const ch = csvText[i];
      if (inQuotes) {
        if (ch === '"') {
          if (csvText[i + 1] === '"') {
            field += '"';
            i += 1;
          } else {
            inQuotes = false;
          }
        } else {
          field += ch;
        }
      } else if (ch === '"') {
        inQuotes = true;
      } else if (ch === ",") {
        row.push(field);
        field = "";
      } else if (ch === "\n") {
        row.push(field);
        rows.push(row);
        row = [];
        field = "";
      } else if (ch === "\r" && csvText[i + 1] === "\n") {
        row.push(field);
        rows.push(row);
        row = [];
        field = "";
        i += 1;
      } else {
        field += ch;
      }
    }
    row.push(field);
    rows.push(row);
    return rows;
  };

  const formulaData = {
    classroom: {
      title: "Formula Injection Test",
      notes: "+1+1, note with comma",
      speaker_labels: { spk_1: "@SUM(1,1)" },
    },
    segments: [
      {
        id: "f1",
        offset_ms: 12000,
        speaker: "spk_1",
        english: "=1+1",
        chinese: "-1+1",
      },
      {
        id: "f2",
        offset_ms: 25000,
        speaker: "spk_1",
        english: '  =HYPERLINK("https://evil.test","click")',
        chinese: "\t=2+2",
      },
    ],
    analyses: [
      {
        title: "=SUM(1,2)",
        content: "\t=2+2",
      },
    ],
  };

  const formulaCsv = buildClassroomExport(formulaData, {
    format: "csv",
    sections: { transcript: true, notes: true, summaries: true },
    language: "bilingual",
    includeTimestamps: true,
    includeSpeakers: true,
  });
  const parsedFormulaRows = parseCsvCells(formulaCsv.content);
  assert.deepEqual(parsedFormulaRows[0], [
    "section",
    "timestamp",
    "offset_ms",
    "speaker",
    "english",
    "chinese",
    "title",
    "content",
  ]);
  for (const row of parsedFormulaRows) {
    for (const cell of row) {
      assert.doesNotMatch(
        cell,
        /^[\t\r ]*[=+\-@]|^[\t\r]/,
        `CSV cell must neutralize formula prefix: ${JSON.stringify(cell)}`,
      );
    }
  }
  // Verify numeric offset_ms stays unprefixed and formula payloads are preserved with leading '
  assert.equal(parsedFormulaRows[1][2], "12000");
  assert.equal(parsedFormulaRows[1][3], "'@SUM(1,1)");
  assert.equal(parsedFormulaRows[1][4], "'=1+1");
  assert.equal(parsedFormulaRows[1][5], "'-1+1");
  assert.equal(parsedFormulaRows[2][2], "25000");
  assert.equal(
    parsedFormulaRows[2][4],
    '\'  =HYPERLINK("https://evil.test","click")',
  );
  assert.equal(parsedFormulaRows[2][5], "'\t=2+2");
  assert.equal(parsedFormulaRows[3][7], "'+1+1, note with comma");
  assert.equal(parsedFormulaRows[4][6], "'=SUM(1,2)");
  assert.equal(parsedFormulaRows[4][7], "'\t=2+2");

  // 6. JSON: deterministic structure, section & language filtering
  const jsonResult = buildClassroomExport(sampleData, {
    format: "json",
    sections: { transcript: true, notes: false, summaries: true },
    language: "en",
    includeTimestamps: false,
    partial: true,
  });
  assert.equal(jsonResult.extension, "json");
  const parsed = JSON.parse(jsonResult.content);
  assert.equal(parsed.partial, true);
  assert.match(parsed.notice, /尚未完整读取/);
  assert.equal(parsed.notes, undefined);
  assert.equal(parsed.summaries.length, 1);
  assert.equal(parsed.transcript.length, 3);
  assert.equal(parsed.transcript[0].offset_ms, undefined);
  assert.equal(parsed.transcript[0].chinese, undefined);
  assert.ok(parsed.transcript[0].english);

  // 7. Printable HTML: escapes script tags & entities, includes print CSS, respects section toggles
  assert.equal(escapeHtml('<script>"&\'</script>'), "&lt;script&gt;&quot;&amp;&#39;&lt;/script&gt;");
  const htmlResult = buildClassroomExport(sampleData, {
    format: "html",
    sections: { transcript: false, notes: true, summaries: true },
    partial: true,
  });
  assert.equal(htmlResult.extension, "html");
  assert.match(htmlResult.content, /<!DOCTYPE html>/);
  assert.match(htmlResult.content, /@media print/);
  assert.match(htmlResult.content, /@page/);
  assert.match(htmlResult.content, /class="notice"/);
  assert.doesNotMatch(htmlResult.content, /<script>alert/);
  assert.match(htmlResult.content, /&lt;script&gt;alert\(&quot;x&quot;\)&lt;\/script&gt;/);
  assert.doesNotMatch(htmlResult.content, /<h2>课堂原文<\/h2>/);
  assert.match(htmlResult.content, /<h2>我的笔记<\/h2>/);
  assert.match(htmlResult.content, /<h2>AI 总结<\/h2>/);

  // 8. formatTranscriptForCopy
  const copiedBi = formatTranscriptForCopy(sampleData.segments, {
    language: "bilingual",
    includeTimestamps: true,
  });
  assert.match(copiedBi, /\[00:12\] Today we'll analyze "quicksort" & mergesort\.\n今天我们来分析快速排序与归并排序。/);
  const copiedEn = formatTranscriptForCopy(sampleData.segments, {
    language: "en",
    includeTimestamps: false,
  });
  assert.doesNotMatch(copiedEn, /\[00:12\]/);
  assert.doesNotMatch(copiedEn, /今天我们来分析/);
});

test("CopyTranscriptButton copies filtered transcript to clipboard and announces completion", async () => {
  const { act, createElement: h } = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { fakeWindow, fakeDoc, FakeElement, FakeIFrameElement } = createFakeDom();

  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevHTMLElement = globalThis.HTMLElement;
  const prevHTMLIFrameElement = globalThis.HTMLIFrameElement;
  const prevActEnv = globalThis.IS_REACT_ACT_ENVIRONMENT;
  const prevNavigator = globalThis.navigator;

  globalThis.window = fakeWindow;
  globalThis.document = fakeDoc;
  globalThis.HTMLElement = FakeElement;
  globalThis.HTMLIFrameElement = FakeIFrameElement;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;

  const copiedTexts = [];
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      clipboard: {
        writeText: async (text) => {
          copiedTexts.push(text);
        },
      },
    },
  });

  const reactUrl = import.meta.resolve("react");
  const lucideUrl = import.meta.resolve("lucide-react");
  const liveStatusUrl = asModule(
    `import React from ${JSON.stringify(reactUrl)};\n` +
      ts.transpileModule(
        (
          await readFile(
            new URL("../components/live-status-region.tsx", import.meta.url),
            "utf8",
          )
        )
          .replace(/^"use client";\s*/m, "")
          .replaceAll('"react"', JSON.stringify(reactUrl)),
        {
          compilerOptions: {
            target: ts.ScriptTarget.ES2022,
            module: ts.ModuleKind.ES2022,
            jsx: ts.JsxEmit.React,
          },
        },
      ).outputText,
  );
  const clientModUrl = asModule(clientCode);

  const copyBtnSource = (
    await readFile(
      new URL("../components/copy-transcript-button.tsx", import.meta.url),
      "utf8",
    )
  )
    .replace(/^"use client";\s*/m, "")
    .replaceAll('"react"', JSON.stringify(reactUrl))
    .replaceAll('"lucide-react"', JSON.stringify(lucideUrl))
    .replaceAll('"@/components/live-status-region"', JSON.stringify(liveStatusUrl))
    .replaceAll('"@/lib/classroom-client"', JSON.stringify(clientModUrl))
    .replaceAll('"@/lib/classroom-types"', JSON.stringify(typesUrl));

  const { CopyTranscriptButton } = await import(
    asModule(
      `import React from ${JSON.stringify(reactUrl)};\n` +
        ts.transpileModule(copyBtnSource, {
          compilerOptions: {
            target: ts.ScriptTarget.ES2022,
            module: ts.ModuleKind.ES2022,
            jsx: ts.JsxEmit.React,
          },
        }).outputText,
    )
  );

  const container = fakeDoc.createElement("div");
  fakeDoc.body.appendChild(container);
  let root;

  try {
    root = createRoot(container);
    const segs = [
      { id: "s1", offset_ms: 1000, english: "Hello world", chinese: "你好世界" },
    ];
    await act(async () => {
      root.render(
        h(CopyTranscriptButton, {
          segments: segs,
          showTranslation: true,
        }),
      );
    });

    const btn = findAll(container, (n) => n.tagName === "BUTTON")[0];
    assert.ok(btn);
    assert.match(btn.textContent, /复制转写/);

    await act(async () => {
      btn.click();
    });

    assert.equal(copiedTexts.length, 1);
    assert.equal(copiedTexts[0], "[00:01] Hello world\n你好世界");
    assert.match(btn.textContent, /已复制/);

    const statusRegion = findAll(
      container,
      (n) => n.getAttribute?.("role") === "status",
    )[0];
    assert.ok(statusRegion, "expected live status region for screen reader announcement");
    assert.match(statusRegion.textContent, /已复制双语转写内容/);

    // Switch to English-only mode
    await act(async () => {
      root.render(
        h(CopyTranscriptButton, {
          segments: segs,
          showTranslation: false,
        }),
      );
    });
    await act(async () => {
      btn.click();
    });
    assert.equal(copiedTexts.length, 2);
    assert.equal(copiedTexts[1], "[00:01] Hello world");
    assert.match(statusRegion.textContent, /已复制英文转写内容/);

    // Cancelled resolveSegments (returns null) must not copy stale segments or report an error
    const errors = [];
    await act(async () => {
      root.render(
        h(CopyTranscriptButton, {
          segments: segs,
          showTranslation: true,
          resolveSegments: async () => null,
          onError: (msg) => errors.push(msg),
        }),
      );
    });
    await act(async () => {
      btn.click();
    });
    assert.equal(copiedTexts.length, 2, "cancelled resolve must not write to clipboard");
    assert.deepEqual(errors, [], "cancelled resolve must not trigger onError");
  } finally {
    if (root) {
      await act(async () => {
        root.unmount();
      });
    }
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
    globalThis.HTMLElement = prevHTMLElement;
    globalThis.HTMLIFrameElement = prevHTMLIFrameElement;
    globalThis.IS_REACT_ACT_ENVIRONMENT = prevActEnv;
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: prevNavigator,
    });
  }
});

function parseWebVttToCues(vtt) {
  const blocks = vtt.trim().split(/\r?\n[ \t]*\r?\n/);
  assert.ok(blocks.length >= 1 && blocks[0].startsWith("WEBVTT"), "expected WEBVTT header");
  const cues = [];
  for (let i = 1; i < blocks.length; i++) {
    const lines = blocks[i].split(/\r?\n/);
    if (lines[0].startsWith("NOTE")) {
      for (const noteLine of lines) {
        assert.ok(
          !noteLine.includes("-->"),
          `NOTE block must not contain literal '-->': ${noteLine}`,
        );
      }
      continue;
    }
    let idx = 0;
    if (!lines[idx].includes("-->")) {
      idx++;
    }
    const timingLine = lines[idx];
    assert.ok(timingLine, `expected timing line in block ${i}: ${blocks[i]}`);
    const match = timingLine.match(
      /^(\d{2}:\d{2}:\d{2}\.\d{3}) --> (\d{2}:\d{2}:\d{2}\.\d{3})$/,
    );
    assert.ok(match, `invalid WebVTT timing line: ${timingLine}`);
    const payloadLines = lines.slice(idx + 1);
    assert.ok(payloadLines.length > 0, `cue ${cues.length + 1} must have payload text`);
    const decodedLines = payloadLines.map((line) => {
      assert.ok(
        !line.includes("-->"),
        `WebVTT cue payload must not contain literal '-->': ${line}`,
      );
      // Strip WebVTT cue span tags (<...>) like ffprobe / WebVTT-to-SRT converters do,
      // then decode standard WebVTT character references.
      return line
        .replace(/<[^>]*>/g, "")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&amp;/g, "&");
    });
    cues.push({
      start: match[1],
      end: match[2],
      text: decodedLines.join("\n"),
    });
  }
  return cues;
}

test("WebVTT export normalizes blank lines, escapes reserved cue text, and round-trips through a WebVTT parser", () => {
  assert.equal(
    escapeVttCueText("Let x < y & y > z --> done"),
    "Let x &lt; y &amp; y &gt; z --&gt; done",
  );

  const data = {
    classroom: {
      title: "Discrete Math",
      notes: "",
    },
    segments: [
      {
        id: "seg-1",
        offset_ms: 1000,
        english: "Let x < y and y > z.\n\nThen continue.",
        chinese: "设 x < y 且 y > z。\r\n\r\n然后继续。",
      },
      {
        id: "seg-2",
        offset_ms: 5000,
        english: "Step A --> Step B.",
        chinese: "步骤 A --> 步骤 B。",
      },
      {
        id: "seg-3",
        offset_ms: 9000,
        english: "Plain text & summary.",
        chinese: "纯文本与总结。",
      },
    ],
    analyses: [],
    nextCursor: null,
  };

  // English-only WebVTT round-trip (reproduces the exact 3-segment scenario)
  const vttEn = buildClassroomExport(data, {
    format: "vtt",
    language: "en",
  });
  const cuesEn = parseWebVttToCues(vttEn.content);
  assert.equal(cuesEn.length, 3);
  assert.deepEqual(cuesEn, [
    {
      start: "00:00:01.000",
      end: "00:00:05.000",
      text: "Let x < y and y > z.\nThen continue.",
    },
    {
      start: "00:00:05.000",
      end: "00:00:09.000",
      text: "Step A --> Step B.",
    },
    {
      start: "00:00:09.000",
      end: "00:00:13.000",
      text: "Plain text & summary.",
    },
  ]);

  // Bilingual WebVTT with both partial and stale notices also parses all 3 cues cleanly
  const vttBilingual = buildClassroomExport(data, {
    format: "vtt",
    language: "bilingual",
    partial: true,
    stale: true,
  });
  assert.equal(vttBilingual.partial, true);
  assert.equal(vttBilingual.stale, true);
  assert.equal(vttBilingual.filename, "Discrete Math-部分-本地快照.vtt");
  const cuesBi = parseWebVttToCues(vttBilingual.content);
  assert.equal(cuesBi.length, 3);
  assert.equal(
    cuesBi[0].text,
    "Let x < y and y > z.\nThen continue.\n设 x < y 且 y > z。\n然后继续。",
  );
  assert.equal(cuesBi[1].text, "Step A --> Step B.\n步骤 A --> 步骤 B。");
  assert.equal(cuesBi[2].text, "Plain text & summary.\n纯文本与总结。");

  // SRT also normalizes internal blank lines so cue blocks never split prematurely
  const srt = buildClassroomExport(data, { format: "srt", language: "en" });
  const srtBlocks = srt.content.split("\n\n");
  assert.equal(srtBlocks.length, 3);
  assert.match(srtBlocks[0], /Let x < y and y > z\.\nThen continue\.$/);

  // Stale snapshot disclosure across Markdown / JSON
  const mdStale = buildClassroomExport(data, { format: "md", stale: true });
  assert.equal(mdStale.filename, "Discrete Math-本地快照.md");
  assert.equal(mdStale.stale, true);
  assert.match(mdStale.content, /本地快照/);
  const jsonStale = JSON.parse(
    buildClassroomExport(data, { format: "json", stale: true }).content,
  );
  assert.equal(jsonStale.stale, true);
  assert.match(jsonStale.notice, /本地快照/);
});

test("api() classifies caller TimeoutError aborts as retryable ApiError(0), preserves AbortError for user cancels, and honors timeoutMs budgets", async () => {
  const origFetch = globalThis.fetch;
  const origTimeout = AbortSignal.timeout;

  const waitForAbort = (signal) =>
    new Promise((_resolve, reject) => {
      if (signal.aborted) {
        reject(signal.reason);
        return;
      }
      // AbortSignal.timeout() timers are unref'd in Node.js; keep the event loop alive until abort fires.
      const keepAlive = setTimeout(() => {}, 5000);
      signal.addEventListener(
        "abort",
        () => {
          clearTimeout(keepAlive);
          reject(signal.reason);
        },
        { once: true },
      );
    });

  try {
    // 1. Caller AbortSignal.timeout() during fetch throws ApiError(0), not AbortError.
    globalThis.fetch = async (_url, init) => waitForAbort(init.signal);

    await assert.rejects(
      () => api("/api/translate", { signal: AbortSignal.timeout(20) }),
      (err) =>
        err instanceof ApiError &&
        err.status === 0 &&
        err.message === "请求超时，请检查网络后重试。",
    );

    // 2. Pre-aborted caller TimeoutError signal throws ApiError(0) without calling fetch.
    const expiredSignal = AbortSignal.timeout(5);
    await new Promise((resolve) => setTimeout(resolve, 25));
    let preAbortedFetchCalls = 0;
    globalThis.fetch = async () => {
      preAbortedFetchCalls++;
      return jsonResponse({ ok: true });
    };
    await assert.rejects(
      () => api("/api/translate", { signal: expiredSignal }),
      (err) =>
        err instanceof ApiError &&
        err.status === 0 &&
        err.message === "请求超时，请检查网络后重试。",
    );
    assert.equal(preAbortedFetchCalls, 0);

    // 3. Caller TimeoutError firing while reading response.json() throws ApiError(0).
    globalThis.fetch = async (_url, init) => ({
      ok: true,
      status: 200,
      headers: new Headers({ "Content-Type": "application/json" }),
      json: () => waitForAbort(init.signal),
    });
    await assert.rejects(
      () => api("/api/translate", { signal: AbortSignal.timeout(20) }),
      (err) =>
        err instanceof ApiError &&
        err.status === 0 &&
        err.message === "请求超时，请检查网络后重试。",
    );

    // 4. Composed AbortSignal.any([userSignal, AbortSignal.timeout(...)]) distinguishes timeout vs user cancel.
    globalThis.fetch = async (_url, init) => waitForAbort(init.signal);

    const pollControllerTimeout = new AbortController();
    await assert.rejects(
      () =>
        api("/api/classrooms/cls-1", {
          signal: AbortSignal.any([
            pollControllerTimeout.signal,
            AbortSignal.timeout(20),
          ]),
        }),
      (err) =>
        err instanceof ApiError &&
        err.status === 0 &&
        err.message === "请求超时，请检查网络后重试。",
    );

    const pollControllerCancel = new AbortController();
    setTimeout(() => pollControllerCancel.abort(), 10);
    await assert.rejects(
      () =>
        api("/api/classrooms/cls-1", {
          signal: AbortSignal.any([
            pollControllerCancel.signal,
            AbortSignal.timeout(5000),
          ]),
        }),
      (err) => !(err instanceof ApiError) && err?.name === "AbortError",
    );

    // 5. Plain user AbortController.abort() still throws AbortError.
    const userController = new AbortController();
    setTimeout(() => userController.abort(), 10);
    await assert.rejects(
      () => api("/api/translate", { signal: userController.signal }),
      (err) => !(err instanceof ApiError) && err?.name === "AbortError",
    );

    // 6. timeoutMs overrides the 55000ms cap, invalid values fall back to 55000ms, and timeoutMs never leaks to fetch().
    const seenTimeouts = [];
    const seenInits = [];
    AbortSignal.timeout = (ms) => {
      seenTimeouts.push(ms);
      return origTimeout.call(AbortSignal, ms);
    };
    globalThis.fetch = async (_url, init) => {
      seenInits.push(init);
      return jsonResponse({ ok: true });
    };

    assert.deepEqual(
      await api("/api/translate", { method: "POST", timeoutMs: 180000 }),
      { ok: true },
    );
    assert.deepEqual(
      await api("/api/translate/models", { method: "POST", timeoutMs: 25000 }),
      { ok: true },
    );
    for (const invalid of [undefined, 0, -100, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.deepEqual(
        await api("/api/translate", { timeoutMs: invalid }),
        { ok: true },
      );
    }

    assert.deepEqual(seenTimeouts, [180000, 25000, 55000, 55000, 55000, 55000, 55000]);
    for (const init of seenInits) {
      assert.equal(
        Object.prototype.hasOwnProperty.call(init, "timeoutMs"),
        false,
        "timeoutMs must be stripped before calling fetch()",
      );
    }
  } finally {
    AbortSignal.timeout = origTimeout;
    globalThis.fetch = origFetch;
  }
});

test("isCompleteDurableBackupOptions only returns true for complete bilingual durable backups", () => {
  assert.equal(isCompleteDurableBackupOptions(undefined), true);
  assert.equal(isCompleteDurableBackupOptions({}), true);
  assert.equal(
    isCompleteDurableBackupOptions({
      format: "md",
      sections: { transcript: true, notes: true, summaries: true },
      language: "bilingual",
      includeTimestamps: true,
      partial: false,
      stale: false,
    }),
    true,
  );
  assert.equal(
    isCompleteDurableBackupOptions({
      format: "json",
      sections: { transcript: true, notes: true, summaries: true },
      language: "bilingual",
      stale: true,
    }),
    true,
    "stale full local snapshot still contains all local pending revisions",
  );
  assert.equal(
    isCompleteDurableBackupOptions({
      format: "md",
      sections: { transcript: false, notes: true, summaries: false },
      language: "bilingual",
    }),
    false,
    "exporting only notes must not qualify as a complete backup",
  );
  assert.equal(
    isCompleteDurableBackupOptions({
      format: "md",
      sections: { transcript: true, notes: false, summaries: true },
      language: "bilingual",
    }),
    false,
    "omitting notes must not qualify as a complete backup",
  );
  assert.equal(
    isCompleteDurableBackupOptions({
      format: "md",
      sections: { transcript: true, notes: true, summaries: false },
      language: "bilingual",
    }),
    false,
    "omitting summaries must not qualify as a complete backup",
  );
  assert.equal(
    isCompleteDurableBackupOptions({
      format: "md",
      sections: { transcript: true, notes: true, summaries: true },
      language: "en",
    }),
    false,
    "single-language export must not qualify as a complete backup",
  );
  assert.equal(
    isCompleteDurableBackupOptions({
      format: "srt",
      sections: { transcript: true, notes: true, summaries: true },
      language: "bilingual",
    }),
    false,
    "subtitle-only SRT export must not qualify as a complete backup",
  );
  assert.equal(
    isCompleteDurableBackupOptions({
      format: "vtt",
      sections: { transcript: true, notes: true, summaries: true },
      language: "bilingual",
    }),
    false,
    "subtitle-only WebVTT export must not qualify as a complete backup",
  );
  assert.equal(
    isCompleteDurableBackupOptions({
      format: "md",
      sections: { transcript: true, notes: true, summaries: true },
      language: "bilingual",
      partial: true,
    }),
    false,
    "partial export must not qualify as a complete backup",
  );
});

test("GET /api/classrooms/[id] validates optional limit (1..1000), defaults to 100, and keeps segments=0 as 0", async () => {
  const zodUrl = import.meta.resolve("zod");
  const calls = [];
  globalThis.__testClassroomRouteCalls = calls;

  const serverStubUrl = asModule(`
    import { z } from ${JSON.stringify(zodUrl)};
    export const identifier = z.string().min(1).max(128);
    export function user() { return "owner-limit-test"; }
    export function sameOrigin() {}
    export async function body(req) { return req.json(); }
    export function json(data, status = 200) {
      return Response.json(data, { status });
    }
    export async function handle(action) {
      try {
        return await action();
      } catch (e) {
        if (e instanceof z.ZodError) {
          return json({ error: "输入参数无效。" }, 400);
        }
        return json({ error: String(e) }, 500);
      }
    }
  `);
  const storeStubUrl = asModule(`
    export async function readClassroom(owner, id, cursor, limit, includeMeta) {
      globalThis.__testClassroomRouteCalls.push({ owner, id, cursor, limit, includeMeta });
      return { segments: [], nextCursor: null };
    }
    export async function readClassroomPoll() { return { unchanged: true }; }
    export async function saveNotes() { return {}; }
    export async function renameClassroom() { return {}; }
    export async function deleteClassroom() { return { deleted: true }; }
  `);
  const routeCode = (await compileTs("../app/api/classrooms/[id]/route.ts"))
    .replaceAll('"zod"', JSON.stringify(zodUrl))
    .replaceAll('"@/lib/server"', JSON.stringify(serverStubUrl))
    .replaceAll('"@/lib/classroom-store"', JSON.stringify(storeStubUrl))
    .replaceAll('"@/lib/classroom-types"', JSON.stringify(typesUrl));
  const route = await import(asModule(routeCode));
  const ctx = { params: Promise.resolve({ id: "cls-limit-1" }) };

  try {
    // Default limit when omitted is 100
    const defaultRes = await route.GET(
      new Request("http://127.0.0.1:5173/api/classrooms/cls-limit-1"),
      ctx,
    );
    assert.equal(defaultRes.status, 200);
    assert.equal(calls.at(-1).limit, 100);
    assert.equal(calls.at(-1).includeMeta, true);

    // Explicit valid boundary values: 1 and 1000
    for (const validLimit of [1, 250, 1000]) {
      const res = await route.GET(
        new Request(
          `http://127.0.0.1:5173/api/classrooms/cls-limit-1?cursor=10&limit=${validLimit}&meta=0`,
        ),
        ctx,
      );
      assert.equal(res.status, 200);
      assert.deepEqual(calls.at(-1), {
        owner: "owner-limit-test",
        id: "cls-limit-1",
        cursor: 10,
        limit: validLimit,
        includeMeta: false,
      });
    }

    // segments=0 continues passing 0 regardless of omitted or valid limit
    const segZeroRes = await route.GET(
      new Request(
        "http://127.0.0.1:5173/api/classrooms/cls-limit-1?segments=0",
      ),
      ctx,
    );
    assert.equal(segZeroRes.status, 200);
    assert.equal(calls.at(-1).limit, 0);

    const segZeroWithLimitRes = await route.GET(
      new Request(
        "http://127.0.0.1:5173/api/classrooms/cls-limit-1?segments=0&limit=1000",
      ),
      ctx,
    );
    assert.equal(segZeroWithLimitRes.status, 200);
    assert.equal(calls.at(-1).limit, 0);

    // Invalid limits are rejected with HTTP 400 without calling readClassroom
    const countBeforeInvalid = calls.length;
    for (const bad of ["0", "-1", "1001", "1.5", "abc", "", "1e2"]) {
      const res = await route.GET(
        new Request(
          `http://127.0.0.1:5173/api/classrooms/cls-limit-1?cursor=0&limit=${encodeURIComponent(bad)}`,
        ),
        ctx,
      );
      assert.equal(
        res.status,
        400,
        `expected HTTP 400 for limit=${JSON.stringify(bad)}, got ${res.status}`,
      );
    }
    assert.equal(
      calls.length,
      countBeforeInvalid,
      "invalid limit must not reach readClassroom",
    );

    // PUT /api/classrooms/[id] rejects >12 tags or >32-char tag with HTTP 400
    const tooManyTagsRes = await route.PUT(
      new Request("http://127.0.0.1:5173/api/classrooms/cls-limit-1", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          title: "Valid Title",
          revision: 0,
          tags: Array.from({ length: 13 }, (_, i) => `tag-${i + 1}`),
        }),
      }),
      ctx,
    );
    assert.equal(tooManyTagsRes.status, 400);

    const tooLongTagRes = await route.PUT(
      new Request("http://127.0.0.1:5173/api/classrooms/cls-limit-1", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          title: "Valid Title",
          revision: 0,
          tags: ["a".repeat(33)],
        }),
      }),
      ctx,
    );
    assert.equal(tooLongTagRes.status, 400);

    const validTagsRes = await route.PUT(
      new Request("http://127.0.0.1:5173/api/classrooms/cls-limit-1", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          title: "Valid Title",
          revision: 0,
          tags: Array.from({ length: 12 }, (_, i) => `tag-${i + 1}`),
        }),
      }),
      ctx,
    );
    assert.equal(validTagsRes.status, 200);
  } finally {
    delete globalThis.__testClassroomRouteCalls;
  }
});

test("readFullClassroom defaults to limit=400 (8 requests for 3,000 segments), clamps pageSize, avoids slice when onProgress is omitted, and preserves snapshot isolation on every onProgress callback", async () => {
  const origFetch = globalThis.fetch;
  const origSlice = Array.prototype.slice;
  const allSegments = Array.from({ length: 3000 }, (_, i) => ({
    seq: i + 1,
    ...makeSegment(i),
  }));

  const requestedUrls = [];
  globalThis.fetch = async (url) => {
    const raw = String(url);
    requestedUrls.push(raw);
    const parsed = new URL(raw, "http://127.0.0.1:5173");
    const cursor = Number(parsed.searchParams.get("cursor") || "0");
    const limit = Number(parsed.searchParams.get("limit") || "100");
    const includeMeta = parsed.searchParams.get("meta") !== "0";
    const startIdx = cursor;
    const pageSegments = allSegments.slice(startIdx, startIdx + limit);
    const nextCursor =
      startIdx + limit < allSegments.length
        ? pageSegments[pageSegments.length - 1].seq
        : null;
    return jsonResponse(
      includeMeta
        ? {
            classroom: makeClassroom(),
            analyses: [],
            segments: pageSegments,
            nextCursor,
          }
        : {
            segments: pageSegments,
            nextCursor,
          },
    );
  };

  let sliceCopies = 0;
  let trackSlice = false;
  Array.prototype.slice = function (...args) {
    if (trackSlice && args.length === 0 && this.length > 0 && this[0]?.english) {
      sliceCopies += this.length;
    }
    return origSlice.apply(this, args);
  };

  try {
    // 1. Without onProgress: 8 requests with safe default limit=400 and 0 segments.slice() copies
    requestedUrls.length = 0;
    sliceCopies = 0;
    trackSlice = true;
    const noProgressResult = await readFullClassroom("cls-1");
    trackSlice = false;

    assert.equal(noProgressResult.segments.length, 3000);
    assert.equal(noProgressResult.nextCursor, null);
    assert.deepEqual(requestedUrls, [
      "/api/classrooms/cls-1?cursor=0&limit=400",
      "/api/classrooms/cls-1?cursor=400&limit=400&meta=0",
      "/api/classrooms/cls-1?cursor=800&limit=400&meta=0",
      "/api/classrooms/cls-1?cursor=1200&limit=400&meta=0",
      "/api/classrooms/cls-1?cursor=1600&limit=400&meta=0",
      "/api/classrooms/cls-1?cursor=2000&limit=400&meta=0",
      "/api/classrooms/cls-1?cursor=2400&limit=400&meta=0",
      "/api/classrooms/cls-1?cursor=2800&limit=400&meta=0",
    ]);
    assert.equal(
      sliceCopies,
      0,
      "must not call segments.slice() when onProgress is omitted",
    );

    // 2. With onProgress: every callback (including the final one) receives an isolated snapshot
    requestedUrls.length = 0;
    sliceCopies = 0;
    const snapshots = [];
    trackSlice = true;
    const withProgressResult = await readFullClassroom("cls-1", undefined, {
      pageSize: 1000,
      onProgress: (partial, info) => {
        snapshots.push({ segments: partial.segments, info });
      },
    });
    trackSlice = false;

    assert.equal(withProgressResult.segments.length, 3000);
    assert.equal(requestedUrls.length, 3);
    assert.equal(snapshots.length, 3);
    assert.equal(snapshots[0].segments.length, 1000);
    assert.equal(snapshots[0].info.complete, false);
    assert.equal(snapshots[1].segments.length, 2000);
    assert.equal(snapshots[1].info.complete, false);
    assert.equal(snapshots[2].segments.length, 3000);
    assert.equal(snapshots[2].info.complete, true);
    assert.notEqual(
      snapshots[2].segments,
      withProgressResult.segments,
      "final onProgress call must preserve snapshot isolation from returned segments array",
    );
    assert.equal(
      sliceCopies,
      6000,
      "expected 1000 + 2000 + 3000 = 6000 slice reference copies across 3 pages",
    );

    // 3. Mutating partial.segments in the final onProgress callback (splice + reverse) must not mutate the returned array
    const origForMutation = globalThis.fetch;
    const fourSegments = [1, 2, 3, 4].map((n) => ({
      seq: n,
      id: `seg-${n}`,
      offset_ms: n * 1000,
      english: `Sentence ${n}`,
      chinese: `句子 ${n}`,
      translation_group: [],
    }));
    globalThis.fetch = async (url) => {
      const parsed = new URL(String(url), "http://127.0.0.1:5173");
      const cursor = Number(parsed.searchParams.get("cursor") || "0");
      if (cursor === 0) {
        return jsonResponse({
          classroom: makeClassroom(),
          analyses: [],
          segments: fourSegments.slice(0, 2),
          nextCursor: 2,
        });
      }
      return jsonResponse({
        segments: fourSegments.slice(2),
        nextCursor: null,
      });
    };
    try {
      const result = await readFullClassroom("cls-mut", undefined, {
        pageSize: 2,
        onProgress: (partial, info) => {
          if (info.complete) {
            partial.segments.splice(0, 1);
            partial.segments.reverse();
          }
        },
      });
      assert.deepEqual(
        result.segments.map((s) => s.seq),
        [1, 2, 3, 4],
        "mutating final onProgress snapshot must not alter returned segments",
      );
    } finally {
      globalThis.fetch = origForMutation;
    }

    // 4. pageSize clamping to [1, 1000] with NaN falling back to safe default 400
    for (const [input, expectedLimit] of [
      [0, 1],
      [-50, 1],
      [250.9, 250],
      [5000, 1000],
      [Number.NaN, 400],
    ]) {
      requestedUrls.length = 0;
      const orig = globalThis.fetch;
      globalThis.fetch = async (url) => {
        requestedUrls.push(String(url));
        return jsonResponse({
          classroom: makeClassroom(),
          analyses: [],
          segments: [allSegments[0]],
          nextCursor: null,
        });
      };
      try {
        await readFullClassroom("cls-1", undefined, { pageSize: input });
        assert.equal(
          requestedUrls[0],
          `/api/classrooms/cls-1?cursor=0&limit=${expectedLimit}`,
          `expected pageSize=${String(input)} to clamp to limit=${expectedLimit}`,
        );
      } finally {
        globalThis.fetch = orig;
      }
    }
  } finally {
    Array.prototype.slice = origSlice;
    globalThis.fetch = origFetch;
  }
});

test("RecordDetail edit and retranslation paths do not advance cached segments_revision across gaps so pre-export refresh recovers concurrently inserted SQLite rows", async () => {
  const { createElement: h, act } = await import("react");
  const { createRoot } = await import("react-dom/client");
  const reactUrl = import.meta.resolve("react");
  const lucideUrl = import.meta.resolve("lucide-react");
  const repoRoot = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "..",
  );

  // Build an in-memory SQLite database with all real migrations applied.
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys = ON;");
  const migrationFiles = (
    await readdir(path.join(repoRoot, "drizzle"))
  )
    .filter((f) => f.endsWith(".sql"))
    .sort();
  for (const file of migrationFiles) {
    const sql = await readFile(path.join(repoRoot, "drizzle", file), "utf8");
    for (const stmt of sql.split("--> statement-breakpoint")) {
      const trimmed = stmt.trim();
      if (trimmed) sqlite.exec(trimmed);
    }
  }

  function createD1Adapter(dbInstance) {
    function prepare(sql) {
      return {
        _sql: sql,
        _params: [],
        bind(...params) {
          this._params = params;
          return this;
        },
        async first() {
          const row = dbInstance.prepare(this._sql).get(...this._params);
          return row ?? null;
        },
        async all() {
          const results = dbInstance.prepare(this._sql).all(...this._params);
          return { results };
        },
        async run() {
          const info = dbInstance.prepare(this._sql).run(...this._params);
          return { meta: { changes: Number(info.changes) } };
        },
      };
    }
    return {
      prepare,
      async batch(stmts) {
        const results = [];
        dbInstance.exec("BEGIN");
        try {
          for (const s of stmts) {
            const isWrite = /\b(INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM)\b/i.test(
              s._sql,
            );
            if (!isWrite && /^\s*(SELECT|WITH)\b/i.test(s._sql)) {
              results.push({
                results: dbInstance.prepare(s._sql).all(...s._params),
              });
            } else {
              const info = dbInstance.prepare(s._sql).run(...s._params);
              results.push({ meta: { changes: Number(info.changes) } });
            }
          }
          dbInstance.exec("COMMIT");
        } catch (error) {
          dbInstance.exec("ROLLBACK");
          throw error;
        }
        return results;
      },
    };
  }

  const prevTestDb = globalThis.__TEST_RECORD_DETAIL_SQLITE_DB__;
  globalThis.__TEST_RECORD_DETAIL_SQLITE_DB__ = createD1Adapter(sqlite);
  const storeServerStubUrl = asModule(`
    export class HttpError extends Error {
      constructor(status, message) { super(message); this.status = status; }
    }
    export function db() { return globalThis.__TEST_RECORD_DETAIL_SQLITE_DB__; }
  `);
  const storeCode = (await compileTs("../lib/classroom-store.ts"))
    .replaceAll('"./server"', JSON.stringify(storeServerStubUrl))
    .replaceAll("'./server'", JSON.stringify(storeServerStubUrl))
    .replaceAll('"./classroom-types"', JSON.stringify(typesUrl))
    .replaceAll("'./classroom-types'", JSON.stringify(typesUrl))
    .replaceAll('"./semantic-translation"', JSON.stringify(semanticUrl))
    .replaceAll("'./semantic-translation'", JSON.stringify(semanticUrl))
    .replaceAll('"./classroom-types"', JSON.stringify(typesUrl))
    .replaceAll("'./classroom-types'", JSON.stringify(typesUrl));
  const store = await import(asModule(storeCode));

  const owner = "owner-gap-test";
  const created = await store.createClassroom(owner, "SQLite Gap Regression");
  const classroomId = created.id;
  await store.saveSegments(owner, classroomId, [
    {
      id: "seg-a",
      offset_ms: 1000,
      english: "Original alpha.",
      chinese: "原始甲",
    },
  ]);

  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevHTMLElement = globalThis.HTMLElement;
  const prevHTMLIFrameElement = globalThis.HTMLIFrameElement;
  const prevActEnv = globalThis.IS_REACT_ACT_ENVIRONMENT;
  const prevRAF = globalThis.requestAnimationFrame;
  const prevFetch = globalThis.fetch;

  const { fakeWindow, fakeDoc, FakeElement, FakeIFrameElement } =
    createFakeDom();
  globalThis.window = fakeWindow;
  globalThis.document = fakeDoc;
  globalThis.HTMLElement = FakeElement;
  globalThis.HTMLIFrameElement = FakeIFrameElement;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.requestAnimationFrame = (cb) => {
    cb(0);
    return 1;
  };
  globalThis.fetch = async (url) => {
    if (String(url) === "/api/config") {
      return jsonResponse({ gemini: false, deepseek: true });
    }
    throw new Error(`Unexpected fetch: ${String(url)}`);
  };

  const patchBodies = [];
  const pollLog = [];
  let fullReadCount = 0;
  let capturedTranscriptProps = null;
  let capturedExportDialogProps = null;

  globalThis.__testRecordDetailGap = {
    setTranscriptProps(props) {
      capturedTranscriptProps = props;
    },
    setExportDialogProps(props) {
      capturedExportDialogProps = props;
    },
    async api(reqPath, options) {
      const method = options?.method ?? "GET";
      const body = options?.body ? JSON.parse(options.body) : undefined;
      if (method === "POST" && reqPath === "/api/translate") {
        return {
          translation: "重译后的甲",
          fidelityPassed: true,
        };
      }
      const patchMatch = reqPath.match(
        /^\/api\/classrooms\/([^/]+)\/segments\/([^/?]+)$/,
      );
      if (method === "PATCH" && patchMatch) {
        const [, rawCid, rawSegId] = patchMatch;
        patchBodies.push({
          classroomId: decodeURIComponent(rawCid),
          segmentId: decodeURIComponent(rawSegId),
          body,
        });
        try {
          return await store.updateSegment(
            owner,
            decodeURIComponent(rawCid),
            decodeURIComponent(rawSegId),
            body,
          );
        } catch (err) {
          throw new ApiError(err.status ?? 500, err.message);
        }
      }
      throw new Error(`Unexpected api call: ${method} ${reqPath}`);
    },
    async readFull(reqId) {
      fullReadCount += 1;
      const full = await store.readClassroom(owner, reqId);
      return {
        classroom: full.classroom,
        segments: full.segments,
        analyses: full.analyses,
        nextCursor: null,
      };
    },
    async refresh(params) {
      return refreshClassroomIfStale({
        ...params,
        pollFn: async (pollPath) => {
          const parsed = new URL(pollPath, "http://127.0.0.1");
          const known = {
            revision: Number(parsed.searchParams.get("knownRevision") ?? "0"),
            segmentsRevision: parsed.searchParams.has("knownSegmentsRevision")
              ? Number(parsed.searchParams.get("knownSegmentsRevision"))
              : undefined,
            analysisCount: Number(
              parsed.searchParams.get("knownAnalysisCount") ?? "0",
            ),
            latestAnalysisId:
              parsed.searchParams.get("knownLatestAnalysisId") ?? "",
          };
          const response = await store.readClassroomPoll(
            owner,
            classroomId,
            known,
          );
          pollLog.push({
            path: pollPath,
            knownSegmentsRevision: known.segmentsRevision,
            unchanged: Boolean(response && response.unchanged === true),
          });
          return response;
        },
        readFullFn: (reqId) => globalThis.__testRecordDetailGap.readFull(reqId),
      });
    },
  };

  const wiredClientShimUrl = asModule(`
    export class ApiError extends Error {
      constructor(status, message, meta) {
        super(message);
        this.status = status;
        this.code = typeof meta === "object" && meta ? meta.code : undefined;
      }
    }
    export function api(reqPath, options) {
      return globalThis.__testRecordDetailGap.api(reqPath, options);
    }
    export function readFullClassroom(id, signal, options) {
      return globalThis.__testRecordDetailGap.readFull(id, signal, options);
    }
    export function refreshClassroomIfStale(params) {
      return globalThis.__testRecordDetailGap.refresh(params);
    }
    export function downloadClassroom() {}
    export function isAuthRecoveryError(error) {
      return Boolean(error && error.status === 401);
    }
    export function toRecoveryError(error, fallback = "操作未完成，请重试。") {
      if (error && typeof error === "object") {
        return {
          message:
            typeof error.message === "string" && error.message
              ? error.message
              : fallback,
          status: typeof error.status === "number" ? error.status : undefined,
        };
      }
      return { message: typeof error === "string" && error ? error : fallback };
    }
  `);

  const zodUrl = import.meta.resolve("zod");
  const translationConfigUrl = asModule(
    (await compileTs("../lib/translation-config.ts")).replaceAll(
      '"zod"',
      JSON.stringify(zodUrl),
    ),
  );
  const connectionPreferencesUrl = asModule(
    (await compileTs("../lib/connection-preferences.ts")).replaceAll(
      '"./translation-config"',
      JSON.stringify(translationConfigUrl),
    ),
  );
  const realSegmentEditUrl = asModule(
    (await compileTs("../lib/segment-edit.ts"))
      .replaceAll('"./classroom-client"', JSON.stringify(wiredClientShimUrl))
      .replaceAll(
        '"./connection-preferences"',
        JSON.stringify(connectionPreferencesUrl),
      )
      .replaceAll(
        '"./translation-config"',
        JSON.stringify(translationConfigUrl),
      )
      .replaceAll('"./classroom-types"', JSON.stringify(typesUrl)),
  );
  const realUseSegmentEditorUrl = asModule(
    (await compileTs("../hooks/use-segment-editor.ts"))
      .replaceAll('"react"', JSON.stringify(reactUrl))
      .replaceAll('"@/lib/classroom-client"', JSON.stringify(wiredClientShimUrl))
      .replaceAll('"@/lib/segment-edit"', JSON.stringify(realSegmentEditUrl))
      .replaceAll('"@/lib/classroom-types"', JSON.stringify(typesUrl)),
  );
  const nextNavShimUrl = asModule(
    `export function useParams() { return { id: ${JSON.stringify(classroomId)} }; }`,
  );
  const linkShimUrl = asModule(`
    import React from ${JSON.stringify(reactUrl)};
    export default function Link({ children, href, ...rest }) {
      return React.createElement("a", { href, ...rest }, children);
    }
  `);
  const switchShimUrl = asModule(`
    import React from ${JSON.stringify(reactUrl)};
    export function Switch({ checked, onCheckedChange }) {
      return React.createElement("button", { type: "button", onClick: () => onCheckedChange(!checked) });
    }
  `);
  const dialogShimUrl = asModule(`
    import React from ${JSON.stringify(reactUrl)};
    export function Dialog({ open, children }) { return open ? React.createElement("div", null, children) : null; }
    export function DialogContent({ children }) { return React.createElement("div", null, children); }
  `);
  const exportDialogShimUrl = asModule(`
    import React from ${JSON.stringify(reactUrl)};
    export function ClassroomExportDialog(props) {
      globalThis.__testRecordDetailGap.setExportDialogProps(props);
      return props.open ? React.createElement("div", { "data-export-open": "true" }) : null;
    }
  `);
  const transcriptListShimUrl = asModule(`
    import React from ${JSON.stringify(reactUrl)};
    export function TranscriptList(props) {
      globalThis.__testRecordDetailGap.setTranscriptProps(props);
      return React.createElement("div", { "data-testid": "transcript-list" });
    }
  `);
  const connectionSettingsShimUrl = asModule(
    "export function ConnectionSettings() { return null; }",
  );
  const copyTranscriptShimUrl = asModule(
    "export function CopyTranscriptButton() { return null; }",
  );
  const inlineTitleRenameShimUrl = asModule(`
    import React from ${JSON.stringify(reactUrl)};
    export function InlineTitleRename({ children }) { return React.createElement("div", null, children); }
  `);
  const mcpDialogShimUrl = asModule(
    "export function McpSummaryDialog() { return null; }",
  );
  const summaryMarkdownShimUrl = asModule(
    "export function SummaryMarkdown() { return null; }",
  );
  const summaryPanelActionsShimUrl = asModule(
    "export function SummaryActionControls() { return null; }",
  );
  const transcriptSearchBarShimUrl = asModule(
    "export function TranscriptSearchBar() { return null; }",
  );
  const notesEditorShimUrl = asModule(
    "export function NotesEditor() { return null; }",
  );
  const recoveryBannerShimUrl = asModule(
    "export function RecoveryBanner() { return null; }",
  );
  const shellShimUrl = asModule(`
    import React from ${JSON.stringify(reactUrl)};
    export function RecordsShell({ children }) { return React.createElement("div", null, children); }
  `);
  const notesHookShimUrl = asModule(`
    const stableLoadClassroom = () => {};
    const stableHasPendingWork = () => false;
    const stableNoop = () => {};
    const stableAsyncTrue = async () => true;
    const stableNotes = {
      draft: "",
      saving: false,
      savedAt: null,
      error: null,
      conflict: null,
      hasPendingWork: stableHasPendingWork,
      loadClassroom: stableLoadClassroom,
      setDraft: stableNoop,
      flush: stableAsyncTrue,
      retryPending: stableAsyncTrue,
      acceptRemote: stableNoop,
      overwriteRemote: stableAsyncTrue,
      dismissError: stableNoop,
      syncFromServer: stableNoop,
    };
    export function useNotesAutosave() {
      return stableNotes;
    }
  `);
  const classroomSummaryHookShimUrl = asModule(`
    export function useClassroomSummary() {
      return {
        generating: false,
        streamText: "",
        error: null,
        generate: async () => {},
        stop() {},
        dismissError() {},
      };
    }
  `);
  const useClassroomShimUrl = asModule(`
    export const initialSettings = {
      geminiKey: "",
      deepseekKey: "",
      translationKeys: [],
      translationModel: "deepseek-chat",
      translationUrl: "",
      translationProtocol: "openai",
      translationThinking: false,
      translationThinkingControl: false,
    };
  `);
  const reauthUrl = asModule(
    "export async function reauthenticateInline() { return { ok: true }; }",
  );
  const transcriptSearchUrl = asModule(
    (await compileTs("../lib/transcript-search.ts")).replaceAll(
      "@/lib/summary-markdown",
      summaryMarkdownLibUrl,
    ),
  );
  const recordAudioPlayerHookShimUrl = asModule(`
    export function useRecordAudioPlayer() {
      return {
        audioLoaded: false,
        hasAudio: false,
        currentSrc: "",
        playing: false,
        currentAudioMs: 0,
        durationMs: 0,
        playbackRate: 1,
        activeAudioSegmentId: null,
        deleting: false,
        attaching: false,
        warning: null,
        dismissWarning() {},
        togglePlay() {},
        seekToTimelineMs() {},
        seekToAudioMs() {},
        skipSeconds() {},
        cycleSpeed() {},
        downloadAudio() {},
        async deleteAudio() {},
        async attachLocalFile() {},
        audioHandlers: {
          onTimeUpdate() {},
          onLoadedMetadata() {},
          onCanPlay() {},
          onPlay() {},
          onPause() {},
          onEnded() {},
        },
      };
    }
  `);
  const recordAudioPlayerShimUrl = asModule(`
    export function RecordAudioPlayer() { return null; }
    export function MissingAudioPrompt() { return null; }
  `);

  let pageSource = await readFile(
    new URL("../app/records/[id]/page.tsx", import.meta.url),
    "utf8",
  );
  pageSource = pageSource
    .replace(/^"use client";\s*/m, "")
    .replaceAll('"react"', JSON.stringify(reactUrl))
    .replaceAll('"lucide-react"', JSON.stringify(lucideUrl))
    .replaceAll('"next/navigation"', JSON.stringify(nextNavShimUrl))
    .replaceAll('"@/components/classroom-link"', JSON.stringify(linkShimUrl))
    .replaceAll(
      '"@/components/record-audio-player"',
      JSON.stringify(recordAudioPlayerShimUrl),
    )
    .replaceAll(
      '"@/hooks/use-record-audio-player"',
      JSON.stringify(recordAudioPlayerHookShimUrl),
    )
    .replaceAll('"@/components/ui/switch"', JSON.stringify(switchShimUrl))
    .replaceAll('"@/components/ui/dialog"', JSON.stringify(dialogShimUrl))
    .replaceAll(
      '"@/components/classroom-export-dialog"',
      JSON.stringify(exportDialogShimUrl),
    )
    .replaceAll(
      '"@/components/connection-settings"',
      JSON.stringify(connectionSettingsShimUrl),
    )
    .replaceAll(
      '"@/components/copy-transcript-button"',
      JSON.stringify(copyTranscriptShimUrl),
    )
    .replaceAll(
      '"@/components/inline-title-rename"',
      JSON.stringify(inlineTitleRenameShimUrl),
    )
    .replaceAll(
      '"@/components/mcp-summary-dialog"',
      JSON.stringify(mcpDialogShimUrl),
    )
    .replaceAll(
      '"@/components/summary-markdown"',
      JSON.stringify(summaryMarkdownShimUrl),
    )
    .replaceAll(
      '"@/components/summary-card"',
      JSON.stringify(
        asModule(
          `import React from ${JSON.stringify(reactUrl)}; export function SummaryCard({ analysis }) { return React.createElement("article", { className: "record-analysis" }, React.createElement("h3", null, analysis.title), React.createElement("div", { className: "summary-markdown" }, analysis.content)); }`,
        ),
      ),
    )
    .replaceAll(
      '"@/lib/summary-markdown"',
      JSON.stringify(summaryMarkdownLibUrl),
    )
    .replaceAll(
      '"@/components/summary-panel-actions"',
      JSON.stringify(summaryPanelActionsShimUrl),
    )
    .replaceAll(
      '"@/components/lecture-chat-panel"',
      JSON.stringify(asModule("export function LectureChatPanel() { return null; }")),
    )
    .replaceAll(
      '"@/components/lecture-chat-container"',
      JSON.stringify(asModule("export function LectureChatContainer() { return null; }")),
    )
    .replaceAll(
      '"@/components/transcript-search-bar"',
      JSON.stringify(transcriptSearchBarShimUrl),
    )
    .replaceAll('"@/components/notes-editor"', JSON.stringify(notesEditorShimUrl))
    .replaceAll(
      '"@/components/recovery-banner"',
      JSON.stringify(recoveryBannerShimUrl),
    )
    .replaceAll('"@/components/records-shell"', JSON.stringify(shellShimUrl))
    .replaceAll('"@/hooks/use-notes-autosave"', JSON.stringify(notesHookShimUrl))
    .replaceAll(
      '"@/hooks/use-classroom-summary"',
      JSON.stringify(classroomSummaryHookShimUrl),
    )
    .replaceAll(
      '"@/hooks/use-classroom-chat"',
      JSON.stringify(
        asModule(
          "export function useClassroomChat() { return { messages: [], loadingHistory: false, sending: false, clearing: false, pendingQuestion: null, streamingContent: '', thinking: false, error: null, missingKeyPrompt: false, hasKey: false, send: async () => false, stop() {}, clear: async () => {}, clearError() {} }; }",
        ),
      ),
    )
    .replaceAll(
      '"@/hooks/use-segment-editor"',
      JSON.stringify(realUseSegmentEditorUrl),
    )
    .replaceAll('"@/lib/segment-edit"', JSON.stringify(realSegmentEditUrl))
    .replaceAll('"@/hooks/use-classroom"', JSON.stringify(useClassroomShimUrl))
    .replaceAll(
      '"@/lib/connection-preferences"',
      JSON.stringify(connectionPreferencesUrl),
    )
    .replaceAll(
      '"@/components/transcript-list"',
      JSON.stringify(transcriptListShimUrl),
    )
    .replaceAll('"@/lib/classroom-client"', JSON.stringify(wiredClientShimUrl))
    .replaceAll('"@/lib/classroom-polling"', JSON.stringify(pollingUrl))
    .replaceAll('"@/lib/export-recovery"', JSON.stringify(exportRecoveryUrl))
    .replaceAll('"@/lib/reauth"', JSON.stringify(reauthUrl))
    .replaceAll('"@/lib/semantic-translation"', JSON.stringify(semanticUrl))
    .replaceAll('"@/lib/transcript-search"', JSON.stringify(transcriptSearchUrl))
    .replaceAll('"@/lib/classroom-types"', JSON.stringify(typesUrl));

  const { default: RecordDetail } = await import(
    asModule(
      `import React from ${JSON.stringify(reactUrl)};\n` +
        ts.transpileModule(pageSource, {
          compilerOptions: {
            target: ts.ScriptTarget.ES2022,
            module: ts.ModuleKind.ES2022,
            jsx: ts.JsxEmit.React,
          },
        }).outputText,
    ),
  );

  const container = fakeDoc.createElement("div");
  fakeDoc.body.appendChild(container);
  let root;

  const findExportButton = () =>
    findAll(
      container,
      (el) => el.tagName === "BUTTON" && el.textContent.trim() === "导出",
    )[0];

  try {
    await act(async () => {
      root = createRoot(container);
      root.render(h(RecordDetail));
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    assert.equal(fullReadCount, 1);
    assert.deepEqual(
      capturedTranscriptProps.segments.map((s) => s.id),
      ["seg-a"],
      "RecordDetail initially loads only segment A at v1",
    );

    // 1. Another client inserts segment B at segments_revision = 2.
    const insertB = await store.saveSegments(owner, classroomId, [
      {
        id: "seg-b",
        offset_ms: 2000,
        english: "Concurrent beta.",
        chinese: "并发乙",
      },
    ]);
    assert.equal(insertB.segments_revision, 2);

    // 2. Record detail edits segment A -> succeeds at v3 without expected_segments_revision.
    await act(async () => {
      const segA = capturedTranscriptProps.segments.find(
        (s) => s.id === "seg-a",
      );
      capturedTranscriptProps.segmentEditor.startEdit(segA, "english", null);
    });
    await act(async () => {
      capturedTranscriptProps.segmentEditor.updateDraft("Edited alpha.");
    });
    let commitOk = false;
    await act(async () => {
      commitOk = await capturedTranscriptProps.segmentEditor.commitEdit();
    });
    assert.equal(commitOk, true, "editing untouched segment A must succeed despite concurrent insert B");
    assert.equal(patchBodies.length, 1);
    assert.equal(
      "expected_segments_revision" in patchBodies[0].body,
      false,
      "edit PATCH must omit global expected_segments_revision",
    );
    assert.equal(patchBodies[0].body.expected_english, "Original alpha.");
    assert.equal(patchBodies[0].body.expected_chinese, "原始甲");
    assert.ok(
      capturedTranscriptProps.segmentEditor.retranslatePrompt,
      "editing English should open the retranslate prompt for seg-a",
    );

    // 3. Export after edit gap: pre-export refresh must poll with v1 (not v3), reload, and export both A and B.
    const exportBtn1 = findExportButton();
    assert.ok(exportBtn1, "export button must be rendered");
    await act(async () => {
      exportBtn1.click();
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    assert.equal(pollLog.length, 1);
    assert.equal(
      pollLog[0].knownSegmentsRevision,
      1,
      "gap edit (v1 -> v3) must not advance cached segments_revision to 3",
    );
    assert.equal(
      pollLog[0].unchanged,
      false,
      "SQLite poll with knownSegmentsRevision=1 must detect server v3",
    );
    assert.equal(fullReadCount, 2, "pre-export refresh must reload full classroom on gap");
    assert.equal(capturedExportDialogProps.open, true);
    assert.deepEqual(
      capturedExportDialogProps.data.segments.map((s) => ({
        id: s.id,
        english: s.english,
        chinese: s.chinese,
      })),
      [
        { id: "seg-a", english: "Edited alpha.", chinese: "原始甲" },
        { id: "seg-b", english: "Concurrent beta.", chinese: "并发乙" },
      ],
      "export after edit must include both edited A and concurrently inserted B",
    );

    await act(async () => {
      capturedExportDialogProps.onOpenChange(false);
    });

    // 4. Another client inserts segment C at segments_revision = 4.
    const insertC = await store.saveSegments(owner, classroomId, [
      {
        id: "seg-c",
        offset_ms: 4000,
        english: "Concurrent gamma.",
        chinese: "并发丙",
      },
    ]);
    assert.equal(insertC.segments_revision, 4);

    // 5. Record detail retranslates segment A -> succeeds at v5 without expected_segments_revision.
    await act(async () => {
      await capturedTranscriptProps.segmentEditor.triggerRetranslate();
    });
    assert.equal(patchBodies.length, 2);
    assert.equal(
      "expected_segments_revision" in patchBodies[1].body,
      false,
      "retranslation PATCH must omit global expected_segments_revision",
    );
    assert.equal(patchBodies[1].body.expected_english, "Edited alpha.");
    assert.equal(patchBodies[1].body.expected_chinese, "原始甲");

    // 6. Export after retranslation gap: pre-export refresh must poll with v3 (not v5), reload, and export A, B, and C.
    const exportBtn2 = findExportButton();
    await act(async () => {
      exportBtn2.click();
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    assert.equal(pollLog.length, 2);
    assert.equal(
      pollLog[1].knownSegmentsRevision,
      3,
      "gap retranslation (v3 -> v5) must not advance cached segments_revision to 5",
    );
    assert.equal(pollLog[1].unchanged, false);
    assert.equal(fullReadCount, 3, "pre-export refresh must reload full classroom after retranslation gap");
    assert.deepEqual(
      capturedExportDialogProps.data.segments.map((s) => ({
        id: s.id,
        english: s.english,
        chinese: s.chinese,
      })),
      [
        { id: "seg-a", english: "Edited alpha.", chinese: "重译后的甲" },
        { id: "seg-b", english: "Concurrent beta.", chinese: "并发乙" },
        { id: "seg-c", english: "Concurrent gamma.", chinese: "并发丙" },
      ],
      "export after retranslation must include retranslated A plus concurrently inserted B and C",
    );

    await act(async () => {
      capturedExportDialogProps.onOpenChange(false);
    });

    // 7. Contiguous edit (no concurrent insert, v5 -> v6) advances cached segments_revision to 6 so export poll is unchanged:true.
    await act(async () => {
      const segA = capturedTranscriptProps.segments.find(
        (s) => s.id === "seg-a",
      );
      capturedTranscriptProps.segmentEditor.startEdit(segA, "chinese", null);
    });
    await act(async () => {
      capturedTranscriptProps.segmentEditor.updateDraft("手动修改甲");
    });
    await act(async () => {
      const ok = await capturedTranscriptProps.segmentEditor.commitEdit();
      assert.equal(ok, true);
    });

    const exportBtn3 = findExportButton();
    await act(async () => {
      exportBtn3.click();
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    assert.equal(pollLog.length, 3);
    assert.equal(
      pollLog[2].knownSegmentsRevision,
      6,
      "contiguous edit (v5 -> v6) must advance cached segments_revision to 6",
    );
    assert.equal(pollLog[2].unchanged, true);
    assert.equal(
      fullReadCount,
      3,
      "contiguous edit must not trigger an unnecessary full classroom reload on export",
    );
    assert.deepEqual(
      capturedExportDialogProps.data.segments.map((s) => ({
        id: s.id,
        english: s.english,
        chinese: s.chinese,
      })),
      [
        { id: "seg-a", english: "Edited alpha.", chinese: "手动修改甲" },
        { id: "seg-b", english: "Concurrent beta.", chinese: "并发乙" },
        { id: "seg-c", english: "Concurrent gamma.", chinese: "并发丙" },
      ],
    );
  } finally {
    if (root) {
      await act(async () => {
        root.unmount();
      });
    }
    sqlite.close();
    delete globalThis.__testRecordDetailGap;
    globalThis.__TEST_RECORD_DETAIL_SQLITE_DB__ = prevTestDb;
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
    globalThis.HTMLElement = prevHTMLElement;
    globalThis.HTMLIFrameElement = prevHTMLIFrameElement;
    globalThis.IS_REACT_ACT_ENVIRONMENT = prevActEnv;
    globalThis.requestAnimationFrame = prevRAF;
    globalThis.fetch = prevFetch;
  }
});

test("readFullClassroom with prefetchedMeta sends meta=0 on cursor=0 and refreshClassroomIfStale reuses polled metadata without duplicate metadata fetches", async () => {
  const origFetch = globalThis.fetch;
  const requestedUrls = [];
  const polledClassroom = {
    ...makeClassroom(),
    title: "Polled Updated Title",
    notes: "Polled notes payload",
    revision: 4,
    segments_revision: 7,
  };
  const polledAnalyses = [
    {
      id: "ana-1",
      classroom_id: "cls-1",
      title: "Lecture Summary",
      content: "# Key Takeaways\n- Meta reused",
      created_at: "2026-01-02T00:00:00Z",
    },
  ];
  const polledRetired = ["seg-retired-1"];

  globalThis.fetch = async (url) => {
    const u = String(url);
    requestedUrls.push(u);
    if (u.includes("segments=0")) {
      return jsonResponse({
        classroom: polledClassroom,
        segments: [],
        analyses: polledAnalyses,
        nextCursor: null,
        retired_segment_ids: polledRetired,
      });
    }
    if (u.includes("cursor=0")) {
      assert.ok(
        u.includes("meta=0"),
        `cursor=0 must include meta=0 when prefetchedMeta is supplied, got: ${u}`,
      );
      return jsonResponse({
        segments: [makeSegment(0), makeSegment(1)],
        nextCursor: 2,
      });
    }
    if (u.includes("cursor=2")) {
      assert.ok(u.includes("meta=0"), `cursor=2 must include meta=0, got: ${u}`);
      return jsonResponse({
        segments: [makeSegment(2)],
        nextCursor: null,
      });
    }
    throw new Error("unexpected url: " + u);
  };

  try {
    // 1. Direct readFullClassroom with prefetchedMeta emits reused metadata in onProgress and return value
    const progressEvents = [];
    const direct = await readFullClassroom("cls-1", undefined, {
      pageSize: 2,
      prefetchedMeta: {
        classroom: polledClassroom,
        analyses: polledAnalyses,
        retired_segment_ids: polledRetired,
      },
      onProgress: (partial, info) => {
        progressEvents.push({
          title: partial.classroom.title,
          analysesCount: partial.analyses.length,
          retired: partial.retired_segment_ids,
          segCount: partial.segments.length,
          complete: info.complete,
        });
      },
    });
    assert.deepEqual(direct.classroom, polledClassroom);
    assert.deepEqual(direct.analyses, polledAnalyses);
    assert.deepEqual(direct.retired_segment_ids, polledRetired);
    assert.equal(direct.segments.length, 3);
    assert.deepEqual(progressEvents, [
      {
        title: "Polled Updated Title",
        analysesCount: 1,
        retired: ["seg-retired-1"],
        segCount: 2,
        complete: false,
      },
      {
        title: "Polled Updated Title",
        analysesCount: 1,
        retired: ["seg-retired-1"],
        segCount: 3,
        complete: true,
      },
    ]);

    // 2. refreshClassroomIfStale on stale segments_revision passes prefetchedMeta so cursor=0 sends meta=0
    requestedUrls.length = 0;
    const staleResult = await refreshClassroomIfStale({
      classroom: { ...makeClassroom(), revision: 3, segments_revision: 5 },
      segments: [makeSegment(0)],
      analyses: [],
    });
    assert.equal(staleResult.changed, true);
    assert.equal(staleResult.segmentsReloaded, true);
    assert.deepEqual(staleResult.classroom, polledClassroom);
    assert.deepEqual(staleResult.analyses, polledAnalyses);
    assert.deepEqual(staleResult.retired_segment_ids, polledRetired);
    assert.equal(staleResult.segments.length, 3);
    assert.equal(requestedUrls.length, 3);
    assert.ok(requestedUrls[0].includes("segments=0"));
    assert.ok(
      requestedUrls[1].includes("cursor=0") &&
        requestedUrls[1].includes("meta=0"),
      `stale refresh cursor=0 must send meta=0, got: ${requestedUrls[1]}`,
    );
    assert.ok(
      requestedUrls[2].includes("cursor=2") &&
        requestedUrls[2].includes("meta=0"),
    );
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("api() preserves custom httpErrorMessage fallback string/function while preferring server body.error", async () => {
  const origFetch = globalThis.fetch;
  try {
    // 1. Non-JSON 500 uses custom string fallback
    globalThis.fetch = async () =>
      new Response("upstream gateway error", {
        status: 500,
        headers: { "Content-Type": "text/plain" },
      });
    await assert.rejects(
      () =>
        api("/api/classrooms/c1/segments/s1", {
          method: "PATCH",
          body: JSON.stringify({ bookmarked: true }),
          httpErrorMessage: "更新收藏状态失败。",
        }),
      (err) => {
        assert.ok(err instanceof ApiError);
        assert.equal(err.status, 500);
        assert.equal(err.message, "更新收藏状态失败。");
        return true;
      },
    );

    // 2. JSON without error field uses custom function fallback
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ code: "CONFLICT" }), {
        status: 409,
        headers: { "Content-Type": "application/json" },
      });
    await assert.rejects(
      () =>
        api("/api/classrooms/c1/segments/s1", {
          method: "PATCH",
          body: JSON.stringify({ speaker: "speaker_1" }),
          httpErrorMessage: (status) => `自定义失败（${status}）`,
        }),
      (err) => {
        assert.ok(err instanceof ApiError);
        assert.equal(err.status, 409);
        assert.equal(err.code, "CONFLICT");
        assert.equal(err.message, "自定义失败（409）");
        return true;
      },
    );

    // 3. Server body.error takes precedence over custom fallback
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ error: "服务器明确错误信息" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    await assert.rejects(
      () =>
        api("/api/classrooms/c1/segments/s1", {
          method: "PATCH",
          body: JSON.stringify({ speaker: "bad" }),
          httpErrorMessage: "更新发言人失败。",
        }),
      (err) => {
        assert.ok(err instanceof ApiError);
        assert.equal(err.status, 400);
        assert.equal(err.message, "服务器明确错误信息");
        return true;
      },
    );
  } finally {
    globalThis.fetch = origFetch;
  }
});


