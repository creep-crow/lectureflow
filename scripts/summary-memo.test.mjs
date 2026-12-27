import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  act,
  createElement as h,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import ts from "typescript";

// Minimal DOM shim for React 19 createRoot + event delegation tests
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
    return this.childNodes[0] ?? null;
  }
  get lastChild() {
    return this.childNodes[this.childNodes.length - 1] ?? null;
  }
  get nextSibling() {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
  }
  get previousSibling() {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx > 0 ? (this.parentNode.childNodes[idx - 1] ?? null) : null;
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
    event.target = event.target ?? this;
    const visit = (node) => {
      event.currentTarget = node;
      const listeners = node._listeners.get(event.type);
      if (listeners) {
        for (const fn of listeners) fn(event);
      }
      if (event.bubbles && node.parentNode) {
        visit(node.parentNode);
      }
    };
    visit(this);
    return !event.defaultPrevented;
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
    this.className = "";
    this.scrolled = 0;
  }
  setAttribute(k, v) {
    const val = String(v);
    this.attributes.set(k, val);
    if (k === "class") this.className = val;
  }
  removeAttribute(k) {
    this.attributes.delete(k);
    if (k === "class") this.className = "";
  }
  getAttribute(k) {
    return this.attributes.has(k) ? this.attributes.get(k) : null;
  }
  scrollIntoView() {
    this.scrolled += 1;
  }
  querySelector(selector) {
    const match = selector.match(/^mark\[data-summary-match-index="(\d+)"\]$/);
    if (!match) return null;
    const expected = match[1];
    return findAll(
      this,
      (n) =>
        n.tagName === "MARK" &&
        n.getAttribute("data-summary-match-index") === expected,
    )[0] ?? null;
  }
}

class FakeIFrameElement extends FakeElement {}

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

function asModule(code) {
  return "data:text/javascript;base64," + Buffer.from(code).toString("base64");
}

async function compileModule(relativePath, replacements = [], isTsx = false) {
  let source = await readFile(new URL(relativePath, import.meta.url), "utf8");
  source = source.replace(/^"use client";\s*/m, "");
  source = source.replaceAll('"react"', JSON.stringify(reactUrl));
  if (isTsx) {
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
  return asModule(
    isTsx ? `import React from ${JSON.stringify(reactUrl)};\n${compiled}` : compiled,
  );
}

const markdownLibUrl = await compileModule("../lib/summary-markdown.ts");
const searchLibUrl = await compileModule("../lib/transcript-search.ts", [
  ["@/lib/summary-markdown", markdownLibUrl],
]);
const classroomTypesUrl = await compileModule("../lib/classroom-types.ts");

// Instrument SummaryMarkdown renders by wrapping parseSummaryMarkdown / render count via a spy proxy
globalThis.__summaryRenderSpy = {
  rendersByContent: new Map(),
  totalRenders: 0,
  reset() {
    this.rendersByContent.clear();
    this.totalRenders = 0;
  },
};

const rawSummaryMdSource = await readFile(
  new URL("../components/summary-markdown.tsx", import.meta.url),
  "utf8",
);
const instrumentedSummaryMdSource = rawSummaryMdSource
  .replace(/^"use client";\s*/m, "")
  .replaceAll('"react"', JSON.stringify(reactUrl))
  .replaceAll('"@/lib/summary-markdown"', JSON.stringify(markdownLibUrl))
  .replaceAll('"@/lib/transcript-search"', JSON.stringify(searchLibUrl))
  .replace(
    "const rootRef = useRef<HTMLDivElement>(null);",
    `globalThis.__summaryRenderSpy.totalRenders += 1;
     globalThis.__summaryRenderSpy.rendersByContent.set(
       content,
       (globalThis.__summaryRenderSpy.rendersByContent.get(content) ?? 0) + 1,
     );
     const rootRef = useRef<HTMLDivElement>(null);`,
  );
const instrumentedSummaryMdUrl = asModule(
  `import React from ${JSON.stringify(reactUrl)};\n` +
    ts.transpileModule(instrumentedSummaryMdSource, {
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.ES2022,
        jsx: ts.JsxEmit.React,
      },
    }).outputText,
);

