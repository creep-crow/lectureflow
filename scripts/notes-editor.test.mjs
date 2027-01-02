import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import React, { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const reactUrl = import.meta.resolve("react");
const lucideUrl = import.meta.resolve("lucide-react");

function asModule(code) {
  return "data:text/javascript;base64," + Buffer.from(code).toString("base64");
}

async function compileModule(relativePath, replacements = [], isTsx = false) {
  let source = await readFile(path.join(root, relativePath), "utf8");
  source = source.replace(/^"use client";\s*/m, "");
  source = source.replaceAll('"react"', JSON.stringify(reactUrl));
  if (isTsx) {
    source = source.replaceAll('"lucide-react"', JSON.stringify(lucideUrl));
  }
  for (const [pattern, replacement] of replacements) {
    source = source.replaceAll(pattern, replacement);
  }
  const output = ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ES2022,
      ...(isTsx ? { jsx: ts.JsxEmit.React } : {}),
    },
  }).outputText;
  return isTsx
    ? `import React from ${JSON.stringify(reactUrl)};\n${output}`
    : output;
}

const classroomTypesUrl = asModule(await compileModule("lib/classroom-types.ts"));
const summaryMarkdownLibUrl = asModule(
  await compileModule("lib/summary-markdown.ts"),
);
const transcriptSearchLibUrl = asModule(
  await compileModule("lib/transcript-search.ts", [
    ["@/lib/summary-markdown", summaryMarkdownLibUrl],
  ]),
);
const summaryMarkdownComponentUrl = asModule(
  await compileModule(
    "components/summary-markdown.tsx",
    [
      ["@/lib/summary-markdown", summaryMarkdownLibUrl],
      ["@/lib/transcript-search", transcriptSearchLibUrl],
      [
        "const rootRef = useRef<HTMLDivElement>(null);",
        "if (globalThis.__notesEditorTestSpy) globalThis.__notesEditorTestSpy.summaryMarkdownRenders += 1;\n  const rootRef = useRef<HTMLDivElement>(null);",
      ],
      [
        "return renderBlocks(",
        "if (globalThis.__notesEditorTestSpy) globalThis.__notesEditorTestSpy.summaryMarkdownAstRenders += 1;\n    return renderBlocks(",
      ],
    ],
    true,
  ),
);
const liveStatusRegionUrl = asModule(
  await compileModule("components/live-status-region.tsx", [], true),
);
const notesAutosaveStubUrl = asModule(`
export const MAX_NOTES_LENGTH = 20000;
`);
const notesEditorUrl = asModule(
  await compileModule(
    "components/notes-editor.tsx",
    [
      ["@/components/live-status-region", liveStatusRegionUrl],
      ["@/components/summary-markdown", summaryMarkdownComponentUrl],
      ["@/lib/classroom-types", classroomTypesUrl],
      ["@/lib/notes-autosave", notesAutosaveStubUrl],
      ["@/lib/summary-markdown", summaryMarkdownLibUrl],
      [
        "const textareaRef = useRef<HTMLTextAreaElement>(null);",
        "if (globalThis.__notesEditorTestSpy) globalThis.__notesEditorTestSpy.notesEditorRenders += 1;\n  const textareaRef = useRef<HTMLTextAreaElement>(null);",
      ],
    ],
    true,
  ),
);

const { collectSummaryMarkdownTimestampOffsets } = await import(
  summaryMarkdownLibUrl
);
const { NotesEditor } = await import(notesEditorUrl);

