import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import React, {
  act,
  createElement as h,
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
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
  }
  setAttribute(k, v) {
    this.attributes[k] = String(v);
  }
  removeAttribute(k) {
    delete this.attributes[k];
  }
  getAttribute(k) {
    return this.attributes[k] ?? null;
  }
  querySelector(predicate) {
    for (const child of this.childNodes) {
      if (child instanceof FakeElement) {
        if (predicate(child)) return child;
        const found = child.querySelector(predicate);
        if (found) return found;
      }
    }
    return null;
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

async function loadTsModule(relativePath, replacements = []) {
  let source = await readFile(new URL(relativePath, import.meta.url), "utf8");
  for (const [pattern, replacement] of replacements) {
    source = source.replace(pattern, replacement);
  }
  const compiled = ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ES2022,
      jsx: ts.JsxEmit.React,
    },
  }).outputText;
  return await import(
    "data:text/javascript;base64," + Buffer.from(compiled).toString("base64")
  );
}

const typesSource = await readFile(
  new URL("../lib/classroom-types.ts", import.meta.url),
  "utf8",
);
const typesCompiled = ts.transpileModule(typesSource, {
  compilerOptions: {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ES2022,
  },
}).outputText;
const typesDataUrl =
  "data:text/javascript;base64," +
  Buffer.from(typesCompiled).toString("base64");
const reactUrl = import.meta.resolve("react");

const micLevelMeterSource = await readFile(
  new URL("../components/mic-level-meter.tsx", import.meta.url),
  "utf8",
);
const micLevelMeterCompiled = ts.transpileModule(micLevelMeterSource, {
  compilerOptions: {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ES2022,
    jsx: ts.JsxEmit.React,
  },
}).outputText;
const micLevelMeterDataUrl =
  "data:text/javascript;base64," +
  Buffer.from(
    `import React from ${JSON.stringify(reactUrl)};\n${micLevelMeterCompiled}`,
  ).toString("base64");

const { displaySegments } = await loadTsModule("../lib/semantic-translation.ts");
const { LevelMeter, RecordingTimer } = await loadTsModule(
  "../components/live-telemetry.tsx",
  [
    [/^"use client";\s*/m, `import React from ${JSON.stringify(reactUrl)};\n`],
    [/from\s+"react"/g, `from ${JSON.stringify(reactUrl)}`],
    [/"@\/lib\/classroom-types"/g, JSON.stringify(typesDataUrl)],
    [/"@\/components\/mic-level-meter"/g, JSON.stringify(micLevelMeterDataUrl)],
  ],
);

function makeSegments(count) {
  return Array.from({ length: count }, (_, i) => ({
    id: `seg-${i}`,
    offset_ms: i * 1000,
    english: `Sentence number ${i} in the live lecture.`,
    chinese: `第 ${i} 句课堂翻译内容。`,
  }));
}

