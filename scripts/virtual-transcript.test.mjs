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
  HeightFenwickTree,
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

function assertFenwickParity(tree, heights, label) {
  const expected = buildHeightOffsets(heights.length, (i) => heights[i]);
  assert.equal(tree.length, heights.length, `${label}: length parity`);
  assert.equal(
    tree.totalHeight(),
    expected[heights.length],
    `${label}: totalHeight parity`,
  );
  for (let i = 0; i < heights.length; i++) {
    const clamped = heights[i] > 0 ? heights[i] : 1;
    assert.equal(tree.getHeight(i), clamped, `${label}: getHeight(${i})`);
    assert.equal(tree.getOffset(i), expected[i], `${label}: getOffset(${i})`);
  }
  assert.equal(
    tree.getOffset(heights.length),
    expected[heights.length],
    `${label}: getOffset(count)`,
  );

  const probeOffsets = [
    -10,
    0,
    1,
    Math.floor(expected[heights.length] / 3),
    Math.floor(expected[heights.length] / 2),
    Math.max(0, expected[heights.length] - 1),
    expected[heights.length],
    expected[heights.length] + 500,
    Number.NaN,
  ];
  for (let i = 0; i < heights.length; i += Math.max(1, Math.floor(heights.length / 25))) {
    probeOffsets.push(expected[i], Math.max(0, expected[i] - 1), expected[i] + 1);
  }
  for (const px of probeOffsets) {
    assert.equal(
      tree.findOffsetIndex(px),
      findOffsetIndex(expected, px),
      `${label}: findOffsetIndex(${px})`,
    );
  }

  for (const viewportHeight of [0, 320, 600]) {
    for (const scrollTop of [
      0,
      Math.floor(expected[heights.length] * 0.25),
      Math.floor(expected[heights.length] * 0.5),
      Math.max(0, expected[heights.length] - viewportHeight),
      expected[heights.length] + 200,
    ]) {
      const fenwickRange = computeVirtualRange({
        count: heights.length,
        offsets: tree,
        scrollTop,
        viewportHeight,
        overscan: 5,
        fallbackCount: 24,
      });
      const arrayRange = computeVirtualRange({
        count: heights.length,
        offsets: expected,
        scrollTop,
        viewportHeight,
        overscan: 5,
        fallbackCount: 24,
      });
      assert.deepEqual(
        fenwickRange,
        arrayRange,
        `${label}: computeVirtualRange(scrollTop=${scrollTop}, vh=${viewportHeight})`,
      );
    }
  }
}

test("HeightFenwickTree maintains exact parity with buildHeightOffsets across empty, floor clamping, appends, updates, and resets", () => {
  const tree = new HeightFenwickTree(16);

  // Empty state parity
  assertFenwickParity(tree, [], "empty");
  assert.equal(tree.getHeight(-1), 0);
  assert.equal(tree.getHeight(0), 0);
  assert.equal(tree.update(0, 50), false);

  // Append across multiple capacity doublings including <= 0 and NaN floor values
  const heights = [];
  for (let i = 0; i < 180; i++) {
    const raw =
      i % 29 === 0
        ? 0
        : i % 31 === 0
          ? -12
          : i % 37 === 0
            ? Number.NaN
            : 48 + ((i * 37) % 140);
    heights.push(raw);
    tree.append(raw);
  }
  assertFenwickParity(tree, heights, "after-appends");

  // Point updates (including no-op, floor clamping, out-of-bounds)
  assert.equal(tree.update(-1, 100), false);
  assert.equal(tree.update(heights.length, 100), false);
  assert.equal(tree.update(5, heights[5]), false);
  for (let i = 0; i < heights.length; i += 7) {
    const nextHeight = i % 2 === 0 ? 185 : 0;
    heights[i] = nextHeight;
    tree.update(i, nextHeight);
  }
  assertFenwickParity(tree, heights, "after-updates");

  // Interleaved append after updates
  for (let i = 0; i < 20; i++) {
    const hVal = 64 + i * 3;
    heights.push(hVal);
    tree.append(hVal);
  }
  assertFenwickParity(tree, heights, "after-interleaved-appends");

  // Shrink via reset
  const shrunk = heights.slice(0, 42);
  tree.reset(shrunk.length, (i) => shrunk[i]);
  assertFenwickParity(tree, shrunk, "after-shrink-reset");

  // Reset to empty
  tree.reset(0, () => 0);
  assertFenwickParity(tree, [], "after-empty-reset");
});

