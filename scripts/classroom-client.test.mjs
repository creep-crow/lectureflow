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
  `);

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
  const transcriptListShimUrl = asModule(`
    import React from ${JSON.stringify(reactUrl)};
    export function TranscriptList({ segments }) {
      return React.createElement("div", { className: "transcript-stub" }, String(segments.length));
    }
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
    .replaceAll('"@/components/notes-editor"', JSON.stringify(notesEditorShimUrl))
    .replaceAll('"@/components/records-shell"', JSON.stringify(shellShimUrl))
    .replaceAll('"@/hooks/use-notes-autosave"', JSON.stringify(notesHookShimUrl))
    .replaceAll('"@/components/transcript-list"', JSON.stringify(transcriptListShimUrl))
    .replaceAll('"@/lib/classroom-client"', JSON.stringify(wiredClientShimUrl))
    .replaceAll('"@/lib/reauth"', JSON.stringify(reauthUrl))
    .replaceAll('"@/lib/semantic-translation"', JSON.stringify(semanticUrl))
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

test("RecordDetail inline re-auth retries pagination without resetting recovered note draft and keeps partial export notice when still incomplete", async () => {
  const { act } = await import("react");
  const { createElement: h } = await import("react");

  class FakeText {
    constructor(text) {
      this.nodeType = 3;
      this.data = String(text);
      this.parentNode = null;
      this.ownerDocument = null;
    }
    get nodeValue() {
      return this.data;
    }
    set nodeValue(v) {
      this.data = String(v);
    }
    get textContent() {
      return this.data;
    }
  }

  class FakeElement {
    constructor(tagName) {
      this.nodeType = 1;
      this.tagName = tagName.toUpperCase();
      this.nodeName = this.tagName;
      this.childNodes = [];
      this.parentNode = null;
      this.ownerDocument = null;
      this.attributes = new Map();
      this.style = {};
      this.listeners = new Map();
      this.disabled = false;
      this.className = "";
      this.title = "";
    }
    get firstChild() {
      return this.childNodes[0] || null;
    }
    get lastChild() {
      return this.childNodes[this.childNodes.length - 1] || null;
    }
    get nextSibling() {
      if (!this.parentNode) return null;
      const i = this.parentNode.childNodes.indexOf(this);
      return i >= 0 ? this.parentNode.childNodes[i + 1] || null : null;
    }
    get previousSibling() {
      if (!this.parentNode) return null;
      const i = this.parentNode.childNodes.indexOf(this);
      return i > 0 ? this.parentNode.childNodes[i - 1] : null;
    }
    get textContent() {
      return this.childNodes.map((c) => c.textContent).join("");
    }
    set textContent(v) {
      this.childNodes = [];
      if (v) {
        const t = new FakeText(v);
        t.parentNode = this;
        t.ownerDocument = this.ownerDocument;
        this.childNodes.push(t);
      }
    }
    appendChild(child) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      this.childNodes.push(child);
      return child;
    }
    insertBefore(child, ref) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      const i = ref ? this.childNodes.indexOf(ref) : -1;
      if (i < 0) this.childNodes.push(child);
      else this.childNodes.splice(i, 0, child);
      return child;
    }
    removeChild(child) {
      const i = this.childNodes.indexOf(child);
      if (i >= 0) this.childNodes.splice(i, 1);
      child.parentNode = null;
      return child;
    }
    setAttribute(k, v) {
      const val = String(v);
      this.attributes.set(k, val);
      if (k === "disabled") this.disabled = true;
      if (k === "class") this.className = val;
      if (k === "title") this.title = val;
    }
    removeAttribute(k) {
      this.attributes.delete(k);
      if (k === "disabled") this.disabled = false;
    }
    getAttribute(k) {
      return this.attributes.has(k) ? this.attributes.get(k) : null;
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(fn);
    }
    removeEventListener(type, fn) {
      this.listeners.get(type)?.delete(fn);
    }
    dispatchEvent(event) {
      event.target = this;
      event.currentTarget = this;
      let cur = event.target;
      while (cur) {
        const set = cur.listeners?.get(event.type);
        if (set) {
          for (const fn of [...set]) fn(event);
        }
        cur = cur.parentNode;
      }
      return true;
    }
    click() {
      if (this.disabled) return;
      this.dispatchEvent({
        type: "click",
        bubbles: true,
        cancelable: true,
        defaultPrevented: false,
        preventDefault() {
          this.defaultPrevented = true;
        },
        stopPropagation() {},
      });
    }
  }

  function findAll(node, pred, out = []) {
    if (pred(node)) out.push(node);
    for (const c of node.childNodes || []) findAll(c, pred, out);
    return out;
  }

  const fakeDoc = {
    nodeType: 9,
    title: "",
    defaultView: null,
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
  let reauthCalls = 0;
  let loadNotesCalls = 0;
  let retryPendingCalls = 0;
  let currentReadImpl = null;
  let currentPollImpl = async () => ({ unchanged: true });

  globalThis.__testRecordDetailReauth = {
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
        pollFn: async (path, signal) => currentPollImpl(path, signal),
        readFullFn: (id, signal) => currentReadImpl(id, signal),
      });
    },
    recordDownload(data, options) {
      downloads.push({ data, options, built: buildClassroomExport(data, options) });
    },
    onLoadNotes() {
      loadNotesCalls++;
      return loadNotesCalls === 1 ? "已恢复的本地草稿" : "被重置的服务端笔记";
    },
    onRetryPending() {
      retryPendingCalls++;
    },
    async reauth() {
      reauthCalls++;
      return { ok: true, mode: "silent" };
    },
  };

  const wiredClientShimUrl = asModule(`
    export function readFullClassroom(id, signal, options) {
      return globalThis.__testRecordDetailReauth.read(id, signal, options);
    }
    export function refreshClassroomIfStale(params) {
      return globalThis.__testRecordDetailReauth.refresh(params);
    }
    export function downloadClassroom(data, options) {
      return globalThis.__testRecordDetailReauth.recordDownload(data, options);
    }
  `);
  const reauthShimUrl = asModule(`
    export function isAuthErrorMessage(message) {
      return /登录|认证|会话/.test(message || "");
    }
    export function reauthenticateInline() {
      return globalThis.__testRecordDetailReauth.reauth();
    }
  `);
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
    export function NotesEditor({ value }) {
      return React.createElement("div", { className: "notes-stub" }, value);
    }
  `);
  const notesHookShimUrl = asModule(`
    import { useCallback, useState } from ${JSON.stringify(reactUrl)};
    export function useNotesAutosave() {
      const [draft, setDraft] = useState("");
      const loadClassroom = useCallback(() => {
        setDraft(globalThis.__testRecordDetailReauth.onLoadNotes());
      }, []);
      const hasPendingWork = useCallback(() => false, []);
      const flush = useCallback(async () => true, []);
      const retryPending = useCallback(async () => {
        globalThis.__testRecordDetailReauth.onRetryPending();
      }, []);
      return {
        draft,
        setDraft,
        saveState: "saved",
        localDraftState: "saved",
        dirty: true,
        error: "",
        conflict: null,
        saveNow: () => {},
        discard: () => {},
        loadClassroom,
        hasPendingWork,
        flush,
        retryPending,
      };
    }
  `);
  const transcriptListShimUrl = asModule(`
    import React from ${JSON.stringify(reactUrl)};
    export function TranscriptList({ segments }) {
      return React.createElement("div", { className: "transcript-stub" }, String(segments.length));
    }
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
    .replaceAll('"@/components/notes-editor"', JSON.stringify(notesEditorShimUrl))
    .replaceAll('"@/components/records-shell"', JSON.stringify(shellShimUrl))
    .replaceAll('"@/hooks/use-notes-autosave"', JSON.stringify(notesHookShimUrl))
    .replaceAll('"@/components/transcript-list"', JSON.stringify(transcriptListShimUrl))
    .replaceAll('"@/lib/classroom-client"', JSON.stringify(wiredClientShimUrl))
    .replaceAll('"@/lib/reauth"', JSON.stringify(reauthShimUrl))
    .replaceAll('"@/lib/semantic-translation"', JSON.stringify(semanticUrl))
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
    // Initial load: page 1 succeeds and restores local note draft; page 2 fails with 401.
    globalThis.__testRecordDetailReauth.setReadImpl(async (_id, _signal, options) => {
      const page1 = {
        classroom: makeClassroom(),
        analyses: [],
        segments: [makeSegment(0), makeSegment(1)],
        nextCursor: 2,
      };
      options?.onProgress?.(page1, { pagesLoaded: 1, complete: false });
      throw new ApiError(401, "登录会话已失效，请重新登录。");
    });

    root = createRoot(container);
    await act(async () => {
      root.render(h(RecordDetail));
    });

    const findBtn = (label) =>
      findAll(container, (n) => n.tagName === "BUTTON" && n.textContent.includes(label))[0];
    const findNotesStub = () =>
      findAll(container, (n) => n.className === "notes-stub")[0];

    assert.equal(loadNotesCalls, 1, "initial page 1 should restore draft once");
    assert.equal(findNotesStub()?.textContent, "已恢复的本地草稿");
    const reauthBtn = findBtn("重新连接登录");
    assert.ok(reauthBtn, "401 on page 2 should expose inline re-auth button");

    // Re-auth succeeds, triggers pagination retry, but page 2 still fails (500) -> still incomplete.
    globalThis.__testRecordDetailReauth.setReadImpl(async (_id, _signal, options) => {
      const page1 = {
        classroom: makeClassroom(),
        analyses: [],
        segments: [makeSegment(0), makeSegment(1)],
        nextCursor: 2,
      };
      options?.onProgress?.(page1, { pagesLoaded: 1, complete: false });
      throw new ApiError(500, "第二页仍加载失败");
    });

    await act(async () => {
      reauthBtn.click();
    });

    assert.equal(reauthCalls, 1);
    assert.equal(retryPendingCalls, 1, "re-auth should retry pending note saves");
    assert.equal(loadCalls, 2, "re-auth should retry incomplete pagination");
    assert.equal(
      loadNotesCalls,
      1,
      "retrying pagination after re-auth must not reset recovered note draft",
    );
    assert.equal(findNotesStub()?.textContent, "已恢复的本地草稿");

    // Export while pagination is still incomplete -> must retain partial notice and recovered draft.
    const partialExportBtn = findBtn("导出部分 Markdown");
    assert.ok(partialExportBtn, "partial export button must remain visible");
    globalThis.__testRecordDetailReauth.setPollImpl(async () => ({ unchanged: true }));
    await act(async () => {
      partialExportBtn.click();
    });
    assert.equal(downloads.length, 1);
    assert.equal(downloads[0].built.partial, true);
    assert.equal(downloads[0].built.filename, "Algorithms 101-部分.md");
    assert.match(downloads[0].built.content, /尚未完整读取/);
    assert.match(downloads[0].built.content, /已恢复的本地草稿/);

    // Subsequent retry succeeds completely -> draft still preserved and full export restored.
    globalThis.__testRecordDetailReauth.setReadImpl(async (_id, _signal, options) => {
      const full = {
        classroom: makeClassroom(),
        analyses: [],
        segments: [makeSegment(0), makeSegment(1), makeSegment(2), makeSegment(3)],
        nextCursor: null,
      };
      options?.onProgress?.(full, { pagesLoaded: 1, complete: true });
      return full;
    });
    const retryBtn = findBtn("重试加载完整内容");
    assert.ok(retryBtn);
    await act(async () => {
      retryBtn.click();
    });
    assert.equal(loadNotesCalls, 1, "full pagination recovery must still preserve recovered draft");
    assert.equal(findNotesStub()?.textContent, "已恢复的本地草稿");

    const fullExportBtn = findBtn("导出 Markdown");
    await act(async () => {
      fullExportBtn.click();
    });
    assert.equal(downloads.length, 2);
    assert.equal(downloads[1].built.partial, false);
    assert.equal(downloads[1].built.filename, "Algorithms 101.md");
    assert.doesNotMatch(downloads[1].built.content, /尚未完整读取/);
    assert.match(downloads[1].built.content, /已恢复的本地草稿/);
  } finally {
    if (root) {
      await act(async () => {
        root.unmount();
      });
    }
    delete globalThis.__testRecordDetailReauth;
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
    globalThis.HTMLElement = prevHTMLElement;
    globalThis.HTMLIFrameElement = prevHTMLIFrameElement;
    globalThis.IS_REACT_ACT_ENVIRONMENT = prevActEnv;
  }
});
