import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { renderToStaticMarkup } from "react-dom/server";
import React from "react";
import ts from "typescript";

const reactUrl = import.meta.resolve("react");
const lucideUrl = import.meta.resolve("lucide-react");

async function compileTsxToDataUrl(relativePath, extraReplacements = []) {
  let source = await readFile(new URL(relativePath, import.meta.url), "utf8");
  source = source.replace(/^"use client";\s*/m, "");
  source = source.replaceAll('"react"', JSON.stringify(reactUrl));
  source = source.replaceAll('"lucide-react"', JSON.stringify(lucideUrl));
  for (const [pattern, replacement] of extraReplacements) {
    source = source.replaceAll(pattern, replacement);
  }
  const compiled = ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ES2022,
      jsx: ts.JsxEmit.React,
    },
  }).outputText;
  const wrapped = `import React from ${JSON.stringify(reactUrl)};\n${compiled}`;
  return (
    "data:text/javascript;base64," + Buffer.from(wrapped).toString("base64")
  );
}

async function loadTsxModule(relativePath, extraReplacements = []) {
  const dataUrl = await compileTsxToDataUrl(relativePath, extraReplacements);
  return import(dataUrl);
}

const classroomTypesSource = await readFile(
  new URL("../lib/classroom-types.ts", import.meta.url),
  "utf8",
);
const classroomTypesCompiled = ts.transpileModule(classroomTypesSource, {
  compilerOptions: {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ES2022,
  },
}).outputText;
const classroomTypesDataUrl =
  "data:text/javascript;base64," +
  Buffer.from(classroomTypesCompiled).toString("base64");

const summaryMarkdownSource = await readFile(
  new URL("../lib/summary-markdown.ts", import.meta.url),
  "utf8",
);
const summaryMarkdownCompiled = ts.transpileModule(summaryMarkdownSource, {
  compilerOptions: {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ES2022,
  },
}).outputText;
const summaryMarkdownDataUrl =
  "data:text/javascript;base64," +
  Buffer.from(summaryMarkdownCompiled).toString("base64");

const transcriptSearchSource = (
  await readFile(new URL("../lib/transcript-search.ts", import.meta.url), "utf8")
).replaceAll("@/lib/summary-markdown", summaryMarkdownDataUrl);
const transcriptSearchCompiled = ts.transpileModule(transcriptSearchSource, {
  compilerOptions: {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ES2022,
  },
}).outputText;
const transcriptSearchDataUrl =
  "data:text/javascript;base64," +
  Buffer.from(transcriptSearchCompiled).toString("base64");

const micLevelMeterDataUrl = await compileTsxToDataUrl(
  "../components/mic-level-meter.tsx",
);
const segmentEditStubUrl =
  "data:text/javascript;base64," +
  Buffer.from(
    "export function hasActiveTextSelection() { return false; }\nexport function computeCaretOffsetFromClick(_container, _x, _y, fallbackLength) { return fallbackLength; }",
  ).toString("base64");
const bilingualRowDataUrl = await compileTsxToDataUrl(
  "../components/bilingual-transcript-row.tsx",
  [
    ["@/lib/classroom-types", classroomTypesDataUrl],
    ["@/lib/transcript-search", transcriptSearchDataUrl],
    ["@/lib/segment-edit", segmentEditStubUrl],
  ],
);

const { LiveStatusRegion } = await loadTsxModule(
  "../components/live-status-region.tsx",
);
const { MicLevelMeter, quantizeMicLevel } = await import(micLevelMeterDataUrl);
const { BilingualTranscriptRow } = await import(bilingualRowDataUrl);
const { LevelMeter } = await loadTsxModule(
  "../components/live-telemetry.tsx",
  [
    ["@/lib/classroom-types", classroomTypesDataUrl],
    ["@/components/mic-level-meter", micLevelMeterDataUrl],
  ],
);
const virtualListSource = await readFile(
  new URL("../lib/virtual-list.ts", import.meta.url),
  "utf8",
);
const virtualListCompiled = ts.transpileModule(virtualListSource, {
  compilerOptions: {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ES2022,
  },
}).outputText;
const virtualListDataUrl =
  "data:text/javascript;base64," +
  Buffer.from(virtualListCompiled).toString("base64");

const transcriptAnnouncementSource = await readFile(
  new URL("../lib/transcript-announcement.ts", import.meta.url),
  "utf8",
);
const transcriptAnnouncementCompiled = ts.transpileModule(
  transcriptAnnouncementSource,
  {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ES2022,
    },
  },
).outputText;
const transcriptAnnouncementDataUrl =
  "data:text/javascript;base64," +
  Buffer.from(transcriptAnnouncementCompiled).toString("base64");

const {
  createTranscriptAnnouncementState,
  createTranscriptAnnouncementTracker,
  formatTranscriptAnnouncement,
  resolveTranscriptAnnouncement,
} = await import(transcriptAnnouncementDataUrl);

const { TranscriptList } = await loadTsxModule(
  "../components/transcript-list.tsx",
  [
    ["@/lib/classroom-types", classroomTypesDataUrl],
    ["@/components/bilingual-transcript-row", bilingualRowDataUrl],
    ["@/lib/virtual-list", virtualListDataUrl],
  ],
);

test("quantizeMicLevel clamps values and rounds to 5% increments", () => {
  assert.equal(quantizeMicLevel(0), 0);
  assert.equal(quantizeMicLevel(0.02), 0);
  assert.equal(quantizeMicLevel(0.03), 5);
  assert.equal(quantizeMicLevel(0.474), 45);
  assert.equal(quantizeMicLevel(0.476), 50);
  assert.equal(quantizeMicLevel(1), 100);
  assert.equal(quantizeMicLevel(-0.5), 0);
  assert.equal(quantizeMicLevel(1.8), 100);
  assert.equal(quantizeMicLevel(Number.NaN), 0);
  assert.equal(quantizeMicLevel(Number.POSITIVE_INFINITY), 0);
});

test("MicLevelMeter renders valid meter semantics and smooth visual width", () => {
  const html = renderToStaticMarkup(
    React.createElement(MicLevelMeter, { level: 0.43 }),
  );
  assert.match(html, /role="meter"/);
  assert.match(html, /aria-label="麦克风音量"/);
  assert.match(html, /aria-valuemin="0"/);
  assert.match(html, /aria-valuemax="100"/);
  assert.match(html, /aria-valuenow="45"/);
  assert.match(html, /width:43%/);
});

test("LiveStatusRegion renders polite atomic status markup for span and div", () => {
  const spanHtml = renderToStaticMarkup(
    React.createElement(
      LiveStatusRegion,
      { as: "span", className: "saved-label" },
      "已与课堂同步",
    ),
  );
  assert.match(spanHtml, /^<span /);
  assert.match(spanHtml, /role="status"/);
  assert.match(spanHtml, /aria-live="polite"/);
  assert.match(spanHtml, /aria-atomic="true"/);
  assert.match(spanHtml, /class="saved-label"/);
  assert.match(spanHtml, />已与课堂同步<\/span>$/);

  const divHtml = renderToStaticMarkup(
    React.createElement(
      LiveStatusRegion,
      { as: "div", className: "records-count" },
      "课堂 · 3 条",
    ),
  );
  assert.match(divHtml, /^<div /);
  assert.match(divHtml, /role="status"/);
  assert.match(divHtml, /aria-live="polite"/);
  assert.match(divHtml, /aria-atomic="true"/);
});

test("BilingualTranscriptRow applies lang='en' only to English paragraphs in live and archive variants", () => {
  const segment = {
    id: "seg-1",
    offset_ms: 65000,
    english: "Gradient descent minimizes the loss function.",
    chinese: "梯度下降用于最小化损失函数。",
  };

  const liveHtml = renderToStaticMarkup(
    React.createElement(BilingualTranscriptRow, {
      segment,
      showTranslation: true,
      variant: "live",
    }),
  );
  assert.match(liveHtml, /<article class="transcript-row">/);
  assert.match(liveHtml, /<span class="timestamp">01:05<\/span>/);
  assert.match(
    liveHtml,
    /<p class="english" lang="en">Gradient descent minimizes the loss function\.<\/p>/,
  );
  assert.match(
    liveHtml,
    /<p class="chinese">梯度下降用于最小化损失函数。<\/p>/,
  );

  const archiveHtml = renderToStaticMarkup(
    React.createElement(BilingualTranscriptRow, {
      segment,
      showTranslation: true,
      variant: "archive",
    }),
  );
  assert.match(archiveHtml, /<article class="record-transcript">/);
  assert.match(archiveHtml, /<span>01:05<\/span>/);
  assert.match(
    archiveHtml,
    /<p lang="en">Gradient descent minimizes the loss function\.<\/p>/,
  );
  assert.match(
    archiveHtml,
    /<p class="record-chinese">梯度下降用于最小化损失函数。<\/p>/,
  );
});

test("LevelMeter subscribes to level store and renders accessible MicLevelMeter semantics", () => {
  const html = renderToStaticMarkup(
    React.createElement(LevelMeter, {
      subscribe: () => () => {},
      getLevel: () => 0.43,
    }),
  );
  assert.match(html, /class="level-meter"/);
  assert.match(html, /role="meter"/);
  assert.match(html, /aria-label="麦克风音量"/);
  assert.match(html, /aria-valuemin="0"/);
  assert.match(html, /aria-valuemax="100"/);
  assert.match(html, /aria-valuenow="0"/);
});