test("TranscriptList incremental Fenwick index handles ResizeObserver, stale entries, mode switches, container width resets, appends, shrinks, reorders, and scrollTarget jumps without O(N) rebuilds", async () => {
  const origRAF = globalThis.requestAnimationFrame;
  const origCAF = globalThis.cancelAnimationFrame;
  const origRO = globalThis.ResizeObserver;
  const origReset = HeightFenwickTree.prototype.reset;
  const origUpdate = HeightFenwickTree.prototype.update;
  const origAppend = HeightFenwickTree.prototype.append;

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

  const observers = [];
  class MockResizeObserver {
    constructor(cb) {
      this.cb = cb;
      this.targets = new Set();
      observers.push(this);
    }
    observe(node) {
      this.targets.add(node);
    }
    unobserve(node) {
      this.targets.delete(node);
    }
    disconnect() {
      this.targets.clear();
    }
    trigger(entries) {
      this.cb(entries, this);
    }
  }
  globalThis.ResizeObserver = MockResizeObserver;

  let resetCalls = 0;
  let updateCalls = 0;
  let appendCalls = 0;
  HeightFenwickTree.prototype.reset = function (...args) {
    resetCalls++;
    return origReset.apply(this, args);
  };
  HeightFenwickTree.prototype.update = function (...args) {
    updateCalls++;
    return origUpdate.apply(this, args);
  };
  HeightFenwickTree.prototype.append = function (...args) {
    appendCalls++;
    return origAppend.apply(this, args);
  };

  const segments = makeSegments(500);
  const scrollEl = doc.createElement("div");
  scrollEl.clientHeight = 600;
  scrollEl.clientWidth = 720;
  scrollEl.scrollTop = 0;
  const scrollRef = { current: scrollEl };

  let contentResizeCount = 0;
  const container = doc.createElement("div");
  const root = createRoot(container);

  const getSpacers = () => {
    const listEl = container.childNodes[0];
    const children = listEl.childNodes;
    const first = children[0];
    const last = children[children.length - 1];
    const topSpacer =
      first?.getAttribute?.("class") === "virtual-transcript-spacer"
        ? Number.parseFloat(first.style.height) || 0
        : 0;
    const bottomSpacer =
      last?.getAttribute?.("class") === "virtual-transcript-spacer" &&
      last !== first
        ? Number.parseFloat(last.style.height) || 0
        : 0;
    return { topSpacer, bottomSpacer };
  };

  try {
    await act(async () => {
      root.render(
        h(TranscriptList, {
          segments,
          showTranslation: true,
          scrollContainerRef: scrollRef,
          onContentResize: () => {
            contentResizeCount++;
          },
          overscan: 4,
        }),
      );
    });
    await flushFrames();

    assert.equal(resetCalls, 1, "initial mount resets Fenwick tree once");
    assert.equal(observers.length, 2, "mounts container and row ResizeObservers");
    const containerRO = observers[0];
    const rowRO = observers[1];

    // Measure first 3 visible rows via ResizeObserver — must NOT call reset()
    const rowWrappers = container.querySelectorAll(
      (el) => el.getAttribute("data-segment-id") !== null,
    );
    const measuredByMode = new Map();
    const row0 = rowWrappers[0];
    const row1 = rowWrappers[1];
    const row2 = rowWrappers[2];
    const resetsBeforeResize = resetCalls;
    const updatesBeforeResize = updateCalls;

    await act(async () => {
      rowRO.trigger([
        { target: row0, borderBoxSize: [{ blockSize: 140 }] },
        { target: row1, borderBoxSize: [{ blockSize: 165 }] },
        { target: row2, borderBoxSize: [{ blockSize: 120 }] },
      ]);
    });
    measuredByMode.set("b:seg-0", 140);
    measuredByMode.set("b:seg-1", 165);
    measuredByMode.set("b:seg-2", 120);

    assert.equal(
      resetCalls,
      resetsBeforeResize,
      "row ResizeObserver updates must not trigger O(N) tree reset",
    );
    assert.equal(
      updateCalls,
      updatesBeforeResize + 3,
      "each measured active row calls O(log N) update",
    );
    assert.equal(contentResizeCount, 1);

    // Verify spacers match buildHeightOffsets reference exactly
    const expectedBilingualOffsets = buildHeightOffsets(segments.length, (i) => {
      const seg = segments[i];
      return (
        measuredByMode.get("b:" + seg.id) ??
        estimateSegmentHeight(seg, true, "live")
      );
    });
    const expectedRangeAfterMeasure = computeVirtualRange({
      count: segments.length,
      offsets: expectedBilingualOffsets,
      scrollTop: 0,
      viewportHeight: 600,
      overscan: 4,
    });
    assert.deepEqual(getSpacers(), {
      topSpacer: expectedRangeAfterMeasure.topSpacer,
      bottomSpacer: expectedRangeAfterMeasure.bottomSpacer,
    });

    // <= 1 px jitter is ignored (no update, no onContentResize)
    const updatesBeforeJitter = updateCalls;
    const resizesBeforeJitter = contentResizeCount;
    await act(async () => {
      rowRO.trigger([{ target: row0, borderBoxSize: [{ blockSize: 141 }] }]);
    });
    assert.equal(updateCalls, updatesBeforeJitter);
    assert.equal(contentResizeCount, resizesBeforeJitter);

    // Verify scrollTarget jump uses measured Fenwick offsets accurately
    await act(async () => {
      root.render(
        h(TranscriptList, {
          segments,
          showTranslation: true,
          scrollContainerRef: scrollRef,
          onContentResize: () => {
            contentResizeCount++;
          },
          overscan: 4,
          scrollTarget: { segmentId: "seg-250", seq: 1 },
        }),
      );
    });
    await flushFrames();
    const seg250Top = expectedBilingualOffsets[250];
    const seg250Height = expectedBilingualOffsets[251] - seg250Top;
    const expectedJump = Math.max(
      0,
      seg250Top - Math.max(0, (600 - seg250Height) / 2),
    );
    assert.equal(
      scrollEl.scrollTop,
      expectedJump,
      "scrollTarget jump matches buildHeightOffsets after row measurements",
    );

    // Reset scroll back to top for mode-switch and stale-entry tests
    scrollEl.scrollTop = 0;
    await act(async () => {
      scrollEl.dispatchEvent({ type: "scroll" });
    });
    await flushFrames();

    // Switch to English-only mode (showTranslation: false) -> triggers reset
    const resetsBeforeModeSwitch = resetCalls;
    await act(async () => {
      root.render(
        h(TranscriptList, {
          segments,
          showTranslation: false,
          scrollContainerRef: scrollRef,
          onContentResize: () => {
            contentResizeCount++;
          },
          overscan: 4,
        }),
      );
    });
    await flushFrames();
    assert.equal(resetCalls, resetsBeforeModeSwitch + 1);

    // Measure seg-0 in English-only mode and verify exact parity
    const eRow0 = container.querySelectorAll(
      (el) => el.getAttribute("data-segment-id") === "seg-0",
    )[0];
    await act(async () => {
      rowRO.trigger([{ target: eRow0, borderBoxSize: [{ blockSize: 82 }] }]);
    });
    measuredByMode.set("e:seg-0", 82);

    const expectedEnglishOffsets = buildHeightOffsets(segments.length, (i) => {
      const seg = segments[i];
      return (
        measuredByMode.get("e:" + seg.id) ??
        estimateSegmentHeight(seg, false, "live")
      );
    });
    const expectedEnglishRange = computeVirtualRange({
      count: segments.length,
      offsets: expectedEnglishOffsets,
      scrollTop: 0,
      viewportHeight: 600,
      overscan: 4,
    });
    assert.deepEqual(getSpacers(), {
      topSpacer: expectedEnglishRange.topSpacer,
      bottomSpacer: expectedEnglishRange.bottomSpacer,
    });

    // Switch back to bilingual mode -> cached b:seg-0/1/2 heights are restored
    await act(async () => {
      root.render(
        h(TranscriptList, {
          segments,
          showTranslation: true,
          scrollContainerRef: scrollRef,
          onContentResize: () => {
            contentResizeCount++;
          },
          overscan: 4,
        }),
      );
    });
    await flushFrames();
    assert.deepEqual(getSpacers(), {
      topSpacer: expectedRangeAfterMeasure.topSpacer,
      bottomSpacer: expectedRangeAfterMeasure.bottomSpacer,
    });

    // Incremental tail append + unmeasured row edit must NOT call reset()
    const resetsBeforeAppend = resetCalls;
    const appendsBeforeAppend = appendCalls;
    const updatesBeforeEdit = updateCalls;
    const editedAndAppended = segments.map((seg, idx) =>
      idx === 400
        ? {
            ...seg,
            chinese:
              "这是一段很长很长的新译文，用来验证未测量行的估算高度可以通过增量 update 更新而不重建整棵树。".repeat(
                3,
              ),
          }
        : seg,
    );
    editedAndAppended.push(
      {
        id: "seg-500",
        offset_ms: 500 * 2000,
        english: "Appended live segment 500.",
        chinese: "追加的实时片段 500。",
      },
      {
        id: "seg-501",
        offset_ms: 501 * 2000,
        english: "Appended live segment 501.",
        chinese: "追加的实时片段 501。",
      },
    );
    await act(async () => {
      root.render(
        h(TranscriptList, {
          segments: editedAndAppended,
          showTranslation: true,
          scrollContainerRef: scrollRef,
          onContentResize: () => {
            contentResizeCount++;
          },
          overscan: 4,
        }),
      );
    });
    await flushFrames();
    assert.equal(
      resetCalls,
      resetsBeforeAppend,
      "tail append + in-place edit must not trigger full reset",
    );
    assert.equal(appendCalls, appendsBeforeAppend + 2);
    assert.equal(updateCalls, updatesBeforeEdit + 1);

    const expectedAfterAppendOffsets = buildHeightOffsets(
      editedAndAppended.length,
      (i) => {
        const seg = editedAndAppended[i];
        return (
          measuredByMode.get("b:" + seg.id) ??
          estimateSegmentHeight(seg, true, "live")
        );
      },
    );
    const expectedAfterAppendRange = computeVirtualRange({
      count: editedAndAppended.length,
      offsets: expectedAfterAppendOffsets,
      scrollTop: 0,
      viewportHeight: 600,
      overscan: 4,
    });
    assert.deepEqual(getSpacers(), {
      topSpacer: expectedAfterAppendRange.topSpacer,
      bottomSpacer: expectedAfterAppendRange.bottomSpacer,
    });

    // Container width change <= 4px must NOT reset measurements
    const resetsBeforeSmallWidth = resetCalls;
    scrollEl.clientWidth = 723;
    await act(async () => {
      containerRO.trigger([{ target: scrollEl }]);
    });
    assert.equal(resetCalls, resetsBeforeSmallWidth);

    // Container width change > 4px clears measured heights and resets Fenwick tree to estimates
    scrollEl.clientWidth = 900;
    await act(async () => {
      containerRO.trigger([{ target: scrollEl }]);
    });
    assert.equal(resetCalls, resetsBeforeSmallWidth + 1);
    const expectedEstimatedOffsets = buildHeightOffsets(
      editedAndAppended.length,
      (i) => estimateSegmentHeight(editedAndAppended[i], true, "live"),
    );
    const expectedEstimatedRange = computeVirtualRange({
      count: editedAndAppended.length,
      offsets: expectedEstimatedOffsets,
      scrollTop: 0,
      viewportHeight: 600,
      overscan: 4,
    });
    assert.deepEqual(getSpacers(), {
      topSpacer: expectedEstimatedRange.topSpacer,
      bottomSpacer: expectedEstimatedRange.bottomSpacer,
    });

    // Shrink list -> triggers reset and preserves parity
    const resetsBeforeShrink = resetCalls;
    const shrunkSegments = editedAndAppended.slice(0, 120);
    await act(async () => {
      root.render(
        h(TranscriptList, {
          segments: shrunkSegments,
          showTranslation: true,
          scrollContainerRef: scrollRef,
          onContentResize: () => {
            contentResizeCount++;
          },
          overscan: 4,
        }),
      );
    });
    await flushFrames();
    assert.equal(resetCalls, resetsBeforeShrink + 1);
    const expectedShrunkOffsets = buildHeightOffsets(
      shrunkSegments.length,
      (i) => estimateSegmentHeight(shrunkSegments[i], true, "live"),
    );
    const expectedShrunkRange = computeVirtualRange({
      count: shrunkSegments.length,
      offsets: expectedShrunkOffsets,
      scrollTop: 0,
      viewportHeight: 600,
      overscan: 4,
    });
    assert.deepEqual(getSpacers(), {
      topSpacer: expectedShrunkRange.topSpacer,
      bottomSpacer: expectedShrunkRange.bottomSpacer,
    });

    // Stale ResizeObserver entry for a removed/unmounted node must not update the tree
    const staleNode = doc.createElement("div");
    const updatesBeforeStale = updateCalls;
    await act(async () => {
      rowRO.trigger([{ target: staleNode, borderBoxSize: [{ blockSize: 210 }] }]);
    });
    assert.equal(updateCalls, updatesBeforeStale);

    // Reorder list (same length, swapped IDs) -> triggers reset and preserves parity
    const resetsBeforeReorder = resetCalls;
    const reorderedSegments = [...shrunkSegments];
    [reorderedSegments[0], reorderedSegments[1]] = [
      reorderedSegments[1],
      reorderedSegments[0],
    ];
    await act(async () => {
      root.render(
        h(TranscriptList, {
          segments: reorderedSegments,
          showTranslation: true,
          scrollContainerRef: scrollRef,
          onContentResize: () => {
            contentResizeCount++;
          },
          overscan: 4,
        }),
      );
    });
    await flushFrames();
    assert.equal(resetCalls, resetsBeforeReorder + 1);
  } finally {
    await act(async () => {
      root.unmount();
    });
    HeightFenwickTree.prototype.reset = origReset;
    HeightFenwickTree.prototype.update = origUpdate;
    HeightFenwickTree.prototype.append = origAppend;
    globalThis.ResizeObserver = origRO;
    globalThis.requestAnimationFrame = origRAF;
    globalThis.cancelAnimationFrame = origCAF;
  }
});

