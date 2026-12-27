import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { act, createElement as h } from "react";
import ts from "typescript";

// Minimal DOM environment for React 19 createRoot in Node tests.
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
    const listeners = this._listeners.get(event.type);
    if (listeners) {
      for (const fn of listeners) fn(event);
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
  set textContent(v) {
    this._v = String(v);
  }
}

class FakeElement extends FakeNode {
  constructor(tag) {
    super(1, tag.toUpperCase());
    this.tagName = tag.toUpperCase();
    this.attributes = {};
    this.style = {};
    this.namespaceURI = "http://www.w3.org/1999/xhtml";
    this.scrollTop = 0;
    this.clientHeight = 600;
    this.clientWidth = 720;
    this.offsetHeight = 96;
  }
  setAttribute(k, v) {
    this.attributes[k] = String(v);
  }
  setAttributeNS(_ns, k, v) {
    this.attributes[k] = String(v);
  }
  removeAttribute(k) {
    delete this.attributes[k];
  }
  getAttribute(k) {
    return this.attributes[k] ?? null;
  }
  querySelectorAll(predicate, out = []) {
    for (const child of this.childNodes) {
      if (child instanceof FakeElement) {
        if (predicate(child)) out.push(child);
        child.querySelectorAll(predicate, out);
      }
    }
    return out;
  }
}

class FakeIFrameElement extends FakeElement {
  constructor() {
    super("iframe");
  }
}

class FakeDocument extends FakeNode {
  constructor() {
    super(9, "#document");
    this.documentElement = this.createElement("html");
    this.body = this.createElement("body");
    this.documentElement.appendChild(this.body);
    this.defaultView = null;
  }
  createElement(tag) {
    const el = new FakeElement(tag);
    el.ownerDocument = this;
    return el;
  }
  createElementNS(ns, tag) {
    const el = new FakeElement(tag);
    el.namespaceURI = ns;
    el.ownerDocument = this;
    return el;
  }
  createTextNode(v) {
    const t = new FakeText(v);
    t.ownerDocument = this;
    return t;
  }
  createComment(v) {
    const c = new FakeNode(8, "#comment");
    c.nodeValue = v;
    c.ownerDocument = this;
    return c;
  }
}

const doc = new FakeDocument();
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
globalThis.window = globalThis;
globalThis.document = doc;
doc.defaultView = globalThis;
globalThis.Node = FakeNode;
globalThis.Element = FakeElement;
globalThis.HTMLElement = FakeElement;
globalThis.HTMLIFrameElement = FakeIFrameElement;
globalThis.Text = FakeText;

const { createRoot } = await import("react-dom/client");

const reactUrl = import.meta.resolve("react");
const lucideUrl = import.meta.resolve("lucide-react");

async function compileToDataUrl(relativePath, replacements = [], isTsx = false) {
  let source = await readFile(new URL(relativePath, import.meta.url), "utf8");
  source = source.replace(/^"use client";\s*/m, "");
  if (isTsx) {
    source = source.replaceAll('"react"', JSON.stringify(reactUrl));
    source = source.replaceAll('"lucide-react"', JSON.stringify(lucideUrl));
  }
  for (const [from, to] of replacements) {
    source = source.replaceAll(from, to);
  }
  const compiled = ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ES2022,
      ...(isTsx ? { jsx: ts.JsxEmit.React } : {}),
    },
  }).outputText;
  const wrapped = isTsx
    ? `import React from ${JSON.stringify(reactUrl)};\n${compiled}`
    : compiled;
  return (
    "data:text/javascript;base64," + Buffer.from(wrapped).toString("base64")
  );
}

const typesDataUrl = await compileToDataUrl("../lib/classroom-types.ts");
const virtualListDataUrl = await compileToDataUrl("../lib/virtual-list.ts");
const summaryMarkdownDataUrl = await compileToDataUrl(
  "../lib/summary-markdown.ts",
);
const transcriptSearchDataUrl = await compileToDataUrl(
  "../lib/transcript-search.ts",
  [["@/lib/summary-markdown", summaryMarkdownDataUrl]],
);
const segmentEditStubUrl =
  "data:text/javascript;base64," +
  Buffer.from(
    "export function hasActiveTextSelection() { return false; }\nexport function computeCaretOffsetFromClick(_container, _x, _y, fallbackLength) { return fallbackLength; }",
  ).toString("base64");