const summaryCardUrl = await compileModule(
  "../components/summary-card.tsx",
  [
    ['"@/components/summary-markdown"', JSON.stringify(instrumentedSummaryMdUrl)],
    ['"@/lib/transcript-search"', JSON.stringify(searchLibUrl)],
    ['"@/lib/classroom-types"', JSON.stringify(classroomTypesUrl)],
  ],
  true,
);

const { collectSummaryMarkdownTimestampOffsets } = await import(markdownLibUrl);
const {
  buildDetailSearchMatches,
  buildNotesDetailMatches,
  buildSummaryDetailMatches,
  buildTranscriptDetailMatches,
  combineDetailSearchMatches,
  findTextMatchRanges,
} = await import(searchLibUrl);
const { SummaryMarkdown } = await import(instrumentedSummaryMdUrl);
const { SummaryCard } = await import(summaryCardUrl);

function makeAnalyses(count) {
  return Array.from({ length: count }, (_, i) => {
    const mm = String(i + 1).padStart(2, "0");
    const extraShared = i === 0 || i === 5 ? " 共享时间点 [55:00]" : "";
    const keyword = i === 2 || i === 7 ? " attention mechanism" : "";
    return {
      id: `ana-${i}`,
      classroom_id: "cls-memo",
      title: i === 2 ? `总结 ${i} attention 标题` : `总结 #${i}`,
      content: [
        `### 第 ${i + 1} 节 [${mm}:00]${extraShared}`,
        "",
        `- **要点**：推导过程${keyword} [${mm}:15]`,
        `- 忽略代码中的 \`[99:00]\``,
      ].join("\n"),
      created_at: "2026-01-01T00:00:00Z",
    };
  });
}

test("collectSummaryMarkdownTimestampOffsets extracts all timestamps and ignores code spans/blocks", () => {
  const md = [
    "## 概览 [00:00]",
    "",
    "正文 **粗体 [01:30]** 与 *斜体 [02:45]* 和 `code [03:00]`。",
    "",
    "- 列表 [04:10]",
    "1. 有序 [01:02:05]",
    "",
    "> 引用 [05:00]",
    "",
    "```txt",
    "[09:59]",
    "```",
  ].join("\n");
  const offsets = collectSummaryMarkdownTimestampOffsets(md);
  assert.deepEqual(
    [...offsets].sort((a, b) => a - b),
    [
      0,
      90_000,
      165_000,
      250_000,
      300_000,
      (3600 + 2 * 60 + 5) * 1000,
    ],
  );
});