test("2,000-segment live session: 10 level updates, 4 timer ticks, and 10 note keystrokes cause 0 idle Home renders, 1 displaySegments call, and 0 TranscriptRow reconciliations during typing", async () => {
  const initialSegments = makeSegments(2000);
  let displayCalls = 0;
  const trackedDisplaySegments = (rows) => {
    displayCalls++;
    return displaySegments(rows);
  };

  let homeRenders = 0;
  let scrollEffectRuns = 0;
  let rowRenders = 0;
  let listRenders = 0;

  const TrackedRow = memo(function TrackedRow({
    segment,
    showTranslation,
    onRetryTranslation,
  }) {
    rowRenders++;
    return h(
      "article",
      { className: "transcript-row" },
      h("span", { className: "timestamp" }, String(segment.offset_ms)),
      h(
        "div",
        null,
        h("p", { className: "english" }, segment.english),
        showTranslation && h("p", { className: "chinese" }, segment.chinese),
        segment.translationError &&
          h("button", { onClick: () => onRetryTranslation(segment) }, "retry"),
      ),
    );
  });

  const TrackedList = memo(function TrackedList({
    segments,
    showTranslation,
    onRetryTranslation,
  }) {
    listRenders++;
    return h(
      React.Fragment,
      null,
      segments.map((segment) =>
        h(TrackedRow, {
          key: segment.id,
          segment,
          showTranslation,
          onRetryTranslation,
        }),
      ),
    );
  });

  // Intercept setInterval and performance.now to drive exact 500ms timer ticks deterministically.
  const origSetInterval = globalThis.setInterval;
  const origClearInterval = globalThis.clearInterval;
  const origPerfNow = performance.now.bind(performance);
  let fakeNow = 100_000;
  const intervals = new Map();
  let nextTimerId = 1;
  performance.now = () => fakeNow;
  globalThis.setInterval = (fn, ms) => {
    const id = nextTimerId++;
    intervals.set(id, { fn, ms });
    return id;
  };
  globalThis.clearInterval = (id) => {
    intervals.delete(id);
  };

  let api = null;
  function SimulatedHome() {
    homeRenders++;
    const [rawSegments] = useState(initialSegments);
    const [notes, setNotes] = useState("");
    const [interim] = useState("");
    const [follow] = useState(true);
    const [translation] = useState(true);
    const [running] = useState(true);
    const [elapsedBase] = useState(0);
    const [startedAt] = useState(100_000);

    const levelRef = useRef(0);
    const levelListeners = useRef(new Set());
    const publishLevel = useCallback((next) => {
      if (levelRef.current === next) return;
      levelRef.current = next;
      for (const listener of levelListeners.current) listener();
    }, []);
    const subscribeLevel = useCallback((listener) => {
      levelListeners.current.add(listener);
      return () => {
        levelListeners.current.delete(listener);
      };
    }, []);
    const getLevel = useCallback(() => levelRef.current, []);

    const visibleSegments = useMemo(
      () => trackedDisplaySegments(rawSegments),
      [rawSegments],
    );
    const retryTranslation = useCallback(() => {}, []);

    useEffect(() => {
      scrollEffectRuns++;
    }, [visibleSegments, interim, follow]);

    useEffect(() => {
      api = { publishLevel, setNotes };
    }, [publishLevel]);

    return h(
      "div",
      null,
      h(TrackedList, {
        segments: visibleSegments,
        showTranslation: translation,
        onRetryTranslation: retryTranslation,
      }),
      h(LevelMeter, { subscribe: subscribeLevel, getLevel }),
      h(RecordingTimer, { running, baseMs: elapsedBase, startedAt }),
      h("textarea", { value: notes, readOnly: true }),
    );
  }

  const container = doc.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(h(SimulatedHome));
    });

    assert.equal(homeRenders, 1);
    assert.equal(displayCalls, 1);
    assert.equal(scrollEffectRuns, 1);
    assert.equal(listRenders, 1);
    assert.equal(rowRenders, 2000);

    // 10 audio level updates
    const homeBeforeTelemetry = homeRenders;
    const rowsBeforeTelemetry = rowRenders;
    for (let i = 1; i <= 10; i++) {
      await act(async () => {
        api.publishLevel(i / 10);
      });
    }
    const bar = container.querySelector((el) => el.tagName === "I");
    assert.equal(bar.style.width, "100%");

    // 4 timer ticks (500ms each -> 2s total -> "00:02")
    assert.equal(intervals.size, 1);
    for (let i = 1; i <= 4; i++) {
      fakeNow += 500;
      await act(async () => {
        for (const { fn } of intervals.values()) fn();
      });
    }
    const timerEl = container.querySelector(
      (el) => el.getAttribute("class") === "timer" || el.attributes.class === "timer" || el.tagName === "SPAN" && el.textContent === "00:02",
    );
    assert.equal(timerEl?.textContent, "00:02");

    // Verify 0 Home renders, 0 TranscriptRow reconciliations, 0 extra displaySegments calls, 0 scroll effects during idle telemetry
    assert.equal(homeRenders - homeBeforeTelemetry, 0);
    assert.equal(rowRenders - rowsBeforeTelemetry, 0);
    assert.equal(displayCalls, 1);
    assert.equal(scrollEffectRuns, 1);

    // 10 note keystrokes
    const rowsBeforeTyping = rowRenders;
    const listBeforeTyping = listRenders;
    for (let i = 1; i <= 10; i++) {
      await act(async () => {
        api.setNotes("n".repeat(i));
      });
    }
    assert.equal(homeRenders, 11);
    assert.equal(displayCalls, 1);
    assert.equal(scrollEffectRuns, 1);
    assert.equal(listRenders - listBeforeTyping, 0);
    assert.equal(rowRenders - rowsBeforeTyping, 0);
  } finally {
    await act(async () => {
      root.unmount();
    });
    performance.now = origPerfNow;
    globalThis.setInterval = origSetInterval;
    globalThis.clearInterval = origClearInterval;
  }
});