const popoverStubUrl =
  "data:text/javascript;base64," +
  Buffer.from(
    `export function Popover({ children }) { return children; }
export function PopoverTrigger({ children }) { return children; }
export function PopoverContent() { return null; }
export function PopoverAnchor({ children }) { return children; }`,
  ).toString("base64");
const bilingualRowDataUrl = await compileToDataUrl(
  "../components/bilingual-transcript-row.tsx",
  [
    ["@/components/ui/popover", popoverStubUrl],
    ["@/lib/classroom-types", typesDataUrl],
    ["@/lib/transcript-search", transcriptSearchDataUrl],
    ["@/lib/segment-edit", segmentEditStubUrl],
  ],
  true,
);
const transcriptListDataUrl = await compileToDataUrl(
  "../components/transcript-list.tsx",
  [
    ["@/lib/classroom-types", typesDataUrl],
    ["@/components/bilingual-transcript-row", bilingualRowDataUrl],
    ["@/lib/virtual-list", virtualListDataUrl],
  ],
  true,
);

const {
  buildHeightOffsets,
  computeVirtualRange,
  estimateSegmentHeight,
  findOffsetIndex,
} = await import(virtualListDataUrl);
const { TranscriptList } = await import(transcriptListDataUrl);

function makeSegments(count) {
  return Array.from({ length: count }, (_, i) => ({
    id: `seg-${i}`,
    offset_ms: i * 2000,
    english: `Sentence ${i} discussing distributed systems and lecture transcripts.`,
    chinese: `第 ${i} 句课堂中文字幕内容。`,
    ...(i === 1 ? { translationError: true, chinese: "" } : {}),
  }));
}

test("virtual-list math bounds 3,000 dynamic rows to visible range plus overscan", () => {
  const segments = makeSegments(3000);
  const offsets = buildHeightOffsets(segments.length, (i) =>
    estimateSegmentHeight(segments[i], true, "live"),
  );
  assert.equal(offsets.length, 3001);
  assert.equal(offsets[0], 0);
  assert.ok(offsets[3000] > 200_000);

  // Top of list
  const topRange = computeVirtualRange({
    count: segments.length,
    offsets,
    scrollTop: 0,
    viewportHeight: 600,
    overscan: 5,
  });
  assert.equal(topRange.startIndex, 0);
  assert.equal(topRange.topSpacer, 0);
  assert.ok(topRange.endIndex < 20);
  assert.ok(topRange.bottomSpacer > 0);

  // Middle of list
  const midPx = offsets[1500];
  assert.equal(findOffsetIndex(offsets, midPx), 1500);
  const midRange = computeVirtualRange({
    count: segments.length,
    offsets,
    scrollTop: midPx,
    viewportHeight: 600,
    overscan: 5,
  });
  assert.equal(midRange.startIndex, 1495);
  assert.ok(midRange.endIndex - midRange.startIndex + 1 <= 25);
  assert.equal(midRange.topSpacer, offsets[midRange.startIndex]);
  assert.ok(midRange.bottomSpacer > 0);

  // Bottom of list
  const bottomRange = computeVirtualRange({
    count: segments.length,
    offsets,
    scrollTop: offsets[3000] - 600,
    viewportHeight: 600,
    overscan: 5,
  });
  assert.equal(bottomRange.endIndex, 2999);
  assert.equal(bottomRange.bottomSpacer, 0);
  assert.ok(bottomRange.endIndex - bottomRange.startIndex + 1 <= 25);

  // SSR / unmeasured viewportHeight === 0 still bounds mounted rows
  const ssrRange = computeVirtualRange({
    count: segments.length,
    offsets,
    scrollTop: 0,
    viewportHeight: 0,
    fallbackCount: 24,
  });
  assert.equal(ssrRange.startIndex, 0);
  assert.equal(ssrRange.endIndex, 23);
});