function createFakeDom() {
  class FakeNode {
    constructor(nodeType, nodeName) {
      this.nodeType = nodeType;
      this.nodeName = nodeName;
      this.parentNode = null;
      this.childNodes = [];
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
    get previousSibling() {
      if (!this.parentNode) return null;
      const idx = this.parentNode.childNodes.indexOf(this);
      return idx > 0 ? this.parentNode.childNodes[idx - 1] || null : null;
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
      if (idx === -1) this.childNodes.push(child);
      else this.childNodes.splice(idx, 0, child);
      return child;
    }
    removeChild(child) {
      const idx = this.childNodes.indexOf(child);
      if (idx !== -1) {
        this.childNodes.splice(idx, 1);
        child.parentNode = null;
      }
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
      const ownListeners = this._listeners.get(event.type);
      if (ownListeners) {
        for (const fn of ownListeners) fn(event);
      }
      let node = this.parentNode;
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
      this.selectionStart = 0;
      this.selectionEnd = 0;
      this.scrollHeight = 0;
      this.clientHeight = 0;
      this.scrollTop = 0;
      this.focused = false;
      this.scrolledIntoView = false;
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
      this.focused = true;
    }
    scrollIntoView() {
      this.scrolledIntoView = true;
    }
    setSelectionRange(start, end) {
      this.selectionStart = start;
      this.selectionEnd = end;
    }
    getBoundingClientRect() {
      return { top: 0, left: 0, width: 100, height: 20, right: 100, bottom: 20 };
    }
  }

  class FakeDocument extends FakeNode {
    constructor() {
      super(9, "#document");
      this.defaultView = null;
      this.documentElement = new FakeElement("html");
      this.documentElement.ownerDocument = this;
      this.body = new FakeElement("body");
      this.body.ownerDocument = this;
      this.documentElement.appendChild(this.body);
      this.appendChild(this.documentElement);
      this.activeElement = this.body;
    }
    createElement(tag) {
      const el = new FakeElement(tag);
      el.ownerDocument = this;
      return el;
    }
    createElementNS(_ns, tag) {
      return this.createElement(tag);
    }
    createTextNode(text) {
      const t = new FakeText(text);
      t.ownerDocument = this;
      return t;
    }
    createComment() {
      const n = new FakeNode(8, "#comment");
      n.ownerDocument = this;
      return n;
    }
  }

  const document = new FakeDocument();
  const window = {
    document,
    navigator: { userAgent: "node" },
    HTMLElement: FakeElement,
    HTMLTextAreaElement: FakeElement,
    HTMLIFrameElement: FakeElement,
    SVGElement: FakeElement,
    Element: FakeElement,
    Node: FakeNode,
    addEventListener() {},
    removeEventListener() {},
    requestAnimationFrame: (cb) => {
      cb(0);
      return 1;
    },
    cancelAnimationFrame() {},
  };
  document.defaultView = window;

  return {
    document,
    window,
    findAll(rootNode, predicate) {
      const out = [];
      const walk = (n) => {
        if (predicate(n)) out.push(n);
        for (const c of n.childNodes || []) walk(c);
      };
      walk(rootNode);
      return out;
    },
    reactPropsOf(node) {
      const key = Object.keys(node).find((k) => k.startsWith("__reactProps$"));
      return key ? node[key] : null;
    },
  };
}

function installFakeDom(dom) {
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    HTMLTextAreaElement: globalThis.HTMLTextAreaElement,
    HTMLIFrameElement: globalThis.HTMLIFrameElement,
    SVGElement: globalThis.SVGElement,
    Element: globalThis.Element,
    Node: globalThis.Node,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  };
  globalThis.window = dom.window;
  globalThis.document = dom.document;
  globalThis.HTMLElement = dom.window.HTMLElement;
  globalThis.HTMLTextAreaElement = dom.window.HTMLTextAreaElement;
  globalThis.HTMLIFrameElement = dom.window.HTMLIFrameElement;
  globalThis.SVGElement = dom.window.SVGElement;
  globalThis.Element = dom.window.Element;
  globalThis.Node = dom.window.Node;
  globalThis.requestAnimationFrame = dom.window.requestAnimationFrame;
  globalThis.cancelAnimationFrame = dom.window.cancelAnimationFrame;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  return () => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete globalThis[k];
      else globalThis[k] = v;
    }
  };
}

function baseProps(overrides = {}) {
  return {
    value: "## 监督学习要点\n\n- [00:28] 监督学习示例\n- [01:02:05] 泛化能力",
    onChange: () => {},
    saveState: "saved",
    dirty: false,
    error: "",
    onSave: () => {},
    onDiscard: () => {},
    ...overrides,
  };
}

