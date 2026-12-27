import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { renderToStaticMarkup } from "react-dom/server";
import React from "react";
import ts from "typescript";

const reactUrl = import.meta.resolve("react");
const lucideUrl = import.meta.resolve("lucide-react");

async function compileModule(relativePath, replacements = [], isTsx = false) {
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

const markdownLibUrl = await compileModule("../lib/summary-markdown.ts");
const searchLibUrl = await compileModule("../lib/transcript-search.ts", [
  ["@/lib/summary-markdown", markdownLibUrl],
]);
const semanticLibUrl = await compileModule("../lib/semantic-translation.ts");
const promptLibUrl = await compileModule("../lib/mcp-prompt.ts");
const protocolLibUrl = await compileModule("../lib/mcp-protocol.ts");
const classroomTypesUrl = await compileModule("../lib/classroom-types.ts");
const summaryComponentUrl = await compileModule(
  "../components/summary-markdown.tsx",
  [
    ["@/lib/summary-markdown", markdownLibUrl],
    ["@/lib/transcript-search", searchLibUrl],
  ],
  true,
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
const bilingualRowUrl = await compileModule(
  "../components/bilingual-transcript-row.tsx",
  [
    ["@/components/ui/popover", popoverStubUrl],
    ["@/lib/classroom-types", classroomTypesUrl],
    ["@/lib/transcript-search", searchLibUrl],
    ["@/lib/segment-edit", segmentEditStubUrl],
  ],
  true,
);

const {
  parseSummaryMarkdown,
  parseTimestampToMs,
  collectSummaryMarkdownTextRuns,
} = await import(markdownLibUrl);
const {
  findNearestSegmentByTimestamp,
  findNearestDisplaySegmentByTimestamp,
  findMatchingSegmentIndices,
  findTextMatchRanges,
  countSummaryMarkdownMatches,
  splitTextByQuery,
  validateRecordReturnTo,
  parseRecordListSearchParams,
  buildRecordListUrl,
  buildRecordDetailHref,
  parseRecordDetailSearchParams,
  buildDetailSearchMatches,
  resolveInitialDetailMatchIndex,
} = await import(searchLibUrl);
const { displaySegments } = await import(semanticLibUrl);
const { buildWorkspaceSummaryPrompt } = await import(promptLibUrl);
const { summaryMessages } = await import(protocolLibUrl);
const { SummaryMarkdown } = await import(summaryComponentUrl);
const { BilingualTranscriptRow } = await import(bilingualRowUrl);

test("parseTimestampToMs parses [MM:SS] and [HH:MM:SS] and rejects invalid times", () => {
  assert.equal(parseTimestampToMs("[04:38]"), (4 * 60 + 38) * 1000);
  assert.equal(parseTimestampToMs("12:15"), (12 * 60 + 15) * 1000);
  assert.equal(parseTimestampToMs("[1:02:05]"), (3600 + 2 * 60 + 5) * 1000);
  assert.equal(parseTimestampToMs("[01:02:05]"), (3600 + 2 * 60 + 5) * 1000);
  assert.equal(parseTimestampToMs("[12:60]"), null);
  assert.equal(parseTimestampToMs("[99:99]"), null);
  assert.equal(parseTimestampToMs("[01:60:00]"), null);
  assert.equal(parseTimestampToMs("not-a-time"), null);
});

test("parseSummaryMarkdown handles headings, lists, emphasis, blockquotes, code blocks, and timestamps", () => {
  const md = [
    "## 核心概念 [04:38]",
    "",
    "普通段落包含 **加粗**、*斜体*、`save_classroom_analysis` 和时间戳 [12:15]。",
    "",
    "- 第一点：参考 [01:02:05]",
    "- 第二点：保留 `code [00:10]` 内的字面量",
    "",
    "1. 有序一",
    "2. 有序二",
    "",
    "> 引用提示：梯度消失与 Sigmoid 导数有关。",
    "",
    "```math",
    "∂L/∂W1 = ∂L/∂y * ∂y/∂h",
    "```",
    "",
    "---",
  ].join("\n");

  const blocks = parseSummaryMarkdown(md);
  assert.equal(blocks[0].type, "heading");
  assert.equal(blocks[1].type, "paragraph");
  assert.equal(blocks[2].type, "unordered-list");
  assert.equal(blocks[3].type, "ordered-list");
  assert.equal(blocks[4].type, "blockquote");
  assert.equal(blocks[5].type, "code-block");
  assert.equal(blocks[5].language, "math");
  assert.equal(blocks[5].code, "∂L/∂W1 = ∂L/∂y * ∂y/∂h");
  assert.equal(blocks[6].type, "hr");

  // Timestamp inside inline code stays literal code
  const secondBullet = blocks[2].items[1];
  assert.ok(
    secondBullet.some((n) => n.type === "code" && n.value === "code [00:10]"),
  );
  assert.ok(!secondBullet.some((n) => n.type === "timestamp"));
});

test("SummaryMarkdown renders safe HTML-escaped React elements with clickable timestamp buttons", () => {
  const md = [
    "### 难点解析 [12:15]",
    "",
    "- **梯度消失**：当导数连乘时出现 *vanishing gradient* [04:38]",
    "- 不安全输入：<script>alert(1)</script> 和 `save_classroom_analysis`",
    "",
    "```",
    "∂L/∂W₁ = ∂L/∂y · ∂y/∂hₙ",
    "```",
  ].join("\n");

  const html = renderToStaticMarkup(
    React.createElement(SummaryMarkdown, {
      content: md,
      onTimestampClick: () => {},
      activeTimestampMs: (12 * 60 + 15) * 1000,
    }),
  );

  // Headings, lists, emphasis, code blocks rendered cleanly without raw markers
  assert.match(html, /<h5 class="summary-heading summary-h3">难点解析/);
  assert.match(html, /<ul>/);
  assert.match(html, /<strong>梯度消失<\/strong>/);
  assert.match(html, /<em>vanishing gradient<\/em>/);
  assert.match(html, /<code class="summary-inline-code">save_classroom_analysis<\/code>/);
  assert.match(html, /<pre class="summary-code-block">/);
  assert.doesNotMatch(html, /###/);
  assert.doesNotMatch(html, /\*\*梯度消失\*\*/);

  // Clickable timestamp chips with active state
  assert.match(
    html,
    /<button type="button" class="summary-timestamp-chip is-active" aria-label="跳转到 12:15"/,
  );
  assert.match(
    html,
    /<button type="button" class="summary-timestamp-chip" aria-label="跳转到 04:38"/,
  );

  // Raw HTML is escaped (no dangerouslySetInnerHTML)
  assert.doesNotMatch(html, /<script>/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
});

test("transcript search helpers find nearest timestamp, bilingual matches, and safe highlight splits", () => {
  const segments = [
    {
      id: "s1",
      offset_ms: 4 * 60 * 1000 + 38 * 1000,
      english: "Backpropagation applies the chain rule.",
      chinese: "反向传播应用链式法则。",
    },
    {
      id: "s2",
      offset_ms: 12 * 60 * 1000 + 15 * 1000,
      english: "This causes the vanishing gradient problem.",
      chinese: "这就是经典的梯度消失问题。",
    },
    {
      id: "s3",
      offset_ms: 13 * 60 * 1000 + 2 * 1000,
      english: "ReLU helps mitigate vanishing gradient issues.",
      chinese: "ReLU 能够缓解梯度消失。",
    },
  ];

  assert.equal(
    findNearestSegmentByTimestamp(segments, 12 * 60 * 1000 + 10 * 1000)?.id,
    "s2",
  );
  assert.equal(findNearestSegmentByTimestamp([], 1000), null);

  assert.deepEqual(
    findMatchingSegmentIndices(segments, "Vanishing Gradient"),
    [1, 2],
  );
  assert.deepEqual(findMatchingSegmentIndices(segments, "梯度消失"), [1, 2]);
  assert.deepEqual(findMatchingSegmentIndices(segments, "链式法则"), [0]);
  assert.deepEqual(findMatchingSegmentIndices(segments, "   "), []);

  assert.deepEqual(splitTextByQuery("Hello Gradient World", "gradient"), [
    { text: "Hello ", match: false },
    { text: "Gradient", match: true },
    { text: " World", match: false },
  ]);
});

test("findNearestDisplaySegmentByTimestamp resolves raw segments first and maps merged translation_group members to their visible anchor", () => {
  const raw = [
    {
      id: "a",
      offset_ms: 0,
      english: "First fragment",
      chinese: "合并后的第一组译文。",
      translation_group: ["a", "b"],
    },
    {
      id: "b",
      offset_ms: 8000,
      english: "second fragment",
      chinese: "",
    },
    {
      id: "c",
      offset_ms: 9000,
      english: "Third fragment",
      chinese: "独立段落译文。",
    },
  ];
  const visible = displaySegments(raw);
  assert.deepEqual(
    visible.map((s) => s.id),
    ["a", "c"],
  );

  // [00:08] hits raw segment `b`, which is covered by visible anchor `a` (not `c`).
  assert.equal(findNearestDisplaySegmentByTimestamp(raw, visible, 8000)?.id, "a");
  assert.equal(findNearestDisplaySegmentByTimestamp(raw, visible, 0)?.id, "a");
  assert.equal(findNearestDisplaySegmentByTimestamp(raw, visible, 9000)?.id, "c");

  // When a translation_group is incomplete, `b` stays visible and resolves directly to `b`.
  const partialRaw = [
    {
      id: "a",
      offset_ms: 0,
      english: "First fragment",
      chinese: "不完整分组。",
      translation_group: ["a", "b", "missing"],
    },
    {
      id: "b",
      offset_ms: 8000,
      english: "second fragment",
      chinese: "",
    },
    {
      id: "c",
      offset_ms: 9000,
      english: "Third fragment",
      chinese: "独立段落译文。",
    },
  ];
  const partialVisible = displaySegments(partialRaw);
  assert.deepEqual(
    partialVisible.map((s) => s.id),
    ["a", "b", "c"],
  );
  assert.equal(
    findNearestDisplaySegmentByTimestamp(partialRaw, partialVisible, 8000)?.id,
    "b",
  );
});

test("BilingualTranscriptRow renders highlighted state and <mark> search matches", () => {
  const segment = {
    id: "s2",
    offset_ms: 12 * 60 * 1000 + 15 * 1000,
    english: "This causes the vanishing gradient problem.",
    chinese: "这就是经典的梯度消失问题。",
  };

  const html = renderToStaticMarkup(
    React.createElement(BilingualTranscriptRow, {
      segment,
      showTranslation: true,
      variant: "archive",
      highlighted: true,
      searchQuery: "vanishing gradient",
    }),
  );

  assert.match(html, /<article class="record-transcript is-highlighted">/);
  assert.match(
    html,
    /<mark class="transcript-match">vanishing gradient<\/mark>/,
  );
});

test("MCP protocol and workspace prompts request standard Markdown and [MM:SS] / [HH:MM:SS] timestamps", () => {
  const mcpPrompt = summaryMessages({ classroom_id: "cls-1", language: "zh-CN" })
    .messages[0].content.text;
  assert.match(mcpPrompt, /standard Markdown/);
  assert.match(mcpPrompt, /\[MM:SS\] or \[HH:MM:SS\]/);

  const writePrompt = buildWorkspaceSummaryPrompt(
    { id: "cls-1", title: "机器学习" },
    false,
  );
  assert.match(writePrompt, /标准 Markdown/);
  assert.match(writePrompt, /\[MM:SS\] 或 \[HH:MM:SS\]/);
  assert.match(writePrompt, /save_classroom_analysis/);

  const readOnlyPrompt = buildWorkspaceSummaryPrompt(
    { id: "cls-1", title: "机器学习" },
    true,
  );
  assert.doesNotMatch(readOnlyPrompt, /save_classroom_analysis/);
  assert.match(readOnlyPrompt, /只在聊天中展示总结/);
});

test("Home and detail pages preserve 401 recovery alongside timestamp jump and guard smooth scroll against auto-follow snap-back", async () => {
  const [homeSrc, detailSrc] = await Promise.all([
    readFile(new URL("../app/page.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/records/[id]/page.tsx", import.meta.url), "utf8"),
  ]);

  assert.match(homeSrc, /const notesAuthError =/);
  assert.match(homeSrc, /dismissedNotesError/);
  assert.match(homeSrc, /<RecoveryBanner/);
  assert.match(homeSrc, /function handleTimestampJump/);
  assert.match(homeSrc, /timestampScrollGuard\.current = true/);
  assert.match(
    homeSrc,
    /ignoreProgrammatic:\s*\n?\s*programmaticScroll\.current \|\| timestampScrollGuard\.current/,
  );
  assert.match(homeSrc, /<McpSummaryDialog/);

  assert.match(detailSrc, /onError=\{\(message\) => setError\(\{ message \}\)\}/);
});

test("parseRecordDetailSearchParams parses q, t, source, and validated returnTo safely", () => {
  assert.deepEqual(
    parseRecordDetailSearchParams(
      "?q=backpropagation&t=862000&source=english&returnTo=%2Frecords%3Fq%3Dbackpropagation%26scope%3Dtranscript%26offset%3D30",
    ),
    {
      query: "backpropagation",
      timestampMs: 862000,
      source: "english",
      returnTo: "/records?q=backpropagation&scope=transcript&offset=30",
    },
  );
  assert.deepEqual(
    parseRecordDetailSearchParams(
      "?q=%20%E5%8F%8D%E5%90%91%E4%BC%A0%E6%92%AD%20&t=0&source=summary",
    ),
    {
      query: "反向传播",
      timestampMs: 0,
      source: "summary",
      returnTo: null,
    },
  );
  assert.deepEqual(parseRecordDetailSearchParams("?q=gradient&t=-5&source=bogus"), {
    query: "gradient",
    timestampMs: null,
    source: null,
    returnTo: null,
  });
  assert.deepEqual(parseRecordDetailSearchParams("?q=gradient&t=abc"), {
    query: "gradient",
    timestampMs: null,
    source: null,
    returnTo: null,
  });
  assert.deepEqual(parseRecordDetailSearchParams(""), {
    query: "",
    timestampMs: null,
    source: null,
    returnTo: null,
  });
  const longQuery = "a".repeat(200);
  assert.equal(
    parseRecordDetailSearchParams(`?q=${longQuery}`).query.length,
    160,
  );
});

test("validateRecordReturnTo strictly enforces same-origin /records paths and blocks open redirects", () => {
  assert.equal(validateRecordReturnTo("/records"), "/records");
  assert.equal(
    validateRecordReturnTo("/records?view=trash&scope=notes&q=abc&offset=30"),
    "/records?view=trash&scope=notes&q=abc&offset=30",
  );
  assert.equal(validateRecordReturnTo("https://evil.example/records"), null);
  assert.equal(validateRecordReturnTo("//evil.example/records"), null);
  assert.equal(validateRecordReturnTo("/\\evil.example/records"), null);
  assert.equal(validateRecordReturnTo("/records-evil?q=1"), null);
  assert.equal(validateRecordReturnTo("/records/123"), null);
  assert.equal(validateRecordReturnTo("javascript:alert(1)"), null);
  assert.equal(validateRecordReturnTo("/records\r\nSet-Cookie: a=b"), null);
});

test("parseRecordListSearchParams, buildRecordListUrl, and buildRecordDetailHref round-trip list filters and snippet sources", () => {
  const parsed = parseRecordListSearchParams(
    "?view=trash&scope=summary&q=%20attention%20&offset=60",
  );
  assert.deepEqual(parsed, {
    view: "trash",
    scope: "summary",
    search: "attention",
    offset: 60,
  });
  const url = buildRecordListUrl(parsed);
  assert.equal(url, "/records?view=trash&scope=summary&q=attention&offset=60");
  assert.equal(
    buildRecordListUrl({ view: "active", scope: "all", search: "", offset: 0 }),
    "/records",
  );
  assert.deepEqual(
    parseRecordListSearchParams("?view=other&scope=invalid&offset=-10"),
    { view: "active", scope: "all", search: "", offset: 0 },
  );

  const folderUuid = "11111111-2222-3333-4444-555555555555";
  const parsedWithFilters = parseRecordListSearchParams(
    `?folderId=${folderUuid}&tag=%20%23midterm%20&q=gradient`,
  );
  assert.deepEqual(parsedWithFilters, {
    view: "active",
    scope: "all",
    search: "gradient",
    offset: 0,
    folderId: folderUuid,
    tag: "midterm",
  });
  assert.equal(
    buildRecordListUrl(parsedWithFilters),
    `/records?folderId=${folderUuid}&tag=midterm&q=gradient`,
  );
  assert.deepEqual(
    parseRecordListSearchParams("?folderId=unfiled&tag=week-1"),
    {
      view: "active",
      scope: "all",
      search: "",
      offset: 0,
      folderId: "unfiled",
      tag: "week-1",
    },
  );
  assert.deepEqual(
    parseRecordListSearchParams("?folderId=not-a-uuid"),
    { view: "active", scope: "all", search: "", offset: 0 },
  );

  const summaryHref = buildRecordDetailHref("cls-1", {
    search: "attention",
    offsetMs: null,
    source: "summary",
    returnTo: "/records?scope=summary&q=attention&offset=30",
  });
  assert.equal(
    summaryHref,
    "/records/cls-1?q=attention&source=summary&returnTo=%2Frecords%3Fscope%3Dsummary%26q%3Dattention%26offset%3D30",
  );
  // Bare /records returnTo is omitted to keep plain links clean; unsafe returnTo is dropped.
  assert.equal(
    buildRecordDetailHref("cls-1", {
      search: "attention",
      source: "notes",
      returnTo: "/records",
    }),
    "/records/cls-1?q=attention&source=notes",
  );
  assert.equal(
    buildRecordDetailHref("cls-1", {
      search: "attention",
      returnTo: "https://evil.example/records",
    }),
    "/records/cls-1?q=attention",
  );
});

test("buildDetailSearchMatches and resolveInitialDetailMatchIndex unify matches across panels and prioritize source", () => {
  const segments = [
    { id: "s1", offset_ms: 1000, english: "Intro to networks", chinese: "网络简介" },
    { id: "s2", offset_ms: 2000, english: "Scaled dot-product attention", chinese: "缩放点积注意力" },
  ];
  const analyses = [
    {
      id: "a1",
      title: "Attention Overview",
      content: "- Self-attention aggregates context.\n- Multi-head attention splits dimensions.",
    },
  ];
  const notes = "Review self-attention scaling factor.";

  const result = buildDetailSearchMatches({
    segments,
    analyses,
    notes,
    query: "attention",
  });
  assert.deepEqual(result.counts, { transcript: 1, summary: 3, notes: 1 });
  assert.equal(result.matches.length, 5);
  assert.equal(result.firstIndexByPanel.transcript, 0);
  assert.equal(result.firstIndexByPanel.summary, 1);
  assert.equal(result.firstIndexByPanel.notes, 4);

  assert.equal(resolveInitialDetailMatchIndex(result, { source: "summary" }), 1);
  assert.equal(resolveInitialDetailMatchIndex(result, { source: "notes" }), 4);
  assert.equal(
    resolveInitialDetailMatchIndex(result, {
      source: "english",
      timestampSegmentId: "s2",
    }),
    0,
  );
  assert.deepEqual(findTextMatchRanges(notes, "attention"), [
    { start: 12, end: 21 },
  ]);
});

test("SummaryMarkdown highlights query matches with active class and sequential match indices", () => {
  const html = renderToStaticMarkup(
    React.createElement(SummaryMarkdown, {
      content: "- First attention match\n- Second `attention` match",
      searchQuery: "attention",
      activeMatchIndex: 1,
    }),
  );
  assert.match(
    html,
    /<mark data-summary-match-index="0" class="summary-search-mark">attention<\/mark>/,
  );
  assert.match(
    html,
    /<mark data-summary-match-index="1" class="summary-search-mark is-active">attention<\/mark>/,
  );
});

test("summary Markdown search counts and rendered marks stay 1:1 across timestamps, syntax markers, and every next/previous step", () => {
  const countRenderedMarks = (html) => [
    ...html.matchAll(
      /<mark data-summary-match-index="(\d+)" class="(summary-search-mark(?: is-active)?)">([^<]*)<\/mark>/g,
    ),
  ];

  // Case 1: Timestamp chip + plain text occurrence of "04:38"
  const timestampAndBody = "[04:38] 保存，然后 04:38 执行下一个任务";
  assert.deepEqual(collectSummaryMarkdownTextRuns(timestampAndBody), [
    "04:38",
    " 保存，然后 04:38 执行下一个任务",
  ]);
  const res1 = buildDetailSearchMatches({
    segments: [],
    analyses: [{ id: "a1", title: "总结", content: timestampAndBody }],
    notes: "",
    query: "04:38",
  });
  assert.equal(res1.counts.summary, 2);
  assert.equal(countSummaryMarkdownMatches(timestampAndBody, "04:38"), 2);

  // Step forward (next) and backward (previous) across all matches; every step must map to a visible active mark.
  const forwardSteps = [];
  for (let step = 0; step < res1.matches.length; step++) {
    forwardSteps.push(step);
  }
  const backwardSteps = [];
  for (let step = res1.matches.length - 1; step >= 0; step--) {
    backwardSteps.push(step);
  }
  for (const stepIndex of [...forwardSteps, ...backwardSteps]) {
    const active = res1.matches[stepIndex];
    assert.equal(active.panel, "summary");
    const html = renderToStaticMarkup(
      React.createElement(SummaryMarkdown, {
        content: timestampAndBody,
        onTimestampClick: () => {},
        searchQuery: "04:38",
        activeMatchIndex: active.matchIndex,
      }),
    );
    const marks = countRenderedMarks(html);
    assert.equal(marks.length, res1.counts.summary);
    const activeMarks = marks.filter((m) => m[2].includes("is-active"));
    assert.equal(activeMarks.length, 1);
    assert.equal(Number(activeMarks[0][1]), active.matchIndex);
    assert.equal(activeMarks[0][3], "04:38");
  }

  // Verify the first match is rendered inside the clickable timestamp chip.
  const firstActiveHtml = renderToStaticMarkup(
    React.createElement(SummaryMarkdown, {
      content: timestampAndBody,
      onTimestampClick: () => {},
      searchQuery: "04:38",
      activeMatchIndex: 0,
    }),
  );
  assert.match(
    firstActiveHtml,
    /<button type="button" class="summary-timestamp-chip"[^>]*><mark data-summary-match-index="0" class="summary-search-mark is-active">04:38<\/mark><\/button>/,
  );

  // Case 2: "[04:38]" alone with query "04:38" counts 1 and emits 1 visible active mark (both button and span forms).
  const res2 = buildDetailSearchMatches({
    segments: [],
    analyses: [{ id: "a2", title: "", content: "[04:38]" }],
    notes: "",
    query: "04:38",
  });
  assert.equal(res2.counts.summary, 1);
  for (const withHandler of [true, false]) {
    const html = renderToStaticMarkup(
      React.createElement(SummaryMarkdown, {
        content: "[04:38]",
        onTimestampClick: withHandler ? () => {} : undefined,
        searchQuery: "04:38",
        activeMatchIndex: res2.matches[0].matchIndex,
      }),
    );
    const marks = countRenderedMarks(html);
    assert.equal(marks.length, 1);
    assert.equal(marks[0][2], "summary-search-mark is-active");
    assert.equal(marks[0][3], "04:38");
  }

  // Case 3: Searching invisible Markdown syntax ("**" in "**关键词**", "[04:38]" brackets) yields 0 counts and 0 marks.
  const syntaxCases = [
    { content: "**关键词**", query: "**" },
    { content: "[04:38]", query: "[04:38]" },
    { content: "## 标题\n\n`code`", query: "##" },
    { content: "## 标题\n\n`code`", query: "`" },
  ];
  for (const { content, query } of syntaxCases) {
    const res = buildDetailSearchMatches({
      segments: [],
      analyses: [{ id: "a-syn", title: "", content }],
      notes: "",
      query,
    });
    assert.equal(res.counts.summary, 0, `Expected 0 hits for "${query}" in "${content}"`);
    const html = renderToStaticMarkup(
      React.createElement(SummaryMarkdown, {
        content,
        onTimestampClick: () => {},
        searchQuery: query,
        activeMatchIndex: 0,
      }),
    );
    assert.equal(countRenderedMarks(html).length, 0);
  }

  // Case 4: Complex Markdown with padded timestamp [1:02:05] -> "01:02:05", bold, italic, blockquote, inline code, and code block.
  const complexMd = [
    "### 核心要点 [1:02:05]",
    "",
    "- **01:02:05** 处讲解 *01:02:05* 和 `01:02:05`",
    "",
    "> 引用中的 [01:02:05]",
    "",
    "```txt",
    "log 01:02:05",
    "```",
  ].join("\n");
  const complexRes = buildDetailSearchMatches({
    segments: [],
    analyses: [{ id: "a-complex", title: "回放", content: complexMd }],
    notes: "",
    query: "01:02:05",
  });
  assert.equal(complexRes.counts.summary, 6);
  // Simulate full next/previous wrap-around stepping
  let cursor = 0;
  for (let i = 0; i < complexRes.matches.length * 2; i++) {
    const delta = i < complexRes.matches.length ? 1 : -1;
    cursor =
      (cursor + delta + complexRes.matches.length) % complexRes.matches.length;
    const active = complexRes.matches[cursor];
    const html = renderToStaticMarkup(
      React.createElement(SummaryMarkdown, {
        content: complexMd,
        onTimestampClick: () => {},
        searchQuery: "01:02:05",
        activeMatchIndex: active.matchIndex,
      }),
    );
    const marks = countRenderedMarks(html);
    assert.equal(marks.length, complexRes.counts.summary);
    const activeMarks = marks.filter((m) => m[2].includes("is-active"));
    assert.equal(activeMarks.length, 1);
    assert.equal(Number(activeMarks[0][1]), active.matchIndex);
  }
});

test("validateClassroomTagsInput flags tag count > 12 and tag length > 32 without silent truncation", async () => {
  const { validateClassroomTagsInput } = await import(classroomTypesUrl);

  const valid = validateClassroomTagsInput("#midterm, Week-1，MIDTERM, review");
  assert.deepEqual(valid.tags, ["midterm", "Week-1", "review"]);
  assert.equal(valid.tooMany, false);
  assert.deepEqual(valid.tooLongTags, []);
  assert.equal(valid.error, null);

  const thirteen = Array.from({ length: 13 }, (_, i) => `tag-${i + 1}`).join(", ");
  const tooMany = validateClassroomTagsInput(thirteen);
  assert.equal(tooMany.tags.length, 13);
  assert.equal(tooMany.tooMany, true);
  assert.ok(tooMany.error && tooMany.error.includes("12"));

  const longTag = "a".repeat(33);
  const tooLong = validateClassroomTagsInput(`ok, ${longTag}`);
  assert.deepEqual(tooLong.tags, ["ok", longTag]);
  assert.equal(tooLong.tooMany, false);
  assert.deepEqual(tooLong.tooLongTags, [longTag]);
  assert.ok(tooLong.error && tooLong.error.includes("32"));
});

