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

const transcriptSearchSource = await readFile(
  new URL("../lib/transcript-search.ts", import.meta.url),
  "utf8",
);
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
const bilingualRowDataUrl = await compileTsxToDataUrl(
  "../components/bilingual-transcript-row.tsx",
  [
    ["@/lib/classroom-types", classroomTypesDataUrl],
    ["@/lib/transcript-search", transcriptSearchDataUrl],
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