test("25 summary cards trigger 0 SummaryMarkdown re-renders on unrelated parent ticks and re-render only affected cards on timestamp click", async () => {
  const analyses = makeAnalyses(25);
  globalThis.__summaryRenderSpy.reset();

  let api = null;
  const jumpedOffsets = [];

  function SimulatedLiveHome() {
    const [interim, setInterim] = useState("");
    const [notes, setNotes] = useState("");
    const [audioMs, setAudioMs] = useState(0);
    const [activeTimestampMs, setActiveTimestampMs] = useState(null);

    function handleTimestampJump(offsetMs) {
      jumpedOffsets.push(offsetMs);
      setActiveTimestampMs(offsetMs);
    }
    const jumpRef = useRef(handleTimestampJump);
    useEffect(() => {
      jumpRef.current = handleTimestampJump;
    });
    const onSummaryTimestampClick = useCallback((offsetMs) => {
      jumpRef.current(offsetMs);
    }, []);

    const offsetMap = useMemo(() => {
      const m = new Map();
      for (const a of analyses) {
        m.set(a.id, collectSummaryMarkdownTimestampOffsets(a.content));
      }
      return m;
    }, []);

    useEffect(() => {
      api = { setInterim, setNotes, setAudioMs, setActiveTimestampMs };
    }, []);

    return h(
      "div",
      { "data-interim": interim, "data-notes": notes, "data-audio": audioMs },
      analyses.map((a) =>
        h(SummaryCard, {
          key: a.id,
          analysis: a,
          variant: "live",
          onTimestampClick: onSummaryTimestampClick,
          activeTimestampMs:
            activeTimestampMs !== null && offsetMap.get(a.id)?.has(activeTimestampMs)
              ? activeTimestampMs
              : null,
        }),
      ),
    );
  }

  const container = fakeDoc.createElement("div");
  fakeDoc.body.appendChild(container);
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(h(SimulatedLiveHome));
    });
    assert.equal(globalThis.__summaryRenderSpy.totalRenders, 25);

    // Unrelated parent updates: 10 interim speech ticks, 10 note keystrokes, 10 audio timeupdate ticks
    const rendersBeforeTicks = globalThis.__summaryRenderSpy.totalRenders;
    for (let i = 1; i <= 10; i++) {
      await act(async () => {
        api.setInterim(`interim-${i}`);
      });
      await act(async () => {
        api.setNotes(`notes-${i}`);
      });
      await act(async () => {
        api.setAudioMs(i * 250);
      });
    }
    assert.equal(
      globalThis.__summaryRenderSpy.totalRenders - rendersBeforeTicks,
      0,
      "unrelated parent updates must trigger 0 SummaryMarkdown re-renders across all 25 cards",
    );

    // Click a timestamp unique to card 3 ([04:00] = 240000ms)
    const rendersBeforeUniqueTs = globalThis.__summaryRenderSpy.totalRenders;
    await act(async () => {
      api.setActiveTimestampMs(4 * 60 * 1000);
    });
    assert.equal(
      globalThis.__summaryRenderSpy.totalRenders - rendersBeforeUniqueTs,
      1,
      "highlighting a unique timestamp must re-render only the single matching card",
    );

    // Switch to a timestamp shared by card 0 and card 5 ([55:00] = 3300000ms)
    // Outgoing card 3 (1) + incoming cards 0 & 5 (2) = 3 re-renders total
    const rendersBeforeSharedTs = globalThis.__summaryRenderSpy.totalRenders;
    await act(async () => {
      api.setActiveTimestampMs(55 * 60 * 1000);
    });
    assert.equal(
      globalThis.__summaryRenderSpy.totalRenders - rendersBeforeSharedTs,
      3,
      "switching from card 3 to shared timestamp in cards 0 & 5 must re-render only those 3 cards",
    );

    // Clear activeTimestampMs: only cards 0 and 5 re-render
    const rendersBeforeClear = globalThis.__summaryRenderSpy.totalRenders;
    await act(async () => {
      api.setActiveTimestampMs(null);
    });
    assert.equal(
      globalThis.__summaryRenderSpy.totalRenders - rendersBeforeClear,
      2,
      "clearing shared timestamp must re-render only the 2 previously active cards",
    );
  } finally {
    await act(async () => {
      root.unmount();
    });
  }
});