test("NotesEditor renders textarea in edit mode and SummaryMarkdown timestamp chips with active state in preview mode", () => {
  const editHtml = renderToStaticMarkup(
    React.createElement(NotesEditor, baseProps({ defaultMode: "edit" })),
  );
  assert.match(editHtml, /<textarea[^>]*class="notes-editor"/);
  assert.match(editHtml, /编辑<\/button>/);
  assert.match(editHtml, /预览<\/button>/);
  assert.doesNotMatch(editHtml, /class="notes-preview"/);

  const previewHtml = renderToStaticMarkup(
    React.createElement(
      NotesEditor,
      baseProps({
        defaultMode: "preview",
        onTimestampClick: () => {},
        activeTimestampMs: 28_000,
      }),
    ),
  );
  assert.doesNotMatch(previewHtml, /<textarea/);
  assert.match(previewHtml, /class="notes-preview"[^>]*role="region"[^>]*aria-label="我的课堂笔记预览"/);
  assert.match(
    previewHtml,
    /<button[^>]*class="summary-timestamp-chip is-active"[^>]*data-timestamp-ms="28000"[^>]*>00:28<\/button>/,
  );
  assert.match(
    previewHtml,
    /<button[^>]*class="summary-timestamp-chip"[^>]*data-timestamp-ms="3725000"[^>]*>01:02:05<\/button>/,
  );
});

test("NotesEditor shows subtle empty hint in preview mode with one-click switch to edit mode", async () => {
  const dom = createFakeDom();
  const restore = installFakeDom(dom);
  const { createRoot } = await import("react-dom/client");
  const container = dom.document.createElement("div");
  dom.document.body.appendChild(container);
  let root;
  try {
    root = createRoot(container);
    await act(async () => {
      root.render(
        React.createElement(
          NotesEditor,
          baseProps({ value: "   ", defaultMode: "preview" }),
        ),
      );
    });
    assert.equal(
      dom.findAll(container, (n) => n.tagName === "TEXTAREA").length,
      0,
    );
    const emptyBtn = dom.findAll(
      container,
      (n) =>
        n.tagName === "BUTTON" &&
        typeof n.className === "string" &&
        n.className.includes("notes-preview-empty-btn"),
    )[0];
    assert.ok(emptyBtn, "expected one-click switch to edit button in empty preview");

    await act(async () => {
      dom.reactPropsOf(emptyBtn)?.onClick?.();
    });
    assert.equal(
      dom.findAll(container, (n) => n.tagName === "TEXTAREA").length,
      1,
      "clicking empty preview button should switch to edit mode",
    );
  } finally {
    if (root) {
      await act(async () => {
        root.unmount();
      });
    }
    restore();
  }
});