test("RecordingTimer resets tick delta cleanly across stop and resume without flashing prior duration", async () => {
  const origSetInterval = globalThis.setInterval;
  const origClearInterval = globalThis.clearInterval;
  const origPerfNow = performance.now.bind(performance);
  let fakeNow = 50_000;
  const intervals = new Map();
  let nextTimerId = 1;
  performance.now = () => fakeNow;
  globalThis.setInterval = (fn, ms) => {
    const id = nextTimerId++;
    intervals.set(id, { fn, ms });
    return id;
  };
  globalThis.clearInterval = (id) => {
    intervals.delete(id);
  };

  const container = doc.createElement("div");
  const root = createRoot(container);
  try {
    // Session 1: starts at 0, runs for 10 seconds
    await act(async () => {
      root.render(
        h(RecordingTimer, { running: true, baseMs: 0, startedAt: 50_000 }),
      );
    });
    assert.equal(container.textContent, "00:00");

    fakeNow = 60_000;
    await act(async () => {
      for (const { fn } of intervals.values()) fn();
    });
    assert.equal(container.textContent, "00:10");

    // Stop at 10s -> baseMs finalized to 10_000, startedAt = 0
    await act(async () => {
      root.render(
        h(RecordingTimer, { running: false, baseMs: 10_000, startedAt: 0 }),
      );
    });
    assert.equal(container.textContent, "00:10");
    assert.equal(intervals.size, 0);

    // Session 2: resume at 10s with new startedAt = 70_000 -> must NOT flash 00:20
    fakeNow = 70_000;
    await act(async () => {
      root.render(
        h(RecordingTimer, { running: true, baseMs: 10_000, startedAt: 70_000 }),
      );
    });
    assert.equal(container.textContent, "00:10");

    // Advance 2s in session 2 -> 00:12
    fakeNow = 72_000;
    await act(async () => {
      for (const { fn } of intervals.values()) fn();
    });
    assert.equal(container.textContent, "00:12");
  } finally {
    await act(async () => {
      root.unmount();
    });
    performance.now = origPerfNow;
    globalThis.setInterval = origSetInterval;
    globalThis.clearInterval = origClearInterval;
  }
});

test("RecordingTimer ignores wall-clock Date.now jumps and stays monotonic", async () => {
  const origSetInterval = globalThis.setInterval;
  const origClearInterval = globalThis.clearInterval;
  const origDateNow = Date.now;
  const origPerfNow = performance.now.bind(performance);
  let fakeWall = 1_700_000_000_000;
  let fakeMono = 10_000;
  const intervals = new Map();
  let nextTimerId = 1;
  Date.now = () => fakeWall;
  performance.now = () => fakeMono;
  globalThis.setInterval = (fn, ms) => {
    const id = nextTimerId++;
    intervals.set(id, { fn, ms });
    return id;
  };
  globalThis.clearInterval = (id) => {
    intervals.delete(id);
  };

  const container = doc.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        h(RecordingTimer, { running: true, baseMs: 5_000, startedAt: 10_000 }),
      );
    });
    assert.equal(container.textContent, "00:05");

    // Wall clock jumps forward by 1 hour; monotonic clock advances 3 seconds.
    fakeWall += 3_600_000;
    fakeMono += 3_000;
    await act(async () => {
      for (const { fn } of intervals.values()) fn();
    });
    assert.equal(container.textContent, "00:08");

    // Wall clock jumps backward by 2 hours; monotonic clock advances 2 more seconds.
    fakeWall -= 7_200_000;
    fakeMono += 2_000;
    await act(async () => {
      for (const { fn } of intervals.values()) fn();
    });
    assert.equal(container.textContent, "00:10");
  } finally {
    await act(async () => {
      root.unmount();
    });
    Date.now = origDateNow;
    performance.now = origPerfNow;
    globalThis.setInterval = origSetInterval;
    globalThis.clearInterval = origClearInterval;
  }
});

test("RecordDetail memoization avoids recomputing displaySegments when toggling translation visibility", async () => {
  const segments = makeSegments(200);
  let calls = 0;
  const trackedDisplay = (rows) => {
    calls++;
    return displaySegments(rows);
  };
  let toggleFn = null;
  function SimulatedRecordDetail() {
    const [data] = useState({ segments });
    const [translation, setTranslation] = useState(true);
    const rawSegments = data?.segments;
    const visibleSegments = useMemo(
      () => (rawSegments ? trackedDisplay(rawSegments) : []),
      [rawSegments],
    );
    useEffect(() => {
      toggleFn = () => setTranslation((v) => !v);
    }, []);
    return h(
      "section",
      null,
      visibleSegments.map((s) =>
        h(
          "article",
          { key: s.id },
          h("p", null, s.english),
          translation && h("p", { className: "record-chinese" }, s.chinese),
        ),
      ),
    );
  }
  const container = doc.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(h(SimulatedRecordDetail));
    });
    assert.equal(calls, 1);
    for (let i = 0; i < 5; i++) {
      await act(async () => {
        toggleFn();
      });
    }
    assert.equal(calls, 1);
  } finally {
    await act(async () => {
      root.unmount();
    });
  }
});