test("RecordDetail search stepping re-renders at most outgoing and incoming cards and skips zero-match cards", async () => {
  const analyses = makeAnalyses(25);
  globalThis.__summaryRenderSpy.reset();

  const titleRefs = new Map();
  let api = null;

  function SimulatedRecordDetail() {
    const [searchQuery, setSearchQuery] = useState("");
    const [matchIndex, setMatchIndex] = useState(0);
    const [scrollSeq, setScrollSeq] = useState(0);
    const [notesDraft, setNotesDraft] = useState("");

    const trimmedSearch = searchQuery.trim();
    const detailSearch = useMemo(
      () =>
        buildDetailSearchMatches({
          segments: [],
          analyses,
          notes: notesDraft,
          query: trimmedSearch,
        }),
      [notesDraft, trimmedSearch],
    );
    const clampedIndex = detailSearch.matches.length
      ? Math.min(matchIndex, detailSearch.matches.length - 1)
      : 0;
    const activeMatch = detailSearch.matches[clampedIndex] ?? null;

    const summarySearchMeta = useMemo(() => {
      const totalCounts = new Map();
      const titleCounts = new Map();
      if (!trimmedSearch) return { totalCounts, titleCounts };
      for (const m of detailSearch.matches) {
        if (m.panel === "summary") {
          totalCounts.set(m.analysisId, (totalCounts.get(m.analysisId) ?? 0) + 1);
        }
      }
      for (const a of analyses) {
        if (totalCounts.has(a.id)) {
          titleCounts.set(a.id, findTextMatchRanges(a.title, trimmedSearch).length);
        }
      }
      return { totalCounts, titleCounts };
    }, [detailSearch.matches, trimmedSearch]);

    const onTimestampClick = useCallback(() => {}, []);
    const registerTitleRef = useCallback((analysisId, node) => {
      if (node) titleRefs.set(analysisId, node);
      else titleRefs.delete(analysisId);
    }, []);

    useEffect(() => {
      api = { setSearchQuery, setMatchIndex, setScrollSeq, setNotesDraft };
    }, []);

    return h(
      "div",
      null,
      analyses.map((a) => {
        const totalMatchCount = summarySearchMeta.totalCounts.get(a.id) ?? 0;
        const titleMatchCount = summarySearchMeta.titleCounts.get(a.id) ?? 0;
        const contentMatchCount = totalMatchCount - titleMatchCount;
        const isActiveAnalysis =
          activeMatch?.panel === "summary" && activeMatch.analysisId === a.id;
        const activeTitleMatchIndex =
          isActiveAnalysis && activeMatch.matchIndex < titleMatchCount
            ? activeMatch.matchIndex
            : null;
        const activeContentMatchIndex =
          isActiveAnalysis && activeMatch.matchIndex >= titleMatchCount
            ? activeMatch.matchIndex - titleMatchCount
            : null;
        return h(SummaryCard, {
          key: a.id,
          analysis: a,
          variant: "record",
          onTimestampClick,
          activeTimestampMs: null,
          titleSearchQuery: titleMatchCount > 0 ? trimmedSearch : "",
          contentSearchQuery: contentMatchCount > 0 ? trimmedSearch : "",
          activeTitleMatchIndex,
          activeContentMatchIndex,
          scrollSeq: activeContentMatchIndex !== null ? scrollSeq : 0,
          onTitleRef: registerTitleRef,
        });
      }),
    );
  }

  const container = fakeDoc.createElement("div");
  fakeDoc.body.appendChild(container);
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(h(SimulatedRecordDetail));
    });
    assert.equal(globalThis.__summaryRenderSpy.totalRenders, 25);
    assert.equal(titleRefs.size, 25, "all summary title refs must be registered");

    // Search "attention" -> matches only card 2 (1 title + 1 content) and card 7 (1 content)
    // Only those 2 cards should re-render SummaryMarkdown (23 zero-match cards stay at 0 re-renders)
    const beforeSearch = globalThis.__summaryRenderSpy.totalRenders;
    await act(async () => {
      api.setSearchQuery("attention");
      api.setMatchIndex(0); // card 2 title match
      api.setScrollSeq(1);
    });
    assert.equal(
      globalThis.__summaryRenderSpy.totalRenders - beforeSearch,
      2,
      "activating search must only re-render the 2 cards with content matches",
    );

    // Step from card 2 title match (index 0) -> card 2 content match (index 1)
    const beforeStep1 = globalThis.__summaryRenderSpy.totalRenders;
    await act(async () => {
      api.setMatchIndex(1);
      api.setScrollSeq(2);
    });
    assert.equal(
      globalThis.__summaryRenderSpy.totalRenders - beforeStep1,
      1,
      "stepping into card 2 content match must re-render only card 2",
    );

    // Step from card 2 content match (index 1) -> card 7 content match (index 2)
    const beforeStep2 = globalThis.__summaryRenderSpy.totalRenders;
    await act(async () => {
      api.setMatchIndex(2);
      api.setScrollSeq(3);
    });
    assert.equal(
      globalThis.__summaryRenderSpy.totalRenders - beforeStep2,
      2,
      "stepping from card 2 to card 7 must re-render only outgoing card 2 and incoming card 7",
    );

    // Note edits while search is active (no new matches in notes) -> 0 SummaryMarkdown re-renders
    const beforeNotes = globalThis.__summaryRenderSpy.totalRenders;
    for (let i = 1; i <= 5; i++) {
      await act(async () => {
        api.setNotesDraft(`my note edit ${i}`);
      });
    }
    assert.equal(
      globalThis.__summaryRenderSpy.totalRenders - beforeNotes,
      0,
      "note edits must trigger 0 SummaryMarkdown re-renders",
    );
  } finally {
    await act(async () => {
      root.unmount();
    });
  }
});