test("NotesEditor dispatches onTimestampClick in preview mode and auto-switches to edit on insert timestamp, bookmark insert, and activeMatchRange", async () => {
  const dom = createFakeDom();
  const restore = installFakeDom(dom);
  const { createRoot } = await import("react-dom/client");
  const container = dom.document.createElement("div");
  dom.document.body.appendChild(container);
  let root;

  const clickedTimestamps = [];
  let currentValue = "第一行 [00:28] 重点";

  function Harness({ activeMatchRange = null }) {
    const [val, setVal] = React.useState(currentValue);
    return React.createElement(NotesEditor, {
      ...baseProps({
        value: val,
        onChange: (next) => {
          currentValue = next;
          setVal(next);
        },
        defaultMode: "preview",
        onTimestampClick: (ms) => clickedTimestamps.push(ms),
        activeTimestampMs: 28_000,
        getCurrentTimestampMs: () => 46_000,
        bookmarkedSegments: [
          {
            id: "seg-1",
            offset_ms: 95_000,
            english: "Generalization matters",
            chinese: "泛化很重要",
          },
        ],
        activeMatchRange,
      }),
    });
  }

  try {
    root = createRoot(container);
    await act(async () => {
      root.render(React.createElement(Harness));
    });

    // 1. Clicking [00:28] chip in preview mode dispatches onTimestampClick(28000).
    const markdownRoot = dom.findAll(
      container,
      (n) =>
        typeof n.className === "string" &&
        n.className.includes("summary-markdown"),
    )[0];
    const chipBtn = dom.findAll(
      container,
      (n) =>
        n.tagName === "BUTTON" && n.getAttribute("data-timestamp-ms") === "28000",
    )[0];
    assert.ok(markdownRoot && chipBtn, "expected rendered timestamp chip");
    await act(async () => {
      dom.reactPropsOf(markdownRoot)?.onClick?.({
        target: chipBtn,
        currentTarget: markdownRoot,
      });
    });
    assert.deepEqual(clickedTimestamps, [28_000]);

    // 2. Clicking 插入时间戳 while in preview mode switches to edit and appends [00:46].
    const insertBtn = dom.findAll(
      container,
      (n) =>
        n.tagName === "BUTTON" &&
        typeof n.className === "string" &&
        n.className.includes("notes-timestamp-btn"),
    )[0];
    assert.ok(insertBtn, "expected insert timestamp button");
    await act(async () => {
      dom.reactPropsOf(insertBtn)?.onClick?.();
    });
    assert.equal(currentValue, "第一行 [00:28] 重点 [00:46] ");
    const textareaAfterInsert = dom.findAll(
      container,
      (n) => n.tagName === "TEXTAREA",
    )[0];
    assert.ok(textareaAfterInsert, "expected switch to edit mode after insert");
    assert.equal(textareaAfterInsert.selectionStart, currentValue.length);

    // 3. Switch back to preview, open bookmarks, and click bookmark '+' button -> switches to edit and inserts [01:35].
    const previewToggleBtn = dom.findAll(
      container,
      (n) =>
        n.tagName === "BUTTON" &&
        typeof n.className === "string" &&
        n.className.includes("notes-mode-btn") &&
        n.textContent === "预览",
    )[0];
    await act(async () => {
      dom.reactPropsOf(previewToggleBtn)?.onClick?.();
    });
    assert.equal(
      dom.findAll(container, (n) => n.tagName === "TEXTAREA").length,
      0,
    );

    const bookmarksToggle = dom.findAll(
      container,
      (n) =>
        n.tagName === "BUTTON" &&
        typeof n.className === "string" &&
        n.className.includes("notes-bookmarks-toggle"),
    )[0];
    await act(async () => {
      dom.reactPropsOf(bookmarksToggle)?.onClick?.();
    });
    const bookmarkInsertBtn = dom.findAll(
      container,
      (n) =>
        n.tagName === "BUTTON" &&
        typeof n.className === "string" &&
        n.className.includes("notes-bookmark-insert-btn"),
    )[0];
    assert.ok(bookmarkInsertBtn, "expected bookmark insert button");
    await act(async () => {
      dom.reactPropsOf(bookmarkInsertBtn)?.onClick?.();
    });
    assert.equal(currentValue, "第一行 [00:28] 重点 [00:46] [01:35] ");
    assert.equal(
      dom.findAll(container, (n) => n.tagName === "TEXTAREA").length,
      1,
      "bookmark insert should switch back to edit mode",
    );

    // 4. Switch to preview again and trigger activeMatchRange -> switches to edit and selects matched range.
    const previewToggleBtn2 = dom.findAll(
      container,
      (n) =>
        n.tagName === "BUTTON" &&
        typeof n.className === "string" &&
        n.className.includes("notes-mode-btn") &&
        n.textContent === "预览",
    )[0];
    await act(async () => {
      dom.reactPropsOf(previewToggleBtn2)?.onClick?.();
    });
    assert.equal(
      dom.findAll(container, (n) => n.tagName === "TEXTAREA").length,
      0,
    );

    await act(async () => {
      root.render(
        React.createElement(Harness, {
          activeMatchRange: { start: 0, end: 3, seq: 1 },
        }),
      );
    });
    const textareaAfterMatch = dom.findAll(
      container,
      (n) => n.tagName === "TEXTAREA",
    )[0];
    assert.ok(textareaAfterMatch, "activeMatchRange should switch to edit mode");
    assert.equal(textareaAfterMatch.selectionStart, 0);
    assert.equal(textareaAfterMatch.selectionEnd, 3);
  } finally {
    if (root) {
      await act(async () => {
        root.unmount();
      });
    }
    restore();
  }
});

