import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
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

const typesUrl = asModule(await compileTs("../lib/classroom-types.ts"));
const pollingUrl = asModule(await compileTs("../lib/classroom-polling.ts"));
const semanticUrl = asModule(await compileTs("../lib/semantic-translation.ts"));
const clientCode = (await compileTs("../lib/classroom-client.ts"))
  .replace('from "./classroom-types"', "from " + JSON.stringify(typesUrl))
  .replace('from "./classroom-polling"', "from " + JSON.stringify(pollingUrl))
  .replace(
    'from "./semantic-translation"',
    "from " + JSON.stringify(semanticUrl),
  );
const {
  readFullClassroom,
  buildClassroomExport,
  refreshClassroomIfStale,
  ApiError,
} = await import(asModule(clientCode));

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
  assert.equal(partialByOption.filename, "Algorithms 101-部分.md");
  assert.match(partialByOption.content, /尚未完整读取/);
});

test("RecordDetail disables export while loading pages, distinguishes partial export on page failure, and restores full export after retry recovery", async () => {
  const { act, createElement: h } = await import("react");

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
    }
    setAttribute(k, v) {
      const val = String(v);
      this.attributes.set(k, val);
      if (k === "class") this.className = val;
      if (k === "disabled") this.disabled = true;
    }
    removeAttribute(k) {
      this.attributes.delete(k);
      if (k === "disabled") this.disabled = false;
    }
    getAttribute(k) {
      return this.attributes.has(k) ? this.attributes.get(k) : null;
    }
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

  function findAll(root, predicate, out = []) {
    if (predicate(root)) out.push(root);
    for (const child of root.childNodes || []) findAll(child, predicate, out);
    return out;
  }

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

  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevHTMLElement = globalThis.HTMLElement;
  const prevHTMLIFrameElement = globalThis.HTMLIFrameElement;
  const prevActEnv = globalThis.IS_REACT_ACT_ENVIRONMENT;

  class FakeIFrameElement extends FakeElement {}
  globalThis.window = {
    document: fakeDoc,
    HTMLElement: FakeElement,
    HTMLIFrameElement: FakeIFrameElement,
    addEventListener() {},
    removeEventListener() {},
  };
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
        hasPendingWork,
        flush,
      };
    }
  `);
  const reauthUrl = asModule(await compileTs("../lib/reauth.ts"));
  const transcriptSearchUrl = asModule(
    await compileTs("../lib/transcript-search.ts"),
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
  const transcriptListShimUrl = asModule(`
    import React from ${JSON.stringify(reactUrl)};
    export function TranscriptList({ segments }) {
      return React.createElement("div", { className: "transcript-stub" }, String(segments.length));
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
    .replaceAll('"@/components/ui/switch"', JSON.stringify(switchShimUrl))
    .replaceAll('"@/components/ui/dialog"', JSON.stringify(dialogShimUrl))
    .replaceAll('"@/components/connection-settings"', JSON.stringify(connectionSettingsShimUrl))
    .replaceAll('"@/components/mcp-summary-dialog"', JSON.stringify(mcpDialogShimUrl))
    .replaceAll('"@/components/summary-markdown"', JSON.stringify(summaryMarkdownShimUrl))
    .replaceAll('"@/components/summary-panel-actions"', JSON.stringify(summaryPanelActionsShimUrl))
    .replaceAll('"@/components/notes-editor"', JSON.stringify(notesEditorShimUrl))
    .replaceAll('"@/components/recovery-banner"', JSON.stringify(recoveryBannerUrl))
    .replaceAll('"@/components/records-shell"', JSON.stringify(shellShimUrl))
    .replaceAll('"@/hooks/use-notes-autosave"', JSON.stringify(notesHookShimUrl))
    .replaceAll('"@/hooks/use-classroom-summary"', JSON.stringify(classroomSummaryHookShimUrl))
    .replaceAll('"@/hooks/use-classroom"', JSON.stringify(useClassroomShimUrl))
    .replaceAll('"@/lib/connection-preferences"', JSON.stringify(connectionPreferencesShimUrl))
    .replaceAll('"@/components/transcript-list"', JSON.stringify(transcriptListShimUrl))
    .replaceAll('"@/lib/classroom-client"', JSON.stringify(wiredClientShimUrl))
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
      findAll(container, (n) => n.tagName === "BUTTON" && n.textContent.includes("Markdown"))[0];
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
    assert.match(exportBtn.textContent, /导出部分 Markdown/);
    assert.ok(retryBtn, "expected retry button when subsequent page fails");

    // Server revision/segments_revision unchanged -> must still export as partial, never full.
    globalThis.__testRecordDetail.setPollImpl(async () => ({ unchanged: true }));
    await act(async () => {
      exportBtn.click();
    });
    assert.equal(pollCalls, 1, "export should poll for newer revisions");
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
    assert.equal(exportBtn.textContent.trim(), "导出 Markdown");
    assert.equal(findRetryBtn(), undefined, "retry button should disappear after recovery");

    await act(async () => {
      exportBtn.click();
    });
    assert.equal(downloads.length, 3);
    assert.equal(downloads[2].built.partial, false);
    assert.equal(downloads[2].built.filename, "Algorithms 101.md");
    assert.doesNotMatch(downloads[2].built.content, /尚未完整读取/);
    assert.match(downloads[2].built.content, /Line 3/);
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

test("RecordDetail reads q and t query params on load, pre-fills search input, and jumps to matched timestamp across paginated segments", async () => {
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevHTMLElement = globalThis.HTMLElement;
  const prevHTMLIFrameElement = globalThis.HTMLIFrameElement;
  const prevActEnv = globalThis.IS_REACT_ACT_ENVIRONMENT;

  class MiniNode {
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
    insertBefore(child, before) {
      if (!before) return this.appendChild(child);
      if (child.parentNode) child.parentNode.removeChild(child);
      const idx = this.childNodes.indexOf(before);
      child.parentNode = this;
      if (idx === -1) this.childNodes.push(child);
      else this.childNodes.splice(idx, 0, child);
      return child;
    }
    removeChild(child) {
      const idx = this.childNodes.indexOf(child);
      if (idx !== -1) this.childNodes.splice(idx, 1);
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
    get textContent() {
      return this.childNodes.map((c) => c.textContent).join("");
    }
    set textContent(v) {
      this.childNodes = [];
      if (v) this.appendChild(this.ownerDocument.createTextNode(String(v)));
    }
  }
  class MiniText extends MiniNode {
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
  class MiniElement extends MiniNode {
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
  }
  function findAll(node, predicate, out = []) {
    if (predicate(node)) out.push(node);
    for (const child of node.childNodes || []) findAll(child, predicate, out);
    return out;
  }
  const fakeDoc = {
    nodeType: 9,
    title: "",
    activeElement: null,
    createElement(tag) {
      const el = new MiniElement(tag);
      el.ownerDocument = fakeDoc;
      return el;
    },
    createTextNode(v) {
      const t = new MiniText(v);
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

  class MiniIFrame extends MiniElement {}
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.document = fakeDoc;
  globalThis.window = {
    document: fakeDoc,
    location: { search: "?q=backpropagation&t=12000" },
    HTMLElement: MiniElement,
    HTMLIFrameElement: MiniIFrame,
    addEventListener: () => {},
    removeEventListener: () => {},
    setTimeout,
    clearTimeout,
  };
  globalThis.HTMLElement = MiniElement;
  globalThis.HTMLIFrameElement = MiniIFrame;

  const { default: React, act } = await import("react");
  const { createRoot } = await import("react-dom/client");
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
        saveNow: () => {}, discard: () => {}, loadClassroom, hasPendingWork, flush,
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
  const transcriptSearchUrl = asModule(await compileTs("../lib/transcript-search.ts"));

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
    .replaceAll('"@/components/ui/switch"', JSON.stringify(switchShimUrl))
    .replaceAll('"@/components/ui/dialog"', JSON.stringify(dialogShimUrl))
    .replaceAll('"@/components/connection-settings"', JSON.stringify(connectionSettingsShimUrl))
    .replaceAll('"@/components/mcp-summary-dialog"', JSON.stringify(mcpShimUrl))
    .replaceAll('"@/components/summary-markdown"', JSON.stringify(summaryShimUrl))
    .replaceAll('"@/components/summary-panel-actions"', JSON.stringify(summaryPanelActionsShimUrl))
    .replaceAll('"@/components/notes-editor"', JSON.stringify(notesEditorShimUrl))
    .replaceAll('"@/components/recovery-banner"', JSON.stringify(recoveryShimUrl))
    .replaceAll('"@/components/records-shell"', JSON.stringify(shellShimUrl))
    .replaceAll('"@/hooks/use-notes-autosave"', JSON.stringify(notesHookShimUrl))
    .replaceAll('"@/hooks/use-classroom-summary"', JSON.stringify(classroomSummaryHookShimUrl))
    .replaceAll('"@/hooks/use-classroom"', JSON.stringify(useClassroomShimUrl))
    .replaceAll('"@/lib/connection-preferences"', JSON.stringify(connectionPreferencesShimUrl))
    .replaceAll('"@/components/transcript-list"', JSON.stringify(transcriptListShimUrl))
    .replaceAll('"@/lib/classroom-client"', JSON.stringify(clientShimUrl))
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