test("SummaryMarkdown delegates timestamp clicks and left-click mousedown from buttons and nested search marks", async () => {
  const clicked = [];
  const container = fakeDoc.createElement("div");
  fakeDoc.body.appendChild(container);
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(
        h(SummaryMarkdown, {
          content: "开始 [00:00] 和重点 [04:38] 正文",
          onTimestampClick: (ms) => clicked.push(ms),
          searchQuery: "04:38",
          activeMatchIndex: 0,
        }),
      );
    });

    const buttons = findAll(
      container,
      (n) => n.tagName === "BUTTON" && n.getAttribute("data-timestamp-ms") !== null,
    );
    assert.equal(buttons.length, 2);
    assert.equal(buttons[0].getAttribute("data-timestamp-ms"), "0");
    assert.equal(buttons[1].getAttribute("data-timestamp-ms"), String((4 * 60 + 38) * 1000));

    // Clicking directly on [00:00] button invokes onTimestampClick(0)
    await act(async () => {
      buttons[0].dispatchEvent({
        type: "click",
        bubbles: true,
        defaultPrevented: false,
        preventDefault() {
          this.defaultPrevented = true;
        },
        stopPropagation() {},
      });
    });
    assert.deepEqual(clicked, [0]);

    // Clicking on the nested <mark> inside [04:38] button bubbles and invokes onTimestampClick(278000)
    const nestedMark = findAll(buttons[1], (n) => n.tagName === "MARK")[0];
    assert.ok(nestedMark, "expected <mark> inside highlighted timestamp button");
    await act(async () => {
      nestedMark.dispatchEvent({
        type: "click",
        bubbles: true,
        defaultPrevented: false,
        preventDefault() {
          this.defaultPrevented = true;
        },
        stopPropagation() {},
      });
    });
    assert.deepEqual(clicked, [0, 278_000]);

    // Left-click mousedown (button === 0) on timestamp chip prevents default focus loss
    let leftPrevented = false;
    await act(async () => {
      buttons[0].dispatchEvent({
        type: "mousedown",
        button: 0,
        bubbles: true,
        defaultPrevented: false,
        preventDefault() {
          leftPrevented = true;
          this.defaultPrevented = true;
        },
        stopPropagation() {},
      });
    });
    assert.equal(leftPrevented, true, "left-click mousedown on timestamp button must preventDefault");

    // Right-click mousedown (button === 2) does not preventDefault
    let rightPrevented = false;
    await act(async () => {
      buttons[0].dispatchEvent({
        type: "mousedown",
        button: 2,
        bubbles: true,
        defaultPrevented: false,
        preventDefault() {
          rightPrevented = true;
          this.defaultPrevented = true;
        },
        stopPropagation() {},
      });
    });
    assert.equal(rightPrevented, false, "right-click mousedown must not preventDefault");

    // Left-click mousedown on plain paragraph text does not preventDefault (preserves text selection)
    const paragraph = findAll(container, (n) => n.tagName === "P")[0];
    let textPrevented = false;
    await act(async () => {
      paragraph.dispatchEvent({
        type: "mousedown",
        button: 0,
        bubbles: true,
        defaultPrevented: false,
        preventDefault() {
          textPrevented = true;
          this.defaultPrevented = true;
        },
        stopPropagation() {},
      });
    });
    assert.equal(textPrevented, false, "mousedown on non-timestamp content must not preventDefault");
  } finally {
    await act(async () => {
      root.unmount();
    });
  }
});