test("RecordingTimer pauses during capture stall and resumes cleanly from accumulated baseMs without flashing prior duration", async () => {
  const origSetInterval = globalThis.setInterval;
  const origClearInterval = globalThis.clearInterval;
  const origPerfNow = performance.now.bind(performance);
  let fakeNow = 200_000;
  const intervals = new Map();
  let nextTimerId = 1;
  performance.now = () => fakeNow;
  globalThis.setInterval = (fn, ms) => {
    const id = nextTimerId++;
    intervals.set(id, { fn, ms });
    return id;
  };
  globalThis.clearInterval = (id) => {
    intervals.delete(id);
  };

  const container = doc.createElement("div");
  const root = createRoot(container);
  try {
    // Active recording starts at 00:00
    await act(async () => {
      root.render(
        h(RecordingTimer, { running: true, baseMs: 0, startedAt: 200_000 }),
      );
    });
    assert.equal(container.textContent, "00:00");

    // Advances 7s -> 00:07
    fakeNow = 207_000;
    await act(async () => {
      for (const { fn } of intervals.values()) fn();
    });
    assert.equal(container.textContent, "00:07");

    // Capture stalls -> running becomes false, baseMs freezes at 7_000, startedAt = 0
    await act(async () => {
      root.render(
        h(RecordingTimer, { running: false, baseMs: 7_000, startedAt: 0 }),
      );
    });
    assert.equal(container.textContent, "00:07");
    assert.equal(intervals.size, 0);

    // 30s pass while stalled -> timer must remain paused at 00:07
    fakeNow = 237_000;
    assert.equal(container.textContent, "00:07");

    // Frames resume -> running becomes true with new startedAt = 237_000, must not flash 00:14
    await act(async () => {
      root.render(
        h(RecordingTimer, { running: true, baseMs: 7_000, startedAt: 237_000 }),
      );
    });
    assert.equal(container.textContent, "00:07");

    // Advance 3s after recovery -> 00:10
    fakeNow = 240_000;
    await act(async () => {
      for (const { fn } of intervals.values()) fn();
    });
    assert.equal(container.textContent, "00:10");
  } finally {
    await act(async () => {
      root.unmount();
    });
    performance.now = origPerfNow;
    globalThis.setInterval = origSetInterval;
    globalThis.clearInterval = origClearInterval;
  }
});

test("Source wiring preserves isolated telemetry, memoized displaySegments, and WebMCP snapshot fields", async () => {
  const [hookSource, homeSource, recordSource] = await Promise.all([
    readFile(new URL("../hooks/use-classroom.ts", import.meta.url), "utf8"),
    readFile(new URL("../app/page.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/records/[id]/page.tsx", import.meta.url), "utf8"),
  ]);
  assert.doesNotMatch(hookSource, /setInterval\(\s*\(\)\s*=>\s*setElapsed/);
  assert.match(
    hookSource,
    /useMemo\(\(\)\s*=>\s*displaySegments\(segments\),\s*\[segments\]\)/,
  );
  assert.match(hookSource, /const retryTranslation = useCallback\(/);
  assert.match(
    hookSource,
    /onLevel:\s*(?:publishLevel|\([^)]*\)\s*=>\s*\{[\s\S]*?publishLevel\()/,
  );
  assert.match(hookSource, /subscribeAudioDeviceChanges\(/);
  assert.match(hookSource, /onCaptureHealth:/);
  assert.match(homeSource, /<TranscriptList/);
  assert.match(homeSource, /<LevelMeter/);
  assert.match(homeSource, /<RecordingTimer/);
  assert.match(homeSource, /running=\{recording && !c\.capturePaused\}/);
  assert.match(homeSource, /c\.resumeCapture\(\)/);
  assert.match(homeSource, /useWebMcp\(\{[\s\S]*rawFragments:\s*c\.rawSegments/);
  assert.match(recordSource, /useMemo\(/);
  assert.doesNotMatch(
    hookSource,
    /const (?:startTime|resumedAt) = Date\.now\(\)|Date\.now\(\) - started\.current/,
  );
  assert.match(hookSource, /const startTime = performance\.now\(\)/);
  assert.match(hookSource, /const resumedAt = performance\.now\(\)/);
  assert.match(hookSource, /performance\.now\(\) - started\.current/);
});