test("benchmark check: incremental HeightFenwickTree updates maintain parity and record before-and-after timings at 500 to 5,000 segments", (t) => {
  const sizes = [500, 1500, 5000];
  const updateCount = 100;

  for (const n of sizes) {
    const segments = makeSegments(n);
    const modePrefix = "b:";

    // Seed 50% of rows as measured
    const baselineMapInit = new Map();
    const incrementalMap = new Map();
    for (let i = 0; i < n; i += 2) {
      const hVal = 92 + (i % 45);
      baselineMapInit.set(modePrefix + segments[i].id, hVal);
      incrementalMap.set(modePrefix + segments[i].id, hVal);
    }

    const tree = new HeightFenwickTree(n);
    tree.reset(
      n,
      (i) =>
        incrementalMap.get(modePrefix + segments[i].id) ??
        estimateSegmentHeight(segments[i], true, "live"),
    );

    // Before: clone full Map + full buildHeightOffsets on each resize update
    let baselineMap = baselineMapInit;
    let baselineOffsets = buildHeightOffsets(
      n,
      (i) =>
        baselineMap.get(modePrefix + segments[i].id) ??
        estimateSegmentHeight(segments[i], true, "live"),
    );
    const tBeforeStart = performance.now();
    for (let u = 0; u < updateCount; u++) {
      const idx = (u * 37) % n;
      const nextH = 110 + ((u * 13) % 80);
      baselineMap = new Map(baselineMap);
      baselineMap.set(modePrefix + segments[idx].id, nextH);
      baselineOffsets = buildHeightOffsets(
        n,
        (i) =>
          baselineMap.get(modePrefix + segments[i].id) ??
          estimateSegmentHeight(segments[i], true, "live"),
      );
    }
    const beforeMs = performance.now() - tBeforeStart;

    // After: mutate Map in place + O(log N) HeightFenwickTree.update
    const tAfterStart = performance.now();
    for (let u = 0; u < updateCount; u++) {
      const idx = (u * 37) % n;
      const nextH = 110 + ((u * 13) % 80);
      incrementalMap.set(modePrefix + segments[idx].id, nextH);
      tree.update(idx, nextH);
    }
    const afterMs = performance.now() - tAfterStart;

    // Verify exact parity after all 100 updates
    assert.equal(tree.totalHeight(), baselineOffsets[n]);
    const midScroll = Math.floor(baselineOffsets[n] / 2);
    assert.deepEqual(
      computeVirtualRange({
        count: n,
        offsets: tree,
        scrollTop: midScroll,
        viewportHeight: 600,
        overscan: 6,
      }),
      computeVirtualRange({
        count: n,
        offsets: baselineOffsets,
        scrollTop: midScroll,
        viewportHeight: 600,
        overscan: 6,
      }),
    );

    const speedup = afterMs > 0 ? beforeMs / afterMs : Infinity;
    t.diagnostic(
      `n=${n} (${updateCount} updates): before=${beforeMs.toFixed(3)}ms (${(beforeMs / updateCount).toFixed(4)}ms/op) vs after=${afterMs.toFixed(3)}ms (${(afterMs / updateCount).toFixed(5)}ms/op), speedup=${speedup.toFixed(1)}x`,
    );
  }
});