test("split detail search builders + combineDetailSearchMatches match buildDetailSearchMatches exactly", () => {
  const segments = [
    {
      id: "seg-1",
      classroom_id: "cls-split",
      offset_ms: 0,
      english: "Attention mechanisms weight tokens dynamically.",
      chinese: "注意力机制会动态分配权重。",
      created_at: "2026-01-01T00:00:00Z",
    },
    {
      id: "seg-2",
      classroom_id: "cls-split",
      offset_ms: 5000,
      english: "Feed-forward layers follow normalization.",
      chinese: "归一化之后是前馈网络层。",
      created_at: "2026-01-01T00:00:05Z",
    },
    {
      id: "seg-3",
      classroom_id: "cls-split",
      offset_ms: 10000,
      english: "Scaled dot-product attention is fast.",
      chinese: "缩放点积注意力计算很快。",
      created_at: "2026-01-01T00:00:10Z",
    },
  ];
  const analyses = makeAnalyses(8);
  const notes = "Review attention formula and compare attention heads.";

  const cases = [
    { label: "empty query", segments, analyses, notes, query: "" },
    { label: "whitespace query", segments, analyses, notes, query: "   \t\n " },
    { label: "all three panels", segments, analyses, notes, query: "attention" },
    { label: "padded query", segments, analyses, notes, query: "  attention  " },
    { label: "transcript + notes only", segments, analyses, notes: "Check normalization.", query: "normalization" },
    { label: "summary only", segments, analyses, notes, query: "共享时间点" },
    { label: "notes only", segments, analyses, notes, query: "formula" },
    { label: "no matches", segments, analyses, notes, query: "nonexistent-keyword" },
  ];

  for (const tc of cases) {
    const combined = combineDetailSearchMatches({
      transcript: buildTranscriptDetailMatches(tc.segments, tc.query),
      summary: buildSummaryDetailMatches(tc.analyses, tc.query),
      notes: buildNotesDetailMatches(tc.notes, tc.query),
    });
    const baseline = buildDetailSearchMatches({
      segments: tc.segments,
      analyses: tc.analyses,
      notes: tc.notes,
      query: tc.query,
    });
    assert.deepEqual(combined, baseline, `parity mismatch for case: ${tc.label}`);
  }

  const empty = combineDetailSearchMatches({ transcript: [], summary: [], notes: [] });
  assert.deepEqual(empty, {
    matches: [],
    counts: { transcript: 0, summary: 0, notes: 0 },
    firstIndexByPanel: { transcript: -1, summary: -1, notes: -1 },
  });
});