test("TranscriptList reuses BilingualTranscriptRow with lang='en' inside memoized rows", () => {
  const html = renderToStaticMarkup(
    React.createElement(TranscriptList, {
      segments: [
        {
          id: "seg-1",
          offset_ms: 12000,
          english: "Backpropagation computes gradients efficiently.",
          chinese: "反向传播可以高效计算梯度。",
        },
      ],
      showTranslation: true,
      onRetryTranslation: () => {},
    }),
  );
  assert.match(html, /<article class="transcript-row">/);
  assert.match(
    html,
    /<p class="english" lang="en">Backpropagation computes gradients efficiently\.<\/p>/,
  );
  assert.match(html, /<p class="chinese">反向传播可以高效计算梯度。<\/p>/);
});

test("resolveTranscriptAnnouncement announces only newly appended live segments", () => {
  const s1 = {
    id: "seg-1",
    english: "First historical sentence.",
    chinese: "第一句历史转写。",
  };
  const s2 = {
    id: "seg-2",
    english: "Second historical sentence.",
    chinese: "第二句历史转写。",
  };
  const s3 = {
    id: "seg-3",
    english: "Newly spoken live sentence.",
    chinese: "",
  };
  const s4 = {
    id: "seg-4",
    english: "Another live sentence.",
    chinese: "",
  };

  // Initial hydration seeds history without announcing.
  let state = createTranscriptAnnouncementState();
  let result = resolveTranscriptAnnouncement({
    state,
    sessionKey: "cls-1",
    segments: [s1, s2],
    isLiveCapture: false,
    showTranslation: true,
  });
  assert.equal(result.announcement, "");
  assert.equal(result.nextState.lastSegmentId, "seg-2");
  state = result.nextState;

  // Starting live capture with existing segments does not re-announce history.
  result = resolveTranscriptAnnouncement({
    state,
    sessionKey: "cls-1",
    segments: [s1, s2],
    isLiveCapture: true,
    showTranslation: true,
  });
  assert.equal(result.announcement, null);
  state = result.nextState;

  // Appending a newly finalized live segment announces it.
  result = resolveTranscriptAnnouncement({
    state,
    sessionKey: "cls-1",
    segments: [s1, s2, s3],
    isLiveCapture: true,
    showTranslation: true,
  });
  assert.equal(result.announcement, "Newly spoken live sentence.");
  assert.equal(result.nextState.lastSegmentId, "seg-3");
  state = result.nextState;

  // Scrollback/re-render with the same segments produces no announcement.
  result = resolveTranscriptAnnouncement({
    state,
    sessionKey: "cls-1",
    segments: [s1, s2, s3],
    isLiveCapture: true,
    showTranslation: true,
  });
  assert.equal(result.announcement, null);
  state = result.nextState;

  // Translation arriving later for s3 or toggling showTranslation does not re-announce.
  const s3Translated = { ...s3, chinese: "新说出的实时句子。" };
  result = resolveTranscriptAnnouncement({
    state,
    sessionKey: "cls-1",
    segments: [s1, s2, s3Translated],
    isLiveCapture: true,
    showTranslation: false,
  });
  assert.equal(result.announcement, null);
  state = result.nextState;

  // Semantic translation merging s2 + s3 into s2 does not re-announce s2.
  const s2Merged = {
    ...s2,
    english: `${s2.english} ${s3.english}`,
    chinese: "合并后的翻译。",
  };
  result = resolveTranscriptAnnouncement({
    state,
    sessionKey: "cls-1",
    segments: [s1, s2Merged],
    isLiveCapture: true,
    showTranslation: true,
  });
  assert.equal(result.announcement, null);
  state = result.nextState;

  // Appending another live segment announces only the new segment.
  result = resolveTranscriptAnnouncement({
    state,
    sessionKey: "cls-1",
    segments: [s1, s2Merged, s4],
    isLiveCapture: true,
    showTranslation: true,
  });
  assert.equal(result.announcement, "Another live sentence.");
  assert.equal(result.nextState.lastSegmentId, "seg-4");
  state = result.nextState;

  // Switching to demo or another classroom seeds history and clears stale announcement.
  result = resolveTranscriptAnnouncement({
    state,
    sessionKey: "demo",
    segments: [
      { id: "demo1", english: "Demo line 1.", chinese: "示例 1。" },
      { id: "demo2", english: "Demo line 2.", chinese: "示例 2。" },
    ],
    isLiveCapture: false,
    showTranslation: true,
  });
  assert.equal(result.announcement, "");
  assert.equal(result.nextState.lastSegmentId, "demo2");
  state = result.nextState;

  // Idle background refresh on another classroom seeds new IDs without announcing.
  result = resolveTranscriptAnnouncement({
    state,
    sessionKey: "cls-2",
    segments: [{ id: "c2-1", english: "Loaded history.", chinese: "" }],
    isLiveCapture: false,
    showTranslation: true,
  });
  assert.equal(result.announcement, "");
  state = result.nextState;

  result = resolveTranscriptAnnouncement({
    state,
    sessionKey: "cls-2",
    segments: [
      { id: "c2-1", english: "Loaded history.", chinese: "" },
      { id: "c2-2", english: "Synced while idle.", chinese: "" },
    ],
    isLiveCapture: false,
    showTranslation: true,
  });
  assert.equal(result.announcement, null);
  assert.equal(result.nextState.lastSegmentId, "c2-2");

  // Formatting helper respects showTranslation and trims whitespace.
  assert.equal(
    formatTranscriptAnnouncement(
      { id: "fmt-1", english: "  Hello world. ", chinese: " 你好世界。 " },
      false,
    ),
    "Hello world.",
  );
  assert.equal(
    formatTranscriptAnnouncement(
      { id: "fmt-1", english: "  Hello world. ", chinese: " 你好世界。 " },
      true,
    ),
    "Hello world. 你好世界。",
  );
});