test("TranscriptList mounts only visible rows plus overscan for 3,000 segments in live and archive variants", async () => {
  const origRAF = globalThis.requestAnimationFrame;
  const origCAF = globalThis.cancelAnimationFrame;
  const pendingFrames = new Map();
  let nextFrame = 1;
  globalThis.requestAnimationFrame = (cb) => {
    const id = nextFrame++;
    pendingFrames.set(id, cb);
    return id;
  };
  globalThis.cancelAnimationFrame = (id) => {
    pendingFrames.delete(id);
  };
  const flushFrames = async () => {
    const cbs = [...pendingFrames.values()];
    pendingFrames.clear();
    await act(async () => {
      for (const cb of cbs) cb(performance.now());
    });
  };

  const segments = makeSegments(3000);
  const scrollEl = doc.createElement("div");
  scrollEl.clientHeight = 600;
  scrollEl.clientWidth = 720;
  scrollEl.scrollTop = 0;
  const scrollRef = { current: scrollEl };

  const retried = [];
  const container = doc.createElement("div");
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(
        h(TranscriptList, {
          segments,
          showTranslation: true,
          onRetryTranslation: (seg) => retried.push(seg.id),
          scrollContainerRef: scrollRef,
          overscan: 4,
        }),
      );
    });
    await flushFrames();

    const liveRows = container.querySelectorAll(
      (el) => el.tagName === "ARTICLE" && el.getAttribute("class") === "transcript-row",
    );
    assert.ok(
      liveRows.length > 0 && liveRows.length <= 25,
      `expected bounded live DOM rows, got ${liveRows.length}`,
    );

    // Retry button is rendered for seg-1 (which has translationError: true)
    const retryButtons = container.querySelectorAll(
      (el) => el.tagName === "BUTTON" && el.getAttribute("class") === "translation-retry",
    );
    assert.equal(retryButtons.length, 1);

    // Scroll to the middle of the 3,000-segment lecture
    scrollEl.scrollTop = 120_000;
    await act(async () => {
      scrollEl.dispatchEvent({ type: "scroll" });
    });
    await flushFrames();

    const midRowWrappers = container.querySelectorAll(
      (el) => el.getAttribute("data-segment-id") !== null,
    );
    assert.ok(
      midRowWrappers.length > 0 && midRowWrappers.length <= 25,
      `expected bounded mid-scroll DOM rows, got ${midRowWrappers.length}`,
    );
    const firstMidId = midRowWrappers[0].getAttribute("data-segment-id");
    assert.notEqual(
      firstMidId,
      "seg-0",
      "scrolling down should unmount initial rows and mount middle rows",
    );

    // Toggle translation off and verify archive variant also bounds DOM rows
    await act(async () => {
      root.render(
        h(TranscriptList, {
          segments,
          showTranslation: false,
          variant: "archive",
          scrollContainerRef: scrollRef,
          overscan: 4,
        }),
      );
    });
    await flushFrames();

    const archiveRows = container.querySelectorAll(
      (el) =>
        el.tagName === "ARTICLE" &&
        el.getAttribute("class") === "record-transcript",
    );
    assert.ok(
      archiveRows.length > 0 && archiveRows.length <= 35,
      `expected bounded archive DOM rows, got ${archiveRows.length}`,
    );
    const chineseParas = container.querySelectorAll(
      (el) => el.getAttribute("class") === "record-chinese",
    );
    assert.equal(
      chineseParas.length,
      0,
      "toggling showTranslation=false should hide archive Chinese paragraphs",
    );
  } finally {
    await act(async () => {
      root.unmount();
    });
    globalThis.requestAnimationFrame = origRAF;
    globalThis.cancelAnimationFrame = origCAF;
  }
});