test("notes.draft edits with split detail search memos skip transcript scan, summary markdown parse, and summarySearchMeta", async () => {
  const segments = Array.from({ length: 40 }, (_, i) => ({
    id: `seg-${i}`,
    classroom_id: "cls-split-memo",
    offset_ms: i * 1000,
    english: i % 10 === 0 ? `Segment ${i} discusses attention heads.` : `Segment ${i} routine lecture text.`,
    chinese: `第 ${i} 段字幕`,
    created_at: "2026-01-01T00:00:00Z",
  }));
  const analyses = makeAnalyses(10);
  globalThis.__summaryRenderSpy.reset();

  const memoRuns = {
    transcript: 0,
    summary: 0,
    notes: 0,
    combine: 0,
    summaryMeta: 0,
  };

  let api = null;
  let latestState = null;

  function SimulatedSplitRecordDetail() {
    const [searchQuery, setSearchQuery] = useState("attention");
    const [matchIndex, setMatchIndex] = useState(0);
    const [notesDraft, setNotesDraft] = useState(
      "First attention note, second attention note, third attention note.",
    );

    const trimmedSearch = searchQuery.trim();
    const transcriptSearchMatches = useMemo(() => {
      memoRuns.transcript += 1;
      return buildTranscriptDetailMatches(segments, trimmedSearch);
    }, [trimmedSearch]);
    const summarySearchMatches = useMemo(() => {
      memoRuns.summary += 1;
      return buildSummaryDetailMatches(analyses, trimmedSearch);
    }, [trimmedSearch]);
    const notesSearchMatches = useMemo(() => {
      memoRuns.notes += 1;
      return buildNotesDetailMatches(notesDraft, trimmedSearch);
    }, [notesDraft, trimmedSearch]);
    const detailSearch = useMemo(() => {
      memoRuns.combine += 1;
      return combineDetailSearchMatches({
        transcript: transcriptSearchMatches,
        summary: summarySearchMatches,
        notes: notesSearchMatches,
      });
    }, [transcriptSearchMatches, summarySearchMatches, notesSearchMatches]);

    const clampedMatchIndex = detailSearch.matches.length
      ? Math.min(matchIndex, detailSearch.matches.length - 1)
      : 0;
    const activeMatch = detailSearch.matches[clampedMatchIndex] ?? null;

    const summarySearchMeta = useMemo(() => {
      memoRuns.summaryMeta += 1;
      const totalCounts = new Map();
      const titleCounts = new Map();
      if (!trimmedSearch) return { totalCounts, titleCounts };
      for (const m of summarySearchMatches) {
        totalCounts.set(m.analysisId, (totalCounts.get(m.analysisId) ?? 0) + 1);
      }
      for (const a of analyses) {
        if (totalCounts.has(a.id)) {
          titleCounts.set(a.id, findTextMatchRanges(a.title, trimmedSearch).length);
        }
      }
      return { totalCounts, titleCounts };
    }, [summarySearchMatches, trimmedSearch]);

    const onTimestampClick = useCallback(() => {}, []);

    latestState = { detailSearch, clampedMatchIndex, activeMatch, summarySearchMeta, notesDraft };

    useEffect(() => {
      api = { setSearchQuery, setMatchIndex, setNotesDraft };
    }, []);

    return h(
      "div",
      null,
      analyses.map((a) => {
        const totalMatchCount = summarySearchMeta.totalCounts.get(a.id) ?? 0;
        const titleMatchCount = summarySearchMeta.titleCounts.get(a.id) ?? 0;
        const contentMatchCount = totalMatchCount - titleMatchCount;
        const isActiveAnalysis =
          activeMatch?.panel === "summary" && activeMatch.analysisId === a.id;
        return h(SummaryCard, {
          key: a.id,
          analysis: a,
          variant: "record",
          onTimestampClick,
          activeTimestampMs: null,
          titleSearchQuery: titleMatchCount > 0 ? trimmedSearch : "",
          contentSearchQuery: contentMatchCount > 0 ? trimmedSearch : "",
          activeTitleMatchIndex:
            isActiveAnalysis && activeMatch.matchIndex < titleMatchCount
              ? activeMatch.matchIndex
              : null,
          activeContentMatchIndex:
            isActiveAnalysis && activeMatch.matchIndex >= titleMatchCount
              ? activeMatch.matchIndex - titleMatchCount
              : null,
          scrollSeq: 0,
        });
      }),
    );
  }

  const container = fakeDoc.createElement("div");
  fakeDoc.body.appendChild(container);
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(h(SimulatedSplitRecordDetail));
    });
    assert.deepEqual(memoRuns, {
      transcript: 1,
      summary: 1,
      notes: 1,
      combine: 1,
      summaryMeta: 1,
    });

    // Point activeMatch at the last notes match
    const lastIndex = latestState.detailSearch.matches.length - 1;
    assert.equal(latestState.detailSearch.matches[lastIndex].panel, "notes");
    await act(async () => {
      api.setMatchIndex(lastIndex);
    });

    const beforeEdits = { ...memoRuns };
    const rendersBeforeEdits = globalThis.__summaryRenderSpy.totalRenders;
    const expectedTranscriptFirst = latestState.detailSearch.firstIndexByPanel.transcript;
    const expectedSummaryFirst = latestState.detailSearch.firstIndexByPanel.summary;

    const noteEdits = [
      "First attention note, second attention note, third attention note! ",
      "First attention note, second attention note.",
      "Only one attention note left.",
      "No matching keywords remain in notes.",
      "Added attention back.",
    ];

    for (let i = 0; i < noteEdits.length; i++) {
      const nextDraft = noteEdits[i];
      const rendersBeforeStep = globalThis.__summaryRenderSpy.totalRenders;
      await act(async () => {
        api.setNotesDraft(nextDraft);
      });
      const expected = buildDetailSearchMatches({
        segments,
        analyses,
        notes: nextDraft,
        query: "attention",
      });
      assert.deepEqual(latestState.detailSearch, expected);
      assert.equal(latestState.detailSearch.firstIndexByPanel.transcript, expectedTranscriptFirst);
      assert.equal(latestState.detailSearch.firstIndexByPanel.summary, expectedSummaryFirst);
      assert.ok(
        latestState.clampedMatchIndex >= 0 &&
          latestState.clampedMatchIndex < latestState.detailSearch.matches.length,
        "clampedMatchIndex must remain within bounds as notes matches shrink",
      );
      const stepRenders = globalThis.__summaryRenderSpy.totalRenders - rendersBeforeStep;
      // Edits 0..2 keep activeMatch in notes (0 summary renders);
      // Edit 3 drops notes matches to 0 so activeMatch clamps to the last summary match (+1 render);
      // Edit 4 restores a notes match so that summary card becomes inactive again (+1 render).
      const expectedStepRenders = i >= 3 ? 1 : 0;
      assert.equal(
        stepRenders,
        expectedStepRenders,
        `unexpected SummaryMarkdown re-render count on notes edit #${i}`,
      );
    }

    assert.equal(
      memoRuns.transcript,
      beforeEdits.transcript,
      "notes.draft edits must not rerun transcript search",
    );
    assert.equal(
      memoRuns.summary,
      beforeEdits.summary,
      "notes.draft edits must not rerun summary markdown search",
    );
    assert.equal(
      memoRuns.summaryMeta,
      beforeEdits.summaryMeta,
      "notes.draft edits must not rerun summarySearchMeta",
    );
    assert.equal(
      memoRuns.notes - beforeEdits.notes,
      noteEdits.length,
      "notes.draft edits must rerun only notes search once per edit",
    );
    assert.equal(
      memoRuns.combine - beforeEdits.combine,
      noteEdits.length,
      "combineDetailSearchMatches should run once per notes edit",
    );
    assert.equal(
      globalThis.__summaryRenderSpy.totalRenders - rendersBeforeEdits,
      2,
      "only the single summary card gaining and releasing active highlight should re-render",
    );

    // Changing searchQuery must recompute all three panels and summarySearchMeta
    await act(async () => {
      api.setSearchQuery("共享时间点");
    });
    assert.equal(memoRuns.transcript, beforeEdits.transcript + 1);
    assert.equal(memoRuns.summary, beforeEdits.summary + 1);
    assert.equal(memoRuns.summaryMeta, beforeEdits.summaryMeta + 1);
  } finally {
    await act(async () => {
      root.unmount();
    });
  }
});