test("NotesEditor defaultMode='auto' picks preview only when initial notes contain timestamps", () => {
  const withTsHtml = renderToStaticMarkup(
    React.createElement(
      NotesEditor,
      baseProps({ defaultMode: "auto", value: "要点 [00:28] 复习" }),
    ),
  );
  assert.match(withTsHtml, /class="notes-preview"[^>]*role="region"/);
  assert.doesNotMatch(withTsHtml, /<textarea/);

  const withoutTsHtml = renderToStaticMarkup(
    React.createElement(
      NotesEditor,
      baseProps({ defaultMode: "auto", value: "纯文本笔记，没有时间戳" }),
    ),
  );
  assert.match(withoutTsHtml, /<textarea[^>]*class="notes-editor"/);
  assert.doesNotMatch(withoutTsHtml, /class="notes-preview"/);
});

test("NotesEditor resets lastSelectionRef on external value replacement and cancels pending rAF on unmount", async () => {
  const dom = createFakeDom();
  const scheduled = new Map();
  let nextFrameId = 1;
  const cancelledIds = [];
  dom.window.requestAnimationFrame = (cb) => {
    const id = nextFrameId++;
    scheduled.set(id, cb);
    return id;
  };
  dom.window.cancelAnimationFrame = (id) => {
    cancelledIds.push(id);
    scheduled.delete(id);
  };
  const restore = installFakeDom(dom);
  const { createRoot } = await import("react-dom/client");
  const container = dom.document.createElement("div");
  dom.document.body.appendChild(container);
  let root;

  let currentValue = "0123456789";

  function Harness({ value }) {
    return React.createElement(
      NotesEditor,
      baseProps({
        value,
        onChange: (next) => {
          currentValue = next;
        },
        defaultMode: "edit",
        getCurrentTimestampMs: () => 12_000,
      }),
    );
  }

  try {
    root = createRoot(container);
    await act(async () => {
      root.render(React.createElement(Harness, { value: currentValue }));
    });

    // Place caret in the middle (offset 3), then switch to preview mode.
    const textarea = dom.findAll(container, (n) => n.tagName === "TEXTAREA")[0];
    textarea.selectionStart = 3;
    textarea.selectionEnd = 3;
    const previewBtn = dom.findAll(
      container,
      (n) =>
        n.tagName === "BUTTON" &&
        typeof n.className === "string" &&
        n.className.includes("notes-mode-btn") &&
        n.textContent === "预览",
    )[0];
    await act(async () => {
      dom.reactPropsOf(previewBtn)?.onClick?.();
    });

    // External value replacement (e.g. conflict merge / discard) should clear stale selection.
    currentValue = "外部替换后的新笔记";
    await act(async () => {
      root.render(React.createElement(Harness, { value: currentValue }));
    });

    // Insert timestamp from preview mode -> should append to the end, not offset 3.
    const insertBtn = dom.findAll(
      container,
      (n) =>
        n.tagName === "BUTTON" &&
        typeof n.className === "string" &&
        n.className.includes("notes-timestamp-btn"),
    )[0];
    await act(async () => {
      dom.reactPropsOf(insertBtn)?.onClick?.();
    });
    assert.equal(currentValue, "外部替换后的新笔记 [00:12] ");
    assert.equal(scheduled.size, 1, "expected rAF scheduled to focus textarea");
    const pendingId = [...scheduled.keys()][0];

    // Unmounting before the frame fires should cancel the scheduled rAF.
    await act(async () => {
      root.unmount();
    });
    root = null;
    assert.deepEqual(cancelledIds, [pendingId]);
  } finally {
    if (root) {
      await act(async () => {
        root.unmount();
      });
    }
    restore();
  }
});