test("TranscriptList consumes scrollTarget once per seq without pulling back on segment updates, and re-scrolls on a new seq", async () => {
  const origRAF = globalThis.requestAnimationFrame;
  const origCAF = globalThis.cancelAnimationFrame;
  const pendingFrames = new Map();
  let nextFrame = 1;
  globalThis.requestAnimationFrame = (cb) => {
    const id = nextFrame++;
    pendingFrames.set(id, cb);
    return id;
  };
  globalThis.cancelAnimationFrame = (id) => {
    pendingFrames.delete(id);
  };
  const flushFrames = async () => {
    const cbs = [...pendingFrames.values()];
    pendingFrames.clear();
    await act(async () => {
      for (const cb of cbs) cb(performance.now());
    });
  };

  const segments = makeSegments(3000);
  const scrollEl = doc.createElement("div");
  scrollEl.clientHeight = 600;
  scrollEl.clientWidth = 720;
  scrollEl.scrollTop = 0;
  const scrollRef = { current: scrollEl };

  const container = doc.createElement("div");
  const root = createRoot(container);

  try {
    // Initial jump to seg-20 (seq: 1)
    await act(async () => {
      root.render(
        h(TranscriptList, {
          segments,
          showTranslation: true,
          scrollContainerRef: scrollRef,
          overscan: 4,
          scrollTarget: { segmentId: "seg-20", seq: 1 },
        }),
      );
    });
    await flushFrames();

    const jumpedTop = scrollEl.scrollTop;
    assert.ok(
      jumpedTop > 0,
      `expected scrollTop to jump to seg-20, got ${jumpedTop}`,
    );

    // User scrolls elsewhere while parent still holds the same scrollTarget seq
    scrollEl.scrollTop = 120_000;
    await act(async () => {
      scrollEl.dispatchEvent({ type: "scroll" });
    });
    await flushFrames();

    // New transcript segment arrives & an existing translation updates
    const updatedSegments = [
      ...segments.map((seg, idx) =>
        idx === 1 ? { ...seg, chinese: "重试后的中文译文。", translationError: false } : seg,
      ),
      {
        id: "seg-3000",
        offset_ms: 3000 * 2000,
        english: "New live utterance appended after user scrolled away.",
        chinese: "用户滚动后新增的实时转写。",
      },
    ];
    await act(async () => {
      root.render(
        h(TranscriptList, {
          segments: updatedSegments,
          showTranslation: true,
          scrollContainerRef: scrollRef,
          overscan: 4,
          scrollTarget: { segmentId: "seg-20", seq: 1 },
        }),
      );
    });
    await flushFrames();

    assert.equal(
      scrollEl.scrollTop,
      120_000,
      "same scrollTarget seq must not pull scrollTop back when segments update",
    );

    // Clicking the same row again increments seq and should re-scroll to seg-20
    await act(async () => {
      root.render(
        h(TranscriptList, {
          segments: updatedSegments,
          showTranslation: true,
          scrollContainerRef: scrollRef,
          overscan: 4,
          scrollTarget: { segmentId: "seg-20", seq: 2 },
        }),
      );
    });
    await flushFrames();

    assert.equal(
      scrollEl.scrollTop,
      jumpedTop,
      "clicking the same row with a new seq should scroll back to seg-20",
    );

    // Deferred scrollTarget (target not yet present) waits until segment arrives, then consumes once
    await act(async () => {
      root.render(
        h(TranscriptList, {
          segments: updatedSegments,
          showTranslation: true,
          scrollContainerRef: scrollRef,
          overscan: 4,
          scrollTarget: { segmentId: "seg-3001", seq: 3 },
        }),
      );
    });
    await flushFrames();
    assert.equal(scrollEl.scrollTop, jumpedTop);

    const paginatedSegments = [
      ...updatedSegments,
      {
        id: "seg-3001",
        offset_ms: 3001 * 2000,
        english: "Deferred paginated segment.",
        chinese: "后续分页加载的转写。",
      },
    ];
    await act(async () => {
      root.render(
        h(TranscriptList, {
          segments: paginatedSegments,
          showTranslation: true,
          scrollContainerRef: scrollRef,
          overscan: 4,
          scrollTarget: { segmentId: "seg-3001", seq: 3 },
        }),
      );
    });
    await flushFrames();
    const seg3001Top = scrollEl.scrollTop;
    assert.ok(
      seg3001Top > 200_000,
      `expected scrollTop to jump to newly arrived seg-3001, got ${seg3001Top}`,
    );

    // After deferred target is consumed, user scrolling away is preserved on further updates
    scrollEl.scrollTop = 50_000;
    await act(async () => {
      scrollEl.dispatchEvent({ type: "scroll" });
    });
    await flushFrames();
    await act(async () => {
      root.render(
        h(TranscriptList, {
          segments: [...paginatedSegments],
          showTranslation: true,
          scrollContainerRef: scrollRef,
          overscan: 4,
          scrollTarget: { segmentId: "seg-3001", seq: 3 },
        }),
      );
    });
    await flushFrames();
    assert.equal(scrollEl.scrollTop, 50_000);
  } finally {
    await act(async () => {
      root.unmount();
    });
    globalThis.requestAnimationFrame = origRAF;
    globalThis.cancelAnimationFrame = origCAF;
  }
});