test("createTranscriptAnnouncementTracker scans only unseen tail, handles semantic merge shrinks, and re-seeds on out-of-order idle-to-live transitions", () => {
  const tracker = createTranscriptAnnouncementTracker();
  const seenIdsRef = tracker.seenIds;

  // Helper that tracks which array indices are accessed during an update.
  function trackReads(items) {
    const accessed = new Set();
    const proxy = new Proxy(items, {
      get(target, prop, receiver) {
        if (typeof prop === "string" && /^\d+$/.test(prop)) {
          accessed.add(Number(prop));
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    return { proxy, accessed };
  }

  // Seed 20 historical segments on initialization (emits "" to clear stale live region).
  const initialSegments = Array.from({ length: 20 }, (_, i) => ({
    id: `seg-${i}`,
    english: `Historical sentence ${i}.`,
    chinese: `历史句子 ${i}。`,
  }));
  assert.equal(
    tracker.update({
      sessionKey: "cls-1",
      segments: initialSegments,
      isLiveCapture: false,
      showTranslation: true,
    }),
    "",
  );
  assert.equal(tracker.initialized, true);
  assert.equal(tracker.sessionKey, "cls-1");
  assert.equal(tracker.lastSegmentId, "seg-19");
  assert.equal(tracker.seenIds, seenIdsRef);
  assert.equal(tracker.seenIds.size, 20);

  // Idle background append records only new tail IDs in place without announcing or cloning seenIds.
  const idleAppended = [
    ...initialSegments,
    { id: "seg-20", english: "Synced while idle.", chinese: "" },
  ];
  const idleRead = trackReads(idleAppended);
  assert.equal(
    tracker.update({
      sessionKey: "cls-1",
      segments: idleRead.proxy,
      isLiveCapture: false,
      showTranslation: true,
    }),
    null,
  );
  assert.equal(tracker.seenIds, seenIdsRef);
  assert.equal(tracker.lastSegmentId, "seg-20");
  assert.equal(tracker.seenIds.has("seg-20"), true);
  // Tail scan only touches indices 19 and 20, never scanning earlier rows 0..18.
  assert.deepEqual([...idleRead.accessed].sort((a, b) => a - b), [19, 20]);

  // Starting live capture on the same idle-synced list does not re-announce history.
  const liveStartRead = trackReads(idleAppended);
  assert.equal(
    tracker.update({
      sessionKey: "cls-1",
      segments: liveStartRead.proxy,
      isLiveCapture: true,
      showTranslation: true,
    }),
    null,
  );
  assert.deepEqual([...liveStartRead.accessed], [20]);

  // Live batch append scans backward from tail and announces in chronological order.
  const liveBatch = [
    ...idleAppended,
    { id: "seg-21", english: "  First live line. ", chinese: " 第一句。 " },
    { id: "seg-22", english: "Second live line.", chinese: "" },
  ];
  const batchRead = trackReads(liveBatch);
  assert.equal(
    tracker.update({
      sessionKey: "cls-1",
      segments: batchRead.proxy,
      isLiveCapture: true,
      showTranslation: true,
    }),
    "First live line. 第一句。 Second live line.",
  );
  assert.equal(tracker.seenIds, seenIdsRef);
  assert.equal(tracker.lastSegmentId, "seg-22");
  // Backward scan stops at index 20 (seg-20 already seen); earlier rows 0..19 untouched.
  assert.deepEqual([...batchRead.accessed].sort((a, b) => a - b), [20, 21, 22]);

  // In-place draft translation update short-circuits in O(1) touching only the tail index.
  const draftUpdated = liveBatch.map((seg, idx) =>
    idx === liveBatch.length - 1 ? { ...seg, chinese: "第二句草稿。" } : seg,
  );
  const draftRead = trackReads(draftUpdated);
  assert.equal(
    tracker.update({
      sessionKey: "cls-1",
      segments: draftRead.proxy,
      isLiveCapture: true,
      showTranslation: true,
    }),
    null,
  );
  assert.deepEqual([...draftRead.accessed], [22]);

  // Semantic merge shrinks array by merging seg-21 + seg-22 into seg-21 -> O(1) no-op.
  const mergedShrunk = [
    ...idleAppended,
    {
      id: "seg-21",
      english: "First live line. Second live line.",
      chinese: "合并后的语义译文。",
    },
  ];
  const mergeRead = trackReads(mergedShrunk);
  assert.equal(
    tracker.update({
      sessionKey: "cls-1",
      segments: mergeRead.proxy,
      isLiveCapture: true,
      showTranslation: true,
    }),
    null,
  );
  assert.equal(tracker.lastSegmentId, "seg-21");
  assert.deepEqual([...mergeRead.accessed], [21]);

  // Next live append after semantic merge announces only the newly spoken segment.
  const afterMerge = [
    ...mergedShrunk,
    { id: "seg-23", english: "After semantic merge.", chinese: "" },
  ];
  const afterMergeRead = trackReads(afterMerge);
  assert.equal(
    tracker.update({
      sessionKey: "cls-1",
      segments: afterMergeRead.proxy,
      isLiveCapture: true,
      showTranslation: false,
    }),
    "After semantic merge.",
  );
  assert.equal(tracker.lastSegmentId, "seg-23");
  assert.deepEqual([...afterMergeRead.accessed].sort((a, b) => a - b), [21, 22]);

  // Idle out-of-order replacement inserts unseen IDs before an already-seen tail.
  const outOfOrderIdle = [
    { id: "seg-reordered-a", english: "Inserted while idle A.", chinese: "" },
    { id: "seg-reordered-b", english: "Inserted while idle B.", chinese: "" },
    { id: "seg-23", english: "After semantic merge.", chinese: "" },
  ];
  assert.equal(
    tracker.update({
      sessionKey: "cls-1",
      segments: outOfOrderIdle,
      isLiveCapture: false,
      showTranslation: true,
    }),
    null,
  );
  // While idle, out-of-order prefix is not scanned yet.
  assert.equal(tracker.seenIds.has("seg-reordered-b"), false);

  // Transitioning idle -> live re-seeds seenIds once so reordered prefix never announces
  // even if a later semantic merge shrinks the tail back to seg-reordered-b.
  assert.equal(
    tracker.update({
      sessionKey: "cls-1",
      segments: outOfOrderIdle,
      isLiveCapture: true,
      showTranslation: true,
    }),
    null,
  );
  assert.equal(tracker.seenIds.has("seg-reordered-a"), true);
  assert.equal(tracker.seenIds.has("seg-reordered-b"), true);
  assert.equal(
    tracker.update({
      sessionKey: "cls-1",
      segments: outOfOrderIdle.slice(0, 2),
      isLiveCapture: true,
      showTranslation: true,
    }),
    null,
  );

  // Session switch clears seenIds, seeds new session once, and emits "" to clear stale text.
  assert.equal(
    tracker.update({
      sessionKey: "cls-2",
      segments: [{ id: "c2-1", english: "New classroom.", chinese: "" }],
      isLiveCapture: false,
      showTranslation: true,
    }),
    "",
  );
  assert.equal(tracker.sessionKey, "cls-2");
  assert.equal(tracker.lastSegmentId, "c2-1");
  assert.equal(tracker.seenIds, seenIdsRef);
  assert.equal(tracker.seenIds.size, 1);
  assert.equal(tracker.seenIds.has("c2-1"), true);
  assert.equal(tracker.seenIds.has("seg-0"), false);
});

test("createTranscriptAnnouncementTracker re-seeds from the last idle snapshot on out-of-order idle-to-live transitions", () => {
  const segA = { id: "A", english: "A", chinese: "" };
  const segB = { id: "B", english: "B", chinese: "" };
  const segX = { id: "X", english: "X", chinese: "" };
  const segC = { id: "C", english: "C", chinese: "" };

  // Case 1: Tail shrinks on the first live update after an out-of-order idle refresh.
  // X came from the idle refresh, so transitioning to [A, X] live must stay silent.
  const shrinkTracker = createTranscriptAnnouncementTracker();
  assert.equal(
    shrinkTracker.update({
      sessionKey: "cls-shrink",
      segments: [segA, segB],
      isLiveCapture: false,
    }),
    "",
  );
  assert.equal(
    shrinkTracker.update({
      sessionKey: "cls-shrink",
      segments: [segA, segX, segB],
      isLiveCapture: false,
    }),
    null,
  );
  assert.equal(
    shrinkTracker.update({
      sessionKey: "cls-shrink",
      segments: [segA, segX],
      isLiveCapture: true,
    }),
    null,
  );
  assert.equal(shrinkTracker.seenIds.has("X"), true);
  assert.equal(shrinkTracker.lastSegmentId, "X");

  // Case 2: First live list is [A, X, C] after [A, X, B] idle; only C should be announced.
  const replaceTailTracker = createTranscriptAnnouncementTracker();
  assert.equal(
    replaceTailTracker.update({
      sessionKey: "cls-replace",
      segments: [segA, segB],
      isLiveCapture: false,
    }),
    "",
  );
  assert.equal(
    replaceTailTracker.update({
      sessionKey: "cls-replace",
      segments: [segA, segX, segB],
      isLiveCapture: false,
    }),
    null,
  );
  assert.equal(
    replaceTailTracker.update({
      sessionKey: "cls-replace",
      segments: [segA, segX, segC],
      isLiveCapture: true,
    }),
    "C",
  );
  assert.equal(replaceTailTracker.seenIds.has("X"), true);
  assert.equal(replaceTailTracker.seenIds.has("C"), true);
  assert.equal(replaceTailTracker.lastSegmentId, "C");
});

test("live and archive transcript scroll containers expose region landmarks and decouple live announcements", async () => {
  const [livePageSource, archivePageSource] = await Promise.all([
    readFile(new URL("../app/page.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/records/[id]/page.tsx", import.meta.url), "utf8"),
  ]);

  // Live .transcript-scroll has role="region", tabIndex={0}, and aria-label="课堂转写".
  const liveScrollMatch = livePageSource.match(
    /<div\s+className="transcript-scroll"[\s\S]*?>/,
  );
  assert.ok(liveScrollMatch, "Expected .transcript-scroll container in app/page.tsx");
  assert.match(liveScrollMatch[0], /role="region"/);
  assert.match(liveScrollMatch[0], /tabIndex=\{0\}/);
  assert.match(liveScrollMatch[0], /aria-label="课堂转写"/);

  // Virtualized TranscriptList wrapper does not use role="log" or aria-live="polite".
  assert.doesNotMatch(livePageSource, /role="log"/);
  assert.doesNotMatch(livePageSource, /aria-relevant="additions"/);
  const transcriptScrollToList = livePageSource.slice(
    livePageSource.indexOf('className="transcript-scroll"'),
    livePageSource.indexOf("<TranscriptList"),
  );
  assert.doesNotMatch(transcriptScrollToList, /aria-live=/);

  // Interim captions stay inside aria-live="off", and live announcements use hidden LiveStatusRegion.
  assert.match(livePageSource, /\{c\.interim && \(\s*<div aria-live="off">/);
  assert.match(
    livePageSource,
    /<LiveStatusRegion as="div" className="sr-only">\s*\{liveAnnouncement\}\s*<\/LiveStatusRegion>/,
  );

  // Home uses a ref-backed incremental announcement tracker updated in useEffect (no mid-render setState).
  assert.match(
    livePageSource,
    /const announcementTrackerRef = useRef<TranscriptAnnouncementTracker \| null>\(\s*null,\s*\);/,
  );
  assert.doesNotMatch(livePageSource, /setAnnouncementTracker/);

  // Archive .record-transcript-scroll has role="region", tabIndex={0}, and aria-label="课堂原文".
  const archiveScrollMatch = archivePageSource.match(
    /<div\s+className="record-transcript-scroll"[\s\S]*?>/,
  );
  assert.ok(
    archiveScrollMatch,
    "Expected .record-transcript-scroll container in app/records/[id]/page.tsx",
  );
  assert.match(archiveScrollMatch[0], /role="region"/);
  assert.match(archiveScrollMatch[0], /tabIndex=\{0\}/);
  assert.match(archiveScrollMatch[0], /aria-label="课堂原文"/);
});

test("TranscriptSearchBar and InlineTitleRename render accessible controls and match counts", async () => {
  const { TranscriptSearchBar } = await loadTsxModule(
    "../components/transcript-search-bar.tsx",
  );

  const emptyHtml = renderToStaticMarkup(
    React.createElement(TranscriptSearchBar, {
      query: "",
      onQueryChange: () => {},
      matchCount: 0,
      activeMatchIndex: 0,
      onStepMatch: () => {},
    }),
  );
  assert.match(emptyHtml, /type="search"/);
  assert.match(emptyHtml, /aria-label="搜索课堂原文或译文"/);
  assert.doesNotMatch(emptyHtml, /aria-label="清除搜索"/);
  assert.doesNotMatch(emptyHtml, /role="status"/);
  assert.match(emptyHtml, /aria-label="上一个匹配"[^>]*disabled=""/);
  assert.match(emptyHtml, /aria-label="下一个匹配"[^>]*disabled=""/);

  const activeHtml = renderToStaticMarkup(
    React.createElement(TranscriptSearchBar, {
      query: "attention",
      onQueryChange: () => {},
      matchCount: 5,
      activeMatchIndex: 1,
      onStepMatch: () => {},
      className: "live-transcript-search",
    }),
  );
  assert.match(activeHtml, /class="record-transcript-search live-transcript-search"/);
  assert.match(activeHtml, /role="status"/);
  assert.match(activeHtml, />2\/5<\/span>/);
  assert.match(activeHtml, /aria-label="清除搜索"/);
  assert.doesNotMatch(activeHtml, /aria-label="上一个匹配"[^>]*disabled/);
  assert.doesNotMatch(activeHtml, /aria-label="下一个匹配"[^>]*disabled/);

  const zeroHtml = renderToStaticMarkup(
    React.createElement(TranscriptSearchBar, {
      query: "nonexistent",
      onQueryChange: () => {},
      matchCount: 0,
      activeMatchIndex: 0,
      onStepMatch: () => {},
    }),
  );
  assert.match(zeroHtml, />0\/0<\/span>/);
  assert.match(zeroHtml, /aria-label="清除搜索"/);

  const unifiedHtml = renderToStaticMarkup(
    React.createElement(TranscriptSearchBar, {
      query: "attention",
      onQueryChange: () => {},
      matchCount: 3,
      activeMatchIndex: 0,
      onStepMatch: () => {},
      className: "record-unified-search",
      panelCounts: [
        { id: "transcript", label: "原文", count: 0, active: false, onSelect: () => {} },
        { id: "summary", label: "总结", count: 2, active: true, onSelect: () => {} },
        { id: "notes", label: "笔记", count: 1, active: false, onSelect: () => {} },
      ],
    }),
  );
  assert.match(unifiedHtml, /class="record-transcript-search record-unified-search"/);
  assert.match(unifiedHtml, /aria-label="各面板匹配数量"/);
  assert.match(unifiedHtml, /class="record-search-pill is-empty"[^>]*disabled=""[^>]*>原文 0<\/button>/);
  assert.match(unifiedHtml, /class="record-search-pill is-active"[^>]*aria-pressed="true"[^>]*>总结 2<\/button>/);
  assert.match(unifiedHtml, /class="record-search-pill"[^>]*aria-pressed="false"[^>]*>笔记 1<\/button>/);
  assert.match(unifiedHtml, />1\/3<\/span>/);

  const stubClientUrl =
    "data:text/javascript;base64," +
    Buffer.from(
      `export async function api() { return {}; }
       export function toRecoveryError(e, fb) { return { message: e?.message || fb }; }
       export function isAuthRecoveryError() { return false; }`,
    ).toString("base64");
  const stubNavGuardUrl =
    "data:text/javascript;base64," +
    Buffer.from(`export function shouldInterceptLinkClick() { return true; }`).toString("base64");
  const recoveryBannerUrl = await compileTsxToDataUrl(
    "../components/recovery-banner.tsx",
    [
      ["@/lib/classroom-client", stubClientUrl],
      ["@/lib/navigation-guard", stubNavGuardUrl],
    ],
  );
  const { InlineTitleRename } = await loadTsxModule(
    "../components/inline-title-rename.tsx",
    [
      ["@/components/recovery-banner", recoveryBannerUrl],
      ["@/lib/classroom-client", stubClientUrl],
      ["@/lib/classroom-types", classroomTypesDataUrl],
    ],
  );

  const enabledRenameHtml = renderToStaticMarkup(
    React.createElement(
      InlineTitleRename,
      {
        classroomId: "cls-1",
        title: "Week 5: Transformer",
        revision: 2,
        onRenamed: () => {},
      },
      React.createElement("h1", null, "Week 5: Transformer"),
    ),
  );
  assert.match(enabledRenameHtml, /<h1>Week 5: Transformer<\/h1>/);
  assert.match(enabledRenameHtml, /aria-label="重命名课堂"/);
  assert.doesNotMatch(enabledRenameHtml, /aria-label="重命名课堂"[^>]*disabled/);

  const disabledRenameHtml = renderToStaticMarkup(
    React.createElement(
      InlineTitleRename,
      {
        classroomId: null,
        title: "Demo",
        revision: 0,
        disabled: true,
        disabledReason: "演示模式不支持重命名",
        onRenamed: () => {},
      },
      React.createElement("strong", null, "Demo"),
    ),
  );
  assert.match(disabledRenameHtml, /aria-label="重命名课堂"/);
  assert.match(disabledRenameHtml, /title="演示模式不支持重命名"/);
  assert.match(disabledRenameHtml, /disabled=""/);
});

const liveStatusRegionDataUrl = await compileTsxToDataUrl(
  "../components/live-status-region.tsx",
);
const mcpPromptSource = await readFile(
  new URL("../lib/mcp-prompt.ts", import.meta.url),
  "utf8",
);
const mcpPromptCompiled = ts.transpileModule(mcpPromptSource, {
  compilerOptions: {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ES2022,
  },
}).outputText;
const mcpPromptDataUrl =
  "data:text/javascript;base64," +
  Buffer.from(mcpPromptCompiled).toString("base64");

const dialogStubDataUrl =
  "data:text/javascript;base64," +
  Buffer.from(
    `import React from ${JSON.stringify(reactUrl)};
export function Dialog({ open, children }) { return open ? React.createElement("div", { role: "dialog" }, children) : null; }
export function DialogContent({ className, children }) { return React.createElement("div", { className }, children); }
export function DialogTitle({ className, children }) { return React.createElement("h2", { className }, children); }
export function DialogDescription({ className, children }) { return React.createElement("p", { className }, children); }
`,
  ).toString("base64");

const collapsibleStubDataUrl =
  "data:text/javascript;base64," +
  Buffer.from(
    `import React from ${JSON.stringify(reactUrl)};
const CollapsibleCtx = React.createContext(false);
export function Collapsible({ open = false, className, children }) {
  return React.createElement(
    CollapsibleCtx.Provider,
    { value: open },
    React.createElement("div", { className, "data-state": open ? "open" : "closed" }, children),
  );
}
export function CollapsibleTrigger({ asChild, children }) {
  const open = React.useContext(CollapsibleCtx);
  if (asChild && React.isValidElement(children)) {
    return React.cloneElement(children, { "aria-expanded": open });
  }
  return React.createElement("button", { type: "button", "aria-expanded": open }, children);
}
export function CollapsibleContent({ className, children }) {
  const open = React.useContext(CollapsibleCtx);
  return open ? React.createElement("div", { className }, children) : null;
}
`,
  ).toString("base64");

const {
  McpSummaryDialog,
  resolveAssistantChoiceForClient,
  resolveSummarySyncState,
} = await loadTsxModule(
  "../components/mcp-summary-dialog.tsx",
  [
    ["@/components/ui/dialog", dialogStubDataUrl],
    ["@/components/ui/collapsible", collapsibleStubDataUrl],
    ["@/components/live-status-region", liveStatusRegionDataUrl],
    ["@/lib/mcp-prompt", mcpPromptDataUrl],
  ],
);

test("McpSummaryDialog default student view shows two-step flow with no raw JSON or MCP internals", () => {
  const html = renderToStaticMarkup(
    React.createElement(McpSummaryDialog, {
      open: true,
      onOpenChange: () => {},
      classroom: { id: "cls-42", title: "机器学习第三讲" },
      demo: false,
      unsaved: 0,
    }),
  );

  assert.match(html, /连接外部 AI 助手 \(MCP\)/);
  assert.match(html, /步骤 1：连接 AI 助手/);
  assert.match(html, /role="radiogroup"/);
  assert.match(html, /Claude/);
  assert.match(html, /ChatGPT/);
  assert.match(html, /Cursor/);
  assert.match(html, /其他助手/);
  assert.match(html, /步骤 2：复制总结指令并发送/);
  assert.match(html, /核心概念与论证脉络/);
  assert.match(html, /难点中文解析与示例/);
  assert.match(html, /带 \[MM:SS\] 时间戳的复习要点与复习问题/);
  assert.match(html, /role="status"[^>]*aria-live="polite"[^>]*>[\s\S]*课堂记录已全部同步，可直接复制。/);
  assert.match(html, /复制课堂总结指令/);
  assert.match(html, /aria-expanded="false"[^>]*><span>高级：开发者 MCP 配置<\/span>/);
  assert.doesNotMatch(html, /disabled=""/);

  // Zero raw JSON, shell commands, or internal tool identifiers in default collapsed view.
  assert.doesNotMatch(html, /save_classroom_analysis/);
  assert.doesNotMatch(html, /list_classrooms/);
  assert.doesNotMatch(html, /nextCursor/);
  assert.doesNotMatch(html, /start\.cmd/);
  assert.doesNotMatch(html, /bash start\.sh/);
  assert.doesNotMatch(html, /stdio/);
});

test("McpSummaryDialog renders inline live sync status and disables copy when unsaved > 0", () => {
  const html = renderToStaticMarkup(
    React.createElement(McpSummaryDialog, {
      open: true,
      onOpenChange: () => {},
      classroom: { id: "cls-42", title: "机器学习第三讲" },
      demo: false,
      unsaved: 3,
    }),
  );

  assert.match(html, /role="status"[^>]*aria-live="polite"/);
  assert.match(html, /还有 3 条课堂记录正在同步/);
  assert.match(html, /disabled=""/);
  assert.match(html, /等待同步（剩余 3 条）/);
});

test("McpSummaryDialog blocks ready state for dirty, failed, and conflicted notes, explains recovery, and returns to ready after sync", () => {
  const baseProps = {
    open: true,
    onOpenChange: () => {},
    classroom: { id: "cls-42", title: "机器学习第三讲" },
    demo: false,
    unsaved: 0,
  };

  // Dirty / unsaved notes
  const dirtyHtml = renderToStaticMarkup(
    React.createElement(McpSummaryDialog, {
      ...baseProps,
      notesDirty: true,
      notesSaveState: "idle",
    }),
  );
  assert.doesNotMatch(dirtyHtml, /课堂记录已全部同步，可直接复制。/);
  assert.match(dirtyHtml, /最新笔记正在同步，完成后将自动启用复制按钮。/);
  assert.match(dirtyHtml, /disabled=""/);
  assert.match(dirtyHtml, /等待笔记同步…/);

  // Failed note save explains recovery and renders inline retry button when handler provided
  const errorHtml = renderToStaticMarkup(
    React.createElement(McpSummaryDialog, {
      ...baseProps,
      notesDirty: true,
      notesSaveState: "error",
      onRetryNotesSave: () => {},
    }),
  );
  assert.doesNotMatch(errorHtml, /课堂记录已全部同步，可直接复制。/);
  assert.match(errorHtml, /is-error/);
  assert.match(errorHtml, /笔记保存未完成/);
  assert.match(errorHtml, /重试保存/);
  assert.match(errorHtml, /我的笔记/);
  assert.match(errorHtml, /disabled=""/);
  assert.match(errorHtml, /请先保存笔记/);

  // Conflicted notes explain recovery in "我的笔记" without blind retry
  const conflictHtml = renderToStaticMarkup(
    React.createElement(McpSummaryDialog, {
      ...baseProps,
      notesDirty: true,
      notesSaveState: "error",
      notesConflict: true,
      onRetryNotesSave: () => {},
    }),
  );
  assert.doesNotMatch(conflictHtml, /课堂记录已全部同步，可直接复制。/);
  assert.match(conflictHtml, /笔记存在版本冲突/);
  assert.match(conflictHtml, /我的笔记/);
  assert.doesNotMatch(conflictHtml, /mcp-sync-retry-btn/);
  assert.match(conflictHtml, /disabled=""/);
  assert.match(conflictHtml, /请先解决笔记冲突/);

  // Combined pending transcript + dirty notes
  const combinedSync = resolveSummarySyncState({
    demo: false,
    unsaved: 2,
    notesDirty: true,
    notesSaveState: "saving",
    notesConflict: false,
  });
  assert.equal(combinedSync.tone, "syncing");
  assert.equal(combinedSync.copyDisabled, true);
  assert.match(combinedSync.statusMessage, /2 条课堂记录及最新笔记正在同步/);

  // After notes finish saving and transcript queue drains, ready state returns
  const syncedHtml = renderToStaticMarkup(
    React.createElement(McpSummaryDialog, {
      ...baseProps,
      unsaved: 0,
      notesDirty: false,
      notesSaveState: "saved",
      notesConflict: false,
      onRetryNotesSave: () => {},
    }),
  );
  assert.match(syncedHtml, /课堂记录已全部同步，可直接复制。/);
  assert.match(syncedHtml, /复制课堂总结指令/);
  assert.doesNotMatch(syncedHtml, /disabled=""/);
});

test("resolveAssistantChoiceForClient keeps ChatGPT selected only for generic and clears it for codex/vscode", () => {
  assert.equal(resolveAssistantChoiceForClient("generic", "chatgpt"), "chatgpt");
  assert.equal(resolveAssistantChoiceForClient("codex", "chatgpt"), "other");
  assert.equal(resolveAssistantChoiceForClient("vscode", "chatgpt"), "other");
  assert.equal(
    resolveAssistantChoiceForClient("claude-desktop", "chatgpt"),
    "claude",
  );
  assert.equal(
    resolveAssistantChoiceForClient("claude-code", "chatgpt"),
    "claude",
  );
  assert.equal(resolveAssistantChoiceForClient("cursor", "chatgpt"), "cursor");
  assert.equal(resolveAssistantChoiceForClient("generic", "other"), "other");
  assert.equal(resolveAssistantChoiceForClient("generic", "claude"), "other");
});

test("McpSummaryDialog renders plain classroom notice and disables copy in demo mode", () => {
  const html = renderToStaticMarkup(
    React.createElement(McpSummaryDialog, {
      open: true,
      onOpenChange: () => {},
      classroom: null,
      demo: true,
      unsaved: 0,
    }),
  );

  assert.match(html, /当前为示例课堂，暂未保存。请先创建真实课堂后再生成总结。/);
  assert.match(html, /disabled=""/);
  assert.doesNotMatch(html, /无法由 MCP 读取/);
});

test("student-facing pages remove Agent + MCP and 本地 MCP jargon while wiring notes sync state and preserving developer MCP config options", async () => {
  const [homeSrc, recordSrc, settingsSrc, dialogSrc] = await Promise.all([
    readFile(new URL("../app/page.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/records/[id]/page.tsx", import.meta.url), "utf8"),
    readFile(new URL("../components/connection-settings.tsx", import.meta.url), "utf8"),
    readFile(new URL("../components/mcp-summary-dialog.tsx", import.meta.url), "utf8"),
  ]);

  assert.match(homeSrc, /内置 AI/);
  assert.match(homeSrc, /<SummaryActionControls/);
  assert.doesNotMatch(homeSrc, /Agent \+ MCP/);
  assert.doesNotMatch(homeSrc, /通过 Agent 总结/);
  assert.match(
    homeSrc,
    /<McpSummaryDialog[\s\S]*?notesDirty=\{c\.dirty\}[\s\S]*?notesSaveState=\{c\.notesSaveState\}[\s\S]*?notesConflict=\{c\.notesConflict\}[\s\S]*?onRetryNotesSave=\{c\.saveNotes\}/,
  );

  assert.match(recordSrc, /内置 AI/);
  assert.match(recordSrc, /<SummaryActionControls/);
  assert.doesNotMatch(recordSrc, /本地 MCP/);
  assert.doesNotMatch(recordSrc, /通过 Agent 总结/);
  assert.match(
    recordSrc,
    /<McpSummaryDialog[\s\S]*?notesDirty=\{notes\.dirty\}[\s\S]*?notesSaveState=\{notes\.saveState\}[\s\S]*?notesConflict=\{notes\.conflict\}[\s\S]*?onRetryNotesSave=\{notes\.saveNow\}/,
  );

  assert.doesNotMatch(settingsSrc, /ChatGPT 通过 MCP 总结课堂/);

  // Developer MCP disclosure retains all 6 supported clients, read-only option, and endpoint/tool info.
  for (const client of [
    'value="generic"',
    'value="codex"',
    'value="claude-desktop"',
    'value="claude-code"',
    'value="cursor"',
    'value="vscode"',
  ]) {
    assert.ok(dialogSrc.includes(client), `Expected MCP client option ${client}`);
  }
  assert.match(dialogSrc, /只读接入（可总结，不能保存分析）/);
  assert.match(dialogSrc, /\/api\/local\/mcp-config/);
  assert.match(dialogSrc, /list_classrooms · read_classroom · read_notes/);
  assert.match(dialogSrc, /save_classroom_analysis/);
});

test("TabsContent and record transcript search use shared --focus-ring outlines without F78 outline suppression", async () => {
  const [tabsSrc, cssSrc] = await Promise.all([
    readFile(new URL("../components/ui/tabs.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/globals.css", import.meta.url), "utf8"),
  ]);

  // TabsContent replaces bare outline-none with an inset --focus-ring focus-visible outline.
  const tabsContentBlock = tabsSrc.slice(tabsSrc.indexOf("function TabsContent"));
  assert.doesNotMatch(tabsContentBlock, /\boutline-none\b/);
  assert.match(tabsContentBlock, /focus-visible:outline-2/);
  assert.match(tabsContentBlock, /focus-visible:outline-\[var\(--focus-ring\)\]/);
  assert.match(tabsContentBlock, /focus-visible:outline-offset-\[-3px\]/);

  // Global focus-visible rules include [role="tabpanel"]:focus-visible with inset offset.
  assert.match(
    cssSrc,
    /select:focus-visible,\s*\[role="tabpanel"\]:focus-visible\s*\{\s*outline:\s*2px solid var\(--focus-ring\);/,
  );
  assert.match(
    cssSrc,
    /\[role="tabpanel"\]:focus-visible\s*\{\s*outline-offset:\s*-3px;\s*\}/,
  );

  // .record-transcript-search:focus-within uses 2px --focus-ring outline instead of translucent box-shadow.
  const searchFocusMatch = cssSrc.match(
    /\.record-transcript-search:focus-within\s*\{[\s\S]*?\}/,
  );
  assert.ok(
    searchFocusMatch,
    "Expected .record-transcript-search:focus-within rule in app/globals.css",
  );
  assert.match(searchFocusMatch[0], /outline:\s*2px solid var\(--focus-ring\);/);
  assert.match(searchFocusMatch[0], /outline-offset:\s*2px;/);
  assert.doesNotMatch(searchFocusMatch[0], /box-shadow/);
});

test("collapsed assistant toggle button and records scope filter expose valid ARIA names and roles", async () => {
  const [livePageSource, recordsPageSource] = await Promise.all([
    readFile(new URL("../app/page.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/records/page.tsx", import.meta.url), "utf8"),
  ]);

  const toggleBtnMatch = livePageSource.match(
    /<button[^>]*className="outline-btn assistant-toggle-btn"[\s\S]*?<\/button>/,
  );
  assert.ok(
    toggleBtnMatch,
    "Expected .assistant-toggle-btn button in app/page.tsx",
  );
  const toggleBtn = toggleBtnMatch[0];

  const dotMatch = toggleBtn.match(/<span\s+className="unsaved-dot"[\s\S]*?\/>/);
  assert.ok(dotMatch, "Expected .unsaved-dot span inside .assistant-toggle-btn");
  assert.match(dotMatch[0], /aria-hidden="true"/);
  assert.doesNotMatch(dotMatch[0], /aria-label=/);
  assert.doesNotMatch(dotMatch[0], /role=/);

  // Visible label precedes sr-only status text for Label in Name compatibility.
  const visibleLabelIdx = toggleBtn.indexOf('"展开助手"');
  const srOnlyMatch = toggleBtn.match(/<span className="sr-only">[\s\S]*?<\/span>/);
  assert.ok(srOnlyMatch, "Expected .sr-only status span inside .assistant-toggle-btn");
  const srOnlyIdx = toggleBtn.indexOf(srOnlyMatch[0]);
  assert.ok(
    visibleLabelIdx !== -1 && srOnlyIdx > visibleLabelIdx,
    "Expected visible label 展开助手 before .sr-only status text",
  );
  assert.match(toggleBtn, /正在生成课堂总结/);
  assert.match(toggleBtn, /课堂总结生成失败/);
  assert.match(toggleBtn, /笔记存在版本冲突/);
  assert.match(toggleBtn, /笔记保存失败/);
  assert.match(toggleBtn, /有未保存笔记/);

  // Summary tab trigger exposes generating and error indicators with sr-only labels.
  const summaryTabMatch = livePageSource.match(
    /<TabsTrigger value="summary">[\s\S]*?<\/TabsTrigger>/,
  );
  assert.ok(summaryTabMatch, "Expected summary TabsTrigger in app/page.tsx");
  assert.match(summaryTabMatch[0], /summary\.generating/);
  assert.match(summaryTabMatch[0], /summary\.error/);
  assert.match(summaryTabMatch[0], /aria-hidden="true"/);
  assert.match(summaryTabMatch[0], /（正在生成）/);
  assert.match(summaryTabMatch[0], /（生成失败）/);

  // Records scope filter container uses role="group" with aria-label="记录范围".
  const filterGroupMatch = recordsPageSource.match(
    /<div\s+className="record-view-tabs"[\s\S]*?>[\s\S]*?<\/div>/,
  );
  assert.ok(
    filterGroupMatch,
    "Expected .record-view-tabs container in app/records/page.tsx",
  );
  const filterOpeningTag = filterGroupMatch[0].match(/<div[\s\S]*?>/)?.[0] ?? "";
  assert.match(filterOpeningTag, /role="group"/);
  assert.match(filterOpeningTag, /aria-label="记录范围"/);
  assert.match(filterGroupMatch[0], /aria-pressed=\{view === "active"\}/);
  assert.match(filterGroupMatch[0], /aria-pressed=\{view === "trash"\}/);
});

test("TranscriptList renders alert and preserves draft when activeEdit targets a segment merged out of displaySegments", () => {
  const mergedDisplaySegments = [
    {
      id: "seg-1",
      offset_ms: 1000,
      english: "First sentence. Second sentence.",
      chinese: "第一句和第二句已合并翻译。",
      translation_group: ["seg-1", "seg-2"],
    },
  ];
  const makeEditor = (segmentId) => ({
    activeEdit: {
      segmentId,
      field: "english",
      originalEnglish: "Second sentence.",
      originalChinese: "第二句。",
      draft: "Second sentence edited locally.",
      initialCaretOffset: 0,
      saving: false,
      error: {
        message: "该片段已不存在或已合并，请复制草稿后刷新页面。",
      },
    },
    retranslatePrompt: null,
    isSegmentEditable: () => true,
    hasActiveEdit: () => true,
    startEdit: () => {},
    updateDraft: () => {},
    cancelEdit: () => {},
    commitEdit: async () => false,
    retryCommit: async () => false,
    dismissError: () => {},
    triggerRetranslate: async () => {},
    dismissRetranslate: () => {},
  });

  // When seg-2 was merged into seg-1 and removed from displaySegments, the alert & draft remain visible.
  const orphanedHtml = renderToStaticMarkup(
    React.createElement(TranscriptList, {
      segments: mergedDisplaySegments,
      showTranslation: true,
      variant: "live",
      scrollContainerRef: { current: null },
      segmentEditor: makeEditor("seg-2"),
    }),
  );
  assert.match(orphanedHtml, /class="segment-edit-orphan-banner"/);
  assert.match(orphanedHtml, /data-orphaned-segment-id="seg-2"/);
  assert.match(orphanedHtml, /role="alert"/);
  assert.match(orphanedHtml, /该片段已不存在或已合并，请复制草稿后刷新页面。/);
  assert.match(orphanedHtml, /aria-label="已保留的编辑草稿"/);
  assert.match(orphanedHtml, /Second sentence edited locally\./);
  assert.match(orphanedHtml, /复制草稿/);
  assert.match(orphanedHtml, /放弃更改/);
  assert.match(orphanedHtml, /第一句和第二句已合并翻译。/);

  // When activeEdit targets an existing visible row (seg-1), no orphan banner is rendered.
  const inlineHtml = renderToStaticMarkup(
    React.createElement(TranscriptList, {
      segments: mergedDisplaySegments,
      showTranslation: true,
      variant: "live",
      scrollContainerRef: { current: null },
      segmentEditor: makeEditor("seg-1"),
    }),
  );
  assert.doesNotMatch(inlineHtml, /segment-edit-orphan-banner/);
});

test("BilingualTranscriptRow renders focusable edit triggers inside .segment-row-actions and uses aria-describedby instead of static aria-label", async () => {
  const segment = {
    id: "seg-1",
    offset_ms: 65000,
    english: "Gradient descent minimizes the loss function.",
    chinese: "梯度下降用于最小化损失函数。",
  };
  const pendingSegment = {
    id: "seg-2",
    offset_ms: 125000,
    english: "Backpropagation computes gradients.",
    chinese: "",
  };

  // Editable live row (idle: pencil button does NOT carry data-segment-edit-control)
  const editableLiveHtml = renderToStaticMarkup(
    React.createElement(BilingualTranscriptRow, {
      segment,
      showTranslation: true,
      variant: "live",
      editable: true,
      onStartEdit: () => {},
    }),
  );
  assert.match(
    editableLiveHtml,
    /<article class="transcript-row" data-editable="true" data-has-actions="true">/,
  );
  assert.match(
    editableLiveHtml,
    /<div class="segment-row-actions"><button[^>]*type="button"[^>]*class="icon-btn segment-edit-trigger"[^>]*aria-label="编辑 01:05 片段"[^>]*>/,
  );
  assert.doesNotMatch(
    editableLiveHtml,
    /class="icon-btn segment-edit-trigger"[^>]*data-segment-edit-control="true"/,
  );
  assert.match(editableLiveHtml, /lucide-pencil/);
  assert.match(
    editableLiveHtml,
    /<p[^>]*class="english segment-editable-text"[^>]*lang="en"[^>]*tabindex="0"[^>]*role="button"[^>]*aria-describedby="segment-edit-hint-seg-1"/,
  );
  assert.match(
    editableLiveHtml,
    /<p[^>]*class="chinese segment-editable-text"[^>]*tabindex="0"[^>]*role="button"[^>]*aria-describedby="segment-edit-hint-seg-1"/,
  );
  assert.match(
    editableLiveHtml,
    /<span id="segment-edit-hint-seg-1" class="sr-only">按 Enter 或空格编辑<\/span>/,
  );
  assert.doesNotMatch(editableLiveHtml, /aria-label="编辑英文原文"/);
  assert.doesNotMatch(editableLiveHtml, /aria-label="编辑中文译文"/);

  // Active editing row DOES scope data-segment-edit-control="true" onto its own pencil button
  const editingLiveHtml = renderToStaticMarkup(
    React.createElement(BilingualTranscriptRow, {
      segment,
      showTranslation: true,
      variant: "live",
      editable: true,
      activeEdit: {
        segmentId: "seg-1",
        field: "english",
        draft: segment.english,
        initialCaretOffset: 0,
        originalEnglish: segment.english,
        originalChinese: segment.chinese,
        saving: false,
        error: null,
        pendingCommit: null,
      },
      onDraftChange: () => {},
      onCommitEdit: () => {},
      onCancelEdit: () => {},
    }),
  );
  assert.match(
    editingLiveHtml,
    /class="icon-btn segment-edit-trigger is-active"[^>]*data-segment-edit-control="true"/,
  );

  // Editable live row with pending translation
  const editablePendingHtml = renderToStaticMarkup(
    React.createElement(BilingualTranscriptRow, {
      segment: pendingSegment,
      showTranslation: true,
      variant: "live",
      editable: true,
      onStartEdit: () => {},
    }),
  );
  assert.match(
    editablePendingHtml,
    /<p[^>]*class="chinese pending segment-editable-text"[^>]*tabindex="0"[^>]*role="button"[^>]*aria-describedby="segment-edit-hint-seg-2"/,
  );
  assert.doesNotMatch(editablePendingHtml, /aria-label="输入中文译文"/);

  // Editable archive row
  const editableArchiveHtml = renderToStaticMarkup(
    React.createElement(BilingualTranscriptRow, {
      segment,
      showTranslation: true,
      variant: "archive",
      editable: true,
      onStartEdit: () => {},
    }),
  );
  assert.match(
    editableArchiveHtml,
    /<article class="record-transcript" data-editable="true" data-has-actions="true">/,
  );
  assert.match(
    editableArchiveHtml,
    /<div class="segment-row-actions"><button[^>]*type="button"[^>]*class="icon-btn segment-edit-trigger"[^>]*aria-label="编辑 01:05 片段"[^>]*>/,
  );
  assert.match(
    editableArchiveHtml,
    /<p[^>]*lang="en"[^>]*class="segment-editable-text"[^>]*tabindex="0"[^>]*role="button"[^>]*aria-describedby="segment-edit-hint-seg-1"/,
  );
  assert.match(
    editableArchiveHtml,
    /<p[^>]*class="record-chinese segment-editable-text"[^>]*tabindex="0"[^>]*role="button"[^>]*aria-describedby="segment-edit-hint-seg-1"/,
  );
  assert.doesNotMatch(editableArchiveHtml, /aria-label="编辑英文原文"/);
  assert.doesNotMatch(editableArchiveHtml, /aria-label="编辑中文译文"/);

  // Non-editable live & archive rows render no edit trigger, actions wrapper, interactive role, or focus stop on paragraphs
  for (const variant of ["live", "archive"]) {
    const readOnlyHtml = renderToStaticMarkup(
      React.createElement(BilingualTranscriptRow, {
        segment,
        showTranslation: true,
        variant,
        editable: false,
      }),
    );
    assert.doesNotMatch(readOnlyHtml, /segment-edit-trigger/);
    assert.doesNotMatch(readOnlyHtml, /segment-row-actions/);
    assert.doesNotMatch(readOnlyHtml, /role="button"/);
    assert.doesNotMatch(readOnlyHtml, /tabindex="0"/);
    assert.doesNotMatch(readOnlyHtml, /aria-describedby=/);
    assert.doesNotMatch(readOnlyHtml, /aria-label="编辑英文原文"/);
    assert.doesNotMatch(readOnlyHtml, /aria-label="编辑中文译文"/);
  }

  // CSS includes .segment-row-actions, reserved minmax(28px, auto) track, focus-visible rings, and touch-device resting cue
  const cssSource = await readFile(
    new URL("../app/globals.css", import.meta.url),
    "utf8",
  );
  assert.match(cssSource, /\.segment-row-actions\s*\{/);
  assert.match(cssSource, /grid-template-columns:\s*44px minmax\(0, 1fr\) minmax\(28px, auto\)/);
  assert.match(cssSource, /grid-template-columns:\s*74px minmax\(0, 1fr\) minmax\(28px, auto\)/);
  assert.match(cssSource, /\.segment-edit-trigger:focus-visible\s*\{/);
  assert.match(cssSource, /\.segment-editable-text:focus-visible\s*\{/);
  assert.match(
    cssSource,
    /@media \(hover: none\), \(pointer: coarse\)\s*\{[\s\S]*?\.segment-edit-trigger\s*\{/,
  );
});

async function createInlineTextareaHarness() {
  const reactShimSource = `
    import React from ${JSON.stringify(reactUrl)};
    let _hooks;
    export const Fragment = React.Fragment;
    export default React;
    export function __setHooks(h) { _hooks = h; }
    export function useState(init) { return _hooks.useState(init); }
    export function useRef(init) { return _hooks.useRef(init); }
    export function useEffect(fn, deps) { _hooks.useEffect(fn, deps); }
    export function useLayoutEffect(fn, deps) { _hooks.useLayoutEffect(fn, deps); }
  `;
  const reactShimUrl =
    "data:text/javascript;base64," +
    Buffer.from(reactShimSource).toString("base64");

  let source = await readFile(
    new URL("../components/bilingual-transcript-row.tsx", import.meta.url),
    "utf8",
  );
  source = source.replace(/^"use client";\s*/m, "");
  source = source.replaceAll('"react"', JSON.stringify(reactShimUrl));
  source = source.replaceAll('"lucide-react"', JSON.stringify(lucideUrl));
  source = source.replaceAll("@/lib/classroom-types", classroomTypesDataUrl);
  source = source.replaceAll("@/lib/transcript-search", transcriptSearchDataUrl);
  source = source.replaceAll("@/lib/segment-edit", segmentEditStubUrl);

  const compiled = ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ES2022,
      jsx: ts.JsxEmit.React,
    },
  }).outputText;
  const wrapped = `import React from ${JSON.stringify(reactUrl)};\n${compiled}`;
  const modUrl =
    "data:text/javascript;base64," + Buffer.from(wrapped).toString("base64");

  const reactShim = await import(reactShimUrl);
  const { BilingualTranscriptRow: RowComponent } = await import(modUrl);

  function mountInlineTextarea(initialProps, textareaNode) {
    const refs = [];
    const states = [];
    const effectDeps = [];
    const effectCleanups = [];
    let refIdx = 0;
    let stateIdx = 0;
    let effectIdx = 0;
    let pendingEffects = [];

    reactShim.__setHooks({
      useState(init) {
        const i = stateIdx++;
        if (!(i in states)) {
          states[i] = typeof init === "function" ? init() : init;
        }
        return [
          states[i],
          (next) => {
            states[i] = typeof next === "function" ? next(states[i]) : next;
          },
        ];
      },
      useRef(init) {
        const i = refIdx++;
        if (!(i in refs)) {
          refs[i] = { current: i === 0 ? textareaNode : init };
        }
        return refs[i];
      },
      useEffect(fn, deps) {
        const i = effectIdx++;
        const prev = effectDeps[i];
        const changed =
          !prev ||
          !deps ||
          deps.length !== prev.length ||
          deps.some((d, idx) => !Object.is(d, prev[idx]));
        if (changed) {
          effectDeps[i] = deps;
          pendingEffects.push({ i, fn });
        }
      },
      useLayoutEffect(fn, deps) {
        const i = effectIdx++;
        const prev = effectDeps[i];
        const changed =
          !prev ||
          !deps ||
          deps.length !== prev.length ||
          deps.some((d, idx) => !Object.is(d, prev[idx]));
        if (changed) {
          effectDeps[i] = deps;
          pendingEffects.push({ i, fn });
        }
      },
    });

    function findInlineTextareaElement(node) {
      if (!node || typeof node !== "object") return null;
      if (typeof node.type === "function" && node.type.name === "InlineSegmentTextarea") {
        return node;
      }
      const children = node.props?.children;
      if (Array.isArray(children)) {
        for (const child of children) {
          const found = findInlineTextareaElement(child);
          if (found) return found;
        }
      } else if (children) {
        return findInlineTextareaElement(children);
      }
      return null;
    }

    let lastRenderedTextarea = null;

    function render(props) {
      const rowTree = RowComponent(props);
      const inlineEl = findInlineTextareaElement(rowTree);
      assert.ok(inlineEl, "Expected InlineSegmentTextarea in rendered row tree");
      refIdx = 0;
      stateIdx = 0;
      effectIdx = 0;
      pendingEffects = [];
      lastRenderedTextarea = inlineEl.type(inlineEl.props);
      for (const { i, fn } of pendingEffects) {
        if (typeof effectCleanups[i] === "function") {
          effectCleanups[i]();
        }
        effectCleanups[i] = fn() ?? null;
      }
      return lastRenderedTextarea;
    }

    function unmount() {
      for (let i = 0; i < effectCleanups.length; i++) {
        if (typeof effectCleanups[i] === "function") {
          effectCleanups[i]();
          effectCleanups[i] = null;
        }
      }
    }

    render(initialProps);
    return {
      render,
      unmount,
      get textareaProps() {
        return lastRenderedTextarea.props;
      },
    };
  }

  return { RowComponent, mountInlineTextarea };
}

test("BilingualTranscriptRow runtime interactions: Enter/Space activation, keyboard focus restoration, async save blank click, and cross-row pencil blur commit", async () => {
  const { RowComponent, mountInlineTextarea } =
    await createInlineTextareaHarness();

  const seg1 = {
    id: "seg-1",
    offset_ms: 65000,
    english: "Gradient descent minimizes the loss function.",
    chinese: "梯度下降用于最小化损失函数。",
  };
  const segPending = {
    id: "seg-2",
    offset_ms: 125000,
    english: "Backpropagation computes gradients.",
    chinese: "",
  };

  function collectElements(node, predicate, out = []) {
    if (!node || typeof node !== "object") return out;
    if (predicate(node)) out.push(node);
    const children = node.props?.children;
    if (Array.isArray(children)) {
      for (const child of children) collectElements(child, predicate, out);
    } else if (children) {
      collectElements(children, predicate, out);
    }
    return out;
  }

  // 1. Enter and Space on editable paragraphs open editing at rawText.length and call preventDefault
  const started = [];
  const liveTree = RowComponent({
    segment: seg1,
    showTranslation: true,
    variant: "live",
    editable: true,
    onStartEdit: (seg, field, caret) =>
      started.push({ id: seg.id, field, caret }),
  });
  const editableParagraphs = collectElements(
    liveTree,
    (n) => n.type === "p" && n.props?.role === "button",
  );
  assert.equal(editableParagraphs.length, 2);

  let prevented = 0;
  editableParagraphs[0].props.onKeyDown({
    key: "Enter",
    preventDefault: () => {
      prevented += 1;
    },
  });
  editableParagraphs[1].props.onKeyDown({
    key: " ",
    preventDefault: () => {
      prevented += 1;
    },
  });
  assert.equal(prevented, 2);
  assert.deepEqual(started, [
    { id: "seg-1", field: "english", caret: seg1.english.length },
    { id: "seg-1", field: "chinese", caret: seg1.chinese.length },
  ]);

  // Pending translation paragraph activates with Space at offset 0
  const pendingTree = RowComponent({
    segment: segPending,
    showTranslation: true,
    variant: "live",
    editable: true,
    onStartEdit: (seg, field, caret) =>
      started.push({ id: seg.id, field, caret }),
  });
  const pendingParagraph = collectElements(
    pendingTree,
    (n) => n.type === "p" && n.props?.["data-segment-field"] === "chinese",
  )[0];
  assert.ok(pendingParagraph);
  pendingParagraph.props.onKeyDown({
    key: "Spacebar",
    preventDefault: () => {
      prevented += 1;
    },
  });
  assert.equal(prevented, 3);
  assert.deepEqual(started[2], { id: "seg-2", field: "chinese", caret: 0 });

  // Fake DOM environment for InlineSegmentTextarea focus restoration, pointerdown, and blur tests
  class FakeHTMLElement {
    constructor(attrs = {}) {
      this.attrs = attrs;
      this.focused = 0;
      this.style = {};
      this.scrollHeight = 32;
      this.value = "";
    }
    focus() {
      this.focused += 1;
      fakeDoc.activeElement = this;
    }
    setSelectionRange() {}
    closest(selector) {
      if (selector === "article") return this.article ?? null;
      if (selector === "[data-segment-edit-control]") {
        return this.attrs["data-segment-edit-control"] ? this : null;
      }
      return null;
    }
  }

  const listeners = new Map();
  const bodyEl = new FakeHTMLElement();
  const fakeDoc = {
    body: bodyEl,
    documentElement: new FakeHTMLElement(),
    activeElement: bodyEl,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatch(type, event) {
      for (const fn of [...(listeners.get(type) ?? [])]) {
        fn(event);
      }
    },
  };

  const prevDocument = globalThis.document;
  const prevHTMLElement = globalThis.HTMLElement;
  globalThis.document = fakeDoc;
  globalThis.HTMLElement = FakeHTMLElement;

  try {
    // 2. Keyboard Escape restores focus back to the edited paragraph via microtask
    const englishTarget = new FakeHTMLElement();
    const article1 = {
      isConnected: true,
      querySelector(sel) {
        if (sel === '[data-segment-field="english"]') return englishTarget;
        return null;
      },
    };
    const textarea1 = new FakeHTMLElement();
    textarea1.article = article1;
    textarea1.value = seg1.english;

    let cancelled = 0;
    const baseProps = {
      segment: seg1,
      showTranslation: true,
      variant: "live",
      editable: true,
      activeEdit: {
        segmentId: seg1.id,
        field: "english",
        draft: seg1.english,
        initialCaretOffset: seg1.english.length,
        originalEnglish: seg1.english,
        originalChinese: seg1.chinese,
        saving: false,
        error: null,
        pendingCommit: null,
      },
      onDraftChange: () => {},
      onCommitEdit: () => {},
      onCancelEdit: () => {
        cancelled += 1;
      },
    };

    const mounted1 = mountInlineTextarea(baseProps, textarea1);
    assert.equal(fakeDoc.activeElement, textarea1);

    // IME composition keydown does not trigger cancel
    mounted1.textareaProps.onKeyDown({
      key: "Escape",
      keyCode: 229,
      nativeEvent: { isComposing: true },
      preventDefault: () => {},
    });
    assert.equal(cancelled, 0);

    // Real Escape triggers cancel and restores focus after unmount microtask
    mounted1.textareaProps.onKeyDown({
      key: "Escape",
      keyCode: 27,
      nativeEvent: { isComposing: false },
      preventDefault: () => {},
    });
    assert.equal(cancelled, 1);
    fakeDoc.activeElement = bodyEl;
    mounted1.unmount();
    await Promise.resolve();
    assert.equal(englishTarget.focused, 1);
    assert.equal(fakeDoc.activeElement, englishTarget);

    // 3. Clicking blank background during async save (disabled=true) prevents focus theft on unmount
    const englishTarget2 = new FakeHTMLElement();
    const article2 = {
      isConnected: true,
      querySelector(sel) {
        if (sel === '[data-segment-field="english"]') return englishTarget2;
        return null;
      },
    };
    const textarea2 = new FakeHTMLElement();
    textarea2.article = article2;
    textarea2.value = "Updated draft";

    let commits = 0;
    const mounted2 = mountInlineTextarea(
      {
        ...baseProps,
        activeEdit: {
          ...baseProps.activeEdit,
          draft: "Updated draft",
          saving: false,
        },
        onCommitEdit: () => {
          commits += 1;
        },
      },
      textarea2,
    );
    mounted2.textareaProps.onKeyDown({
      key: "Enter",
      ctrlKey: true,
      metaKey: false,
      shiftKey: false,
      keyCode: 13,
      nativeEvent: { isComposing: false },
      preventDefault: () => {},
    });
    assert.equal(commits, 1);

    // Transition to saving=true (disabled textarea)
    mounted2.render({
      ...baseProps,
      activeEdit: {
        ...baseProps.activeEdit,
        draft: "Updated draft",
        saving: true,
      },
      onCommitEdit: () => {
        commits += 1;
      },
    });

    // User clicks blank background while PATCH is still in flight
    fakeDoc.activeElement = bodyEl;
    fakeDoc.dispatch("pointerdown", { target: bodyEl });

    // Async save finishes and unmounts textarea -> must NOT steal focus back
    mounted2.unmount();
    await Promise.resolve();
    assert.equal(englishTarget2.focused, 0);
    assert.equal(fakeDoc.activeElement, bodyEl);

    // 4. Cross-row pencil button blur commits dirty draft instead of discarding it
    const seg2IdleTree = RowComponent({
      segment: segPending,
      showTranslation: true,
      variant: "live",
      editable: true,
      activeEdit: baseProps.activeEdit, // seg-1 is editing, NOT seg-2
      onStartEdit: () => {},
    });
    const seg2Pencil = collectElements(
      seg2IdleTree,
      (n) =>
        n.type === "button" &&
        String(n.props?.className ?? "").includes("segment-edit-trigger"),
    )[0];
    assert.ok(seg2Pencil);
    assert.equal(seg2Pencil.props["data-segment-edit-control"], undefined);

    const seg1ActiveTree = RowComponent({
      ...baseProps,
      onStartEdit: () => {},
    });
    const seg1Pencil = collectElements(
      seg1ActiveTree,
      (n) =>
        n.type === "button" &&
        String(n.props?.className ?? "").includes("segment-edit-trigger"),
    )[0];
    assert.ok(seg1Pencil);
    assert.equal(seg1Pencil.props["data-segment-edit-control"], "true");

    let blurCommits = 0;
    const textarea3 = new FakeHTMLElement();
    textarea3.article = article1;
    const mounted3 = mountInlineTextarea(
      {
        ...baseProps,
        onCommitEdit: () => {
          blurCommits += 1;
        },
      },
      textarea3,
    );

    // Blurring to seg-1's OWN pencil button skips commit
    const ownPencilDom = new FakeHTMLElement({
      "data-segment-edit-control": seg1Pencil.props["data-segment-edit-control"],
    });
    mounted3.textareaProps.onBlur({ relatedTarget: ownPencilDom });
    assert.equal(blurCommits, 0);

    // Blurring to seg-2's pencil button DOES commit seg-1's dirty draft
    const otherPencilDom = new FakeHTMLElement({
      "data-segment-edit-control": seg2Pencil.props["data-segment-edit-control"],
    });
    mounted3.textareaProps.onBlur({ relatedTarget: otherPencilDom });
    assert.equal(blurCommits, 1);

    mounted3.unmount();
  } finally {
    globalThis.document = prevDocument;
    globalThis.HTMLElement = prevHTMLElement;
  }
});