test("NotesEditor is memoized, skips re-renders on unrelated parent updates and unrelated timestamps, highlights matching gated timestamps, and keeps ref-backed onExport fresh", async () => {
  const dom = createFakeDom();
  const restore = installFakeDom(dom);
  const { createRoot } = await import("react-dom/client");
  const container = dom.document.createElement("div");
  dom.document.body.appendChild(container);
  let root;

  const spy = {
    notesEditorRenders: 0,
    summaryMarkdownRenders: 0,
    summaryMarkdownAstRenders: 0,
  };
  globalThis.__notesEditorTestSpy = spy;

  const exportedSegments = [];
  let api = null;

  function SimulatedHost() {
    const [activeAudioSegmentId, setActiveAudioSegmentId] =
      React.useState("seg-0");
    const [activeTimestampMs, setActiveTimestampMs] = React.useState(null);
    const [notesValue] = React.useState(
      "## 复习笔记\n\n- [00:28] 梯度下降\n- [01:30] 泛化误差",
    );

    const onChange = React.useCallback(() => {}, []);
    const onSave = React.useCallback(() => {}, []);
    const onDiscard = React.useCallback(() => {}, []);
    const onTimestampClick = React.useCallback(() => {}, []);
    const getCurrentTimestampMs = React.useCallback(() => 0, []);
    const bookmarkedSegments = React.useMemo(() => [], []);
    const onBookmarkClick = React.useCallback(() => {}, []);

    const latestExport = () => {
      exportedSegments.push(activeAudioSegmentId);
    };
    const exportRef = React.useRef(latestExport);
    React.useEffect(() => {
      exportRef.current = latestExport;
    });
    const handleExportNotes = React.useCallback(() => {
      exportRef.current();
    }, []);

    const notesTimestampOffsets = React.useMemo(
      () => collectSummaryMarkdownTimestampOffsets(notesValue),
      [notesValue],
    );
    const notesActiveTimestampMs =
      activeTimestampMs !== null && notesTimestampOffsets.has(activeTimestampMs)
        ? activeTimestampMs
        : null;

    React.useEffect(() => {
      api = { setActiveAudioSegmentId, setActiveTimestampMs };
    }, []);

    return React.createElement(
      "div",
      { "data-active-seg": activeAudioSegmentId },
      React.createElement(NotesEditor, {
        value: notesValue,
        onChange,
        saveState: "saved",
        localDraftState: "unavailable",
        dirty: false,
        error: "",
        onSave,
        onDiscard,
        onExport: handleExportNotes,
        exporting: false,
        activeMatchRange: null,
        getCurrentTimestampMs,
        bookmarkedSegments,
        onBookmarkClick,
        onTimestampClick,
        activeTimestampMs: notesActiveTimestampMs,
        defaultMode: "auto",
      }),
    );
  }

  try {
    root = createRoot(container);
    await act(async () => {
      root.render(React.createElement(SimulatedHost));
    });
    assert.equal(spy.notesEditorRenders, 1, "initial mount renders NotesEditor once");
    assert.equal(spy.summaryMarkdownRenders, 1, "initial mount renders SummaryMarkdown once");
    assert.equal(spy.summaryMarkdownAstRenders, 1, "initial mount renders AST once");

    // 1. Unrelated parent state changes (passive audio playback segment updates) -> 0 re-renders.
    for (let i = 1; i <= 20; i++) {
      await act(async () => {
        api.setActiveAudioSegmentId(`seg-${i}`);
      });
    }
    assert.equal(
      spy.notesEditorRenders,
      1,
      "passive playback parent updates must trigger 0 NotesEditor re-renders",
    );
    assert.equal(
      spy.summaryMarkdownRenders,
      1,
      "passive playback parent updates must trigger 0 SummaryMarkdown re-renders",
    );

    // Clicking export with stable ref-backed callback still reads the latest parent state ("seg-20").
    const exportBtn = dom.findAll(
      container,
      (n) =>
        n.tagName === "BUTTON" &&
        typeof n.textContent === "string" &&
        n.textContent.includes("导出 Markdown"),
    )[0];
    assert.ok(exportBtn, "expected export button when localDraftState is unavailable");
    await act(async () => {
      dom.reactPropsOf(exportBtn)?.onClick?.();
    });
    assert.deepEqual(
      exportedSegments,
      ["seg-20"],
      "stable ref-backed onExport must invoke latest parent handler",
    );

    // 2. Unrelated timestamp jumps and null resets -> 0 NotesEditor & 0 SummaryMarkdown re-renders.
    for (const unrelatedMs of [5_000, null, 45_000, null, 120_000, null]) {
      await act(async () => {
        api.setActiveTimestampMs(unrelatedMs);
      });
    }
    assert.equal(
      spy.notesEditorRenders,
      1,
      "unrelated timestamps must trigger 0 NotesEditor re-renders",
    );
    assert.equal(
      spy.summaryMarkdownAstRenders,
      1,
      "unrelated timestamps must trigger 0 SummaryMarkdown AST re-renders",
    );

    // 3. Matching timestamp ([00:28] = 28000ms) -> re-renders once and highlights the matching chip.
    await act(async () => {
      api.setActiveTimestampMs(28_000);
    });
    assert.equal(spy.notesEditorRenders, 2);
    assert.equal(spy.summaryMarkdownAstRenders, 2);
    const chip28 = dom.findAll(
      container,
      (n) =>
        n.tagName === "BUTTON" && n.getAttribute("data-timestamp-ms") === "28000",
    )[0];
    const chip90 = dom.findAll(
      container,
      (n) =>
        n.tagName === "BUTTON" && n.getAttribute("data-timestamp-ms") === "90000",
    )[0];
    assert.ok(chip28?.className.includes("is-active"), "matching chip must be highlighted");
    assert.ok(!chip90?.className.includes("is-active"), "non-matching chip must not be highlighted");

    // 4. Clearing activeTimestampMs back to null -> re-renders once and clears highlight.
    await act(async () => {
      api.setActiveTimestampMs(null);
    });
    assert.equal(spy.notesEditorRenders, 3);
    assert.equal(spy.summaryMarkdownAstRenders, 3);
    const chip28AfterClear = dom.findAll(
      container,
      (n) =>
        n.tagName === "BUTTON" && n.getAttribute("data-timestamp-ms") === "28000",
    )[0];
    assert.ok(
      !chip28AfterClear?.className.includes("is-active"),
      "clearing activeTimestampMs must remove is-active highlight",
    );
  } finally {
    delete globalThis.__notesEditorTestSpy;
    if (root) {
      await act(async () => {
        root.unmount();
      });
    }
    restore();
  }
});

test("Source wiring connects key, stable onExport, onTimestampClick, gated notesActiveTimestampMs, and defaultMode on both live and archive pages", async () => {
  const [homeSrc, recordSrc] = await Promise.all([
    readFile(path.join(root, "app/page.tsx"), "utf8"),
    readFile(path.join(root, "app/records/[id]/page.tsx"), "utf8"),
  ]);

  assert.match(
    homeSrc,
    /const notesTimestampOffsets = useMemo\(\s*\(\) => collectSummaryMarkdownTimestampOffsets\(c\.notes\),\s*\[c\.notes\],?\s*\);/,
  );
  assert.match(
    homeSrc,
    /<NotesEditor[\s\S]*key=\{c\.current\.id\}[\s\S]*onExport=\{handleExportNotes\}[\s\S]*onTimestampClick=\{onSummaryTimestampClick\}[\s\S]*activeTimestampMs=\{notesActiveTimestampMs\}[\s\S]*defaultMode="edit"/,
  );
  assert.match(
    recordSrc,
    /const notesTimestampOffsets = useMemo\(\s*\(\) => collectSummaryMarkdownTimestampOffsets\(notes\.draft\),\s*\[notes\.draft\],?\s*\);/,
  );
  assert.match(
    recordSrc,
    /<NotesEditor[\s\S]*key=\{data\.classroom\.id\}[\s\S]*onExport=\{handleExportNotes\}[\s\S]*onTimestampClick=\{onSummaryTimestampClick\}[\s\S]*activeTimestampMs=\{notesActiveTimestampMs\}[\s\S]*defaultMode="auto"/,
  );
});
