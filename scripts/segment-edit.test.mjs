import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { renderToStaticMarkup } from "react-dom/server";
import React from "react";
import ts from "typescript";

const reactUrl = import.meta.resolve("react");
const lucideUrl = import.meta.resolve("lucide-react");

async function compileTsToDataUrl(relativePath, extraReplacements = []) {
  let source = await readFile(new URL(relativePath, import.meta.url), "utf8");
  source = source.replace(/^"use client";\s*/m, "");
  source = source.replaceAll('"react"', JSON.stringify(reactUrl));
  source = source.replaceAll('"lucide-react"', JSON.stringify(lucideUrl));
  for (const [pattern, replacement] of extraReplacements) {
    source = source.replaceAll(pattern, replacement);
  }
  const isTsx = relativePath.endsWith(".tsx");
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

const classroomTypesUrl = await compileTsToDataUrl("../lib/classroom-types.ts");
const semanticUrl = await compileTsToDataUrl("../lib/semantic-translation.ts");
const summaryMarkdownUrl = await compileTsToDataUrl(
  "../lib/summary-markdown.ts",
);
const transcriptSearchUrl = await compileTsToDataUrl(
  "../lib/transcript-search.ts",
  [["@/lib/summary-markdown", summaryMarkdownUrl]],
);

const stubClientUrl =
  "data:text/javascript;base64," +
  Buffer.from("export async function api() { throw new Error('stub'); }").toString(
    "base64",
  );
const stubPrefsUrl =
  "data:text/javascript;base64," +
  Buffer.from("export function translationKeys() { return []; }").toString(
    "base64",
  );
const stubConfigUrl =
  "data:text/javascript;base64," +
  Buffer.from(
    "export function translationStageOptions() { return { thinking: false, thinkingControl: false }; }",
  ).toString("base64");

const segmentEditUrl = await compileTsToDataUrl("../lib/segment-edit.ts", [
  ['"./classroom-client"', JSON.stringify(stubClientUrl)],
  ['"./connection-preferences"', JSON.stringify(stubPrefsUrl)],
  ['"./translation-config"', JSON.stringify(stubConfigUrl)],
]);

const popoverStubUrl =
  "data:text/javascript;base64," +
  Buffer.from(
    `export function Popover({ children }) { return children; }
export function PopoverTrigger({ children }) { return children; }
export function PopoverContent() { return null; }
export function PopoverAnchor({ children }) { return children; }`,
  ).toString("base64");

const bilingualRowUrl = await compileTsToDataUrl(
  "../components/bilingual-transcript-row.tsx",
  [
    ["@/components/ui/popover", popoverStubUrl],
    ["@/lib/classroom-types", classroomTypesUrl],
    ["@/lib/transcript-search", transcriptSearchUrl],
    ["@/lib/segment-edit", segmentEditUrl],
  ],
);

const {
  applyLocalSegmentEdit,
  applyOptimisticSegmentEdit,
  applyTokenGuardedSegmentPatch,
  patchRowBookmark,
  patchRowSpeaker,
  patchSegmentRows,
  pruneSupersededPendingEntries,
  reconcileConflictSegment,
  resolveSegmentGroupTargetIds,
  revertOptimisticSegmentEdit,
  rollbackTokenGuardedSegmentPatch,
  snapshotConfirmedSegmentValues,
  buildRetranslateContext,
  resolveNextEditableTarget,
  hasActiveTextSelection,
  computeCaretOffsetFromClick,
} = await import(segmentEditUrl);
const { displaySegments } = await import(semanticUrl);
const { BilingualTranscriptRow } = await import(bilingualRowUrl);

test("applyLocalSegmentEdit normalizes grouped rows so displaySegments reproduces edited sentence without duplication", () => {
  const raw = [
    {
      id: "seg-a",
      offset_ms: 1000,
      english: "Gradient decent",
      chinese: "梯度下降",
      translation_group: ["seg-a", "seg-b"],
      refinementError: true,
    },
    {
      id: "seg-b",
      offset_ms: 2000,
      english: "minimizes the loss.",
      chinese: "",
      translation_group: [],
    },
    {
      id: "seg-c",
      offset_ms: 3000,
      english: "Next sentence.",
      chinese: "下一句。",
      translation_group: [],
    },
  ];

  const editedRaw = applyLocalSegmentEdit(
    raw,
    "seg-a",
    "Gradient descent minimizes the loss.",
    "梯度下降最小化损失函数。",
  );
  assert.equal(editedRaw[0].english, "Gradient descent minimizes the loss.");
  assert.equal(editedRaw[0].chinese, "梯度下降最小化损失函数。");
  assert.equal(editedRaw[0].refinementError, false);
  assert.equal(editedRaw[1].english, "");
  assert.equal(editedRaw[2].english, "Next sentence.");

  const displayed = displaySegments(editedRaw);
  assert.equal(displayed.length, 2);
  assert.equal(displayed[0].english, "Gradient descent minimizes the loss.");
  assert.equal(displayed[0].chinese, "梯度下降最小化损失函数。");
  assert.equal(displayed[1].english, "Next sentence.");
});

test("resolveNextEditableTarget navigates between English, Chinese, and adjacent editable rows", () => {
  const segments = [
    { id: "s1", offset_ms: 0, english: "One", chinese: "一" },
    { id: "s2", offset_ms: 1000, english: "Two", chinese: "二" },
    { id: "s3", offset_ms: 2000, english: "Three", chinese: "三" },
  ];

  // Forward with translation enabled
  assert.deepEqual(resolveNextEditableTarget(segments, "s1", "english", 1, true), {
    segmentId: "s1",
    field: "chinese",
  });
  assert.deepEqual(resolveNextEditableTarget(segments, "s1", "chinese", 1, true), {
    segmentId: "s2",
    field: "english",
  });
  // Skipping non-editable row (e.g. unpersisted s2)
  assert.deepEqual(
    resolveNextEditableTarget(
      segments,
      "s1",
      "chinese",
      1,
      true,
      (seg) => seg.id !== "s2",
    ),
    { segmentId: "s3", field: "english" },
  );
  // Boundary forward
  assert.equal(resolveNextEditableTarget(segments, "s3", "chinese", 1, true), null);

  // Backward with translation enabled
  assert.deepEqual(resolveNextEditableTarget(segments, "s2", "chinese", -1, true), {
    segmentId: "s2",
    field: "english",
  });
  assert.deepEqual(resolveNextEditableTarget(segments, "s2", "english", -1, true), {
    segmentId: "s1",
    field: "chinese",
  });
  // English-only mode
  assert.deepEqual(resolveNextEditableTarget(segments, "s1", "english", 1, false), {
    segmentId: "s2",
    field: "english",
  });
  assert.deepEqual(resolveNextEditableTarget(segments, "s2", "english", -1, false), {
    segmentId: "s1",
    field: "english",
  });
  // Boundary backward
  assert.equal(resolveNextEditableTarget(segments, "s1", "english", -1, true), null);
});

test("buildRetranslateContext separates translated context from untranslated lookback and enforces 11,000-char shared budget", () => {
  const segments = [
    { id: "s1", offset_ms: 0, english: "First", chinese: "第一" },
    { id: "s2", offset_ms: 1000, english: "Second", chinese: "第二" },
    { id: "s3", offset_ms: 2000, english: "Third", chinese: "" },
    { id: "s4", offset_ms: 3000, english: "Fourth", chinese: "第四" },
    { id: "s5", offset_ms: 4000, english: "Fifth", chinese: "第五" },
  ];
  const ctx = buildRetranslateContext(segments, "s5");
  assert.deepEqual(ctx.lookback, ["Third"]);
  assert.equal(ctx.context, "Second => 第二\nFourth => 第四");
  assert.doesNotMatch(ctx.context, /First/);
  assert.doesNotMatch(ctx.context, /Third/);

  // Three 4,500-character untranslated preceding segments stay within 11,000 chars.
  const longUntranslated = [
    { id: "u1", offset_ms: 0, english: "A".repeat(4500), chinese: "" },
    { id: "u2", offset_ms: 1000, english: "B".repeat(4500), chinese: "" },
    { id: "u3", offset_ms: 2000, english: "C".repeat(4500), chinese: "" },
    { id: "u4", offset_ms: 3000, english: "Target", chinese: "目标" },
  ];
  const longUntranslatedCtx = buildRetranslateContext(longUntranslated, "u4");
  assert.equal(longUntranslatedCtx.context, "");
  assert.deepEqual(longUntranslatedCtx.lookback, [
    "B".repeat(4500),
    "C".repeat(4500),
  ]);
  assert.ok(
    longUntranslatedCtx.context.length +
      JSON.stringify(longUntranslatedCtx.lookback).length <=
      11000,
  );

  // Three 4,500-character translated preceding segments stay within 11,000 chars and never enter lookback.
  const longTranslated = [
    { id: "t1", offset_ms: 0, english: "A".repeat(4500), chinese: "甲" },
    { id: "t2", offset_ms: 1000, english: "B".repeat(4500), chinese: "乙" },
    { id: "t3", offset_ms: 2000, english: "C".repeat(4500), chinese: "丙" },
    { id: "t4", offset_ms: 3000, english: "Target", chinese: "目标" },
  ];
  const longTranslatedCtx = buildRetranslateContext(longTranslated, "t4");
  assert.deepEqual(longTranslatedCtx.lookback, []);
  assert.equal(
    longTranslatedCtx.context,
    `${"B".repeat(4500)} => 乙\n${"C".repeat(4500)} => 丙`,
  );
  assert.ok(
    longTranslatedCtx.context.length +
      JSON.stringify(longTranslatedCtx.lookback).length <=
      11000,
  );

  // A single preceding segment exceeding 11,000 chars is skipped without overflowing,
  // while an earlier smaller segment within the 3-segment window still fits.
  const oversizedPreceding = [
    { id: "o1", offset_ms: 0, english: "Earlier short", chinese: "较早短句" },
    { id: "o2", offset_ms: 1000, english: "X".repeat(11500), chinese: "" },
    { id: "o3", offset_ms: 2000, english: "Target", chinese: "目标" },
  ];
  const oversizedCtx = buildRetranslateContext(oversizedPreceding, "o3");
  assert.deepEqual(oversizedCtx.lookback, []);
  assert.equal(oversizedCtx.context, "Earlier short => 较早短句");
  assert.ok(
    oversizedCtx.context.length +
      JSON.stringify(oversizedCtx.lookback).length <=
      11000,
  );

  // Glossary serialized size is subtracted from the shared 11,000-char budget.
  const largeGlossary = "T".repeat(1024);
  const glossarySegments = [
    { id: "g1", offset_ms: 0, english: "A".repeat(5200), chinese: "甲" },
    { id: "g2", offset_ms: 1000, english: "B".repeat(5200), chinese: "乙" },
    { id: "g3", offset_ms: 2000, english: "Target", chinese: "目标" },
  ];
  const withGlossaryCtx = buildRetranslateContext(
    glossarySegments,
    "g3",
    largeGlossary,
  );
  assert.equal(withGlossaryCtx.context, `${"B".repeat(5200)} => 乙`);
  assert.ok(
    withGlossaryCtx.context.length +
      JSON.stringify(withGlossaryCtx.lookback).length +
      JSON.stringify(largeGlossary).length <=
      11000,
  );
});

test("BilingualTranscriptRow renders inline editor, 409 refresh-and-retry banner, and re-translate action", () => {
  const segment = {
    id: "seg-1",
    offset_ms: 15000,
    english: "Backpropagation computes gradients.",
    chinese: "反向传播计算梯度。",
  };

  // Active English edit with 409 conflict
  const editingHtml = renderToStaticMarkup(
    React.createElement(BilingualTranscriptRow, {
      segment,
      showTranslation: true,
      variant: "archive",
      editable: true,
      activeEdit: {
        segmentId: "seg-1",
        field: "english",
        draft: "Backpropagation computes exact gradients.",
        initialCaretOffset: 10,
        originalEnglish: segment.english,
        originalChinese: segment.chinese,
        saving: false,
        error: {
          status: 409,
          message: "课堂转写已在其他窗口更新，请刷新后重试保存。",
        },
        pendingCommit: null,
      },
      onDraftChange: () => {},
      onCommitEdit: () => {},
      onCancelEdit: () => {},
      onRetryEdit: () => {},
    }),
  );
  assert.match(editingHtml, /<textarea /);
  assert.match(editingHtml, /aria-label="编辑英文原文"/);
  assert.match(editingHtml, /lang="en"/);
  assert.match(editingHtml, /Backpropagation computes exact gradients\./);
  assert.match(editingHtml, /role="alert"/);
  assert.match(editingHtml, /刷新并重试/);
  assert.match(editingHtml, /放弃更改/);

  // Post-edit re-translate prompt
  const retranslateHtml = renderToStaticMarkup(
    React.createElement(BilingualTranscriptRow, {
      segment,
      showTranslation: true,
      variant: "live",
      editable: true,
      retranslatePrompt: {
        segmentId: "seg-1",
        english: segment.english,
        running: false,
        error: null,
      },
      onRetranslate: () => {},
      onDismissRetranslate: () => {},
    }),
  );
  assert.match(retranslateHtml, /重新翻译此段/);
  assert.match(retranslateHtml, /aria-label="关闭重新翻译提示"/);

  // Active edit stays mounted with sync-blocked error + retry/discard actions even when editable=false
  const syncingBlockedHtml = renderToStaticMarkup(
    React.createElement(BilingualTranscriptRow, {
      segment,
      showTranslation: true,
      variant: "live",
      editable: false,
      activeEdit: {
        segmentId: "seg-1",
        field: "chinese",
        draft: "新的译文草稿。",
        initialCaretOffset: 7,
        originalEnglish: segment.english,
        originalChinese: segment.chinese,
        saving: false,
        error: {
          status: 409,
          message: "该片段正在同步，请稍候重试保存。",
        },
        pendingCommit: null,
      },
      onDraftChange: () => {},
      onCommitEdit: () => {},
      onCancelEdit: () => {},
      onRetryEdit: () => {},
    }),
  );
  assert.match(syncingBlockedHtml, /<textarea /);
  assert.match(syncingBlockedHtml, /该片段正在同步，请稍候重试保存。/);
  assert.match(syncingBlockedHtml, /刷新并重试/);
  assert.match(syncingBlockedHtml, /放弃更改/);
});

test("revertOptimisticSegmentEdit reverts only matching optimistic fields and cleared followers while preserving newer rows and intervening updates", () => {
  const initial = [
    {
      id: "seg-a",
      offset_ms: 1000,
      english: "Gradient decent",
      chinese: "梯度下降",
      translation_group: ["seg-a", "seg-b"],
      refinementError: true,
    },
    {
      id: "seg-b",
      offset_ms: 2000,
      english: "minimizes the loss.",
      chinese: "",
      translation_group: [],
    },
    {
      id: "seg-other",
      offset_ms: 3000,
      english: "Other sentence.",
      chinese: "",
      translation_group: [],
    },
  ];

  const { segments: optimistic, patch } = applyOptimisticSegmentEdit(
    initial,
    "cls-1",
    "seg-a",
    "Gradient descent minimizes the loss.",
    "梯度下降",
  );
  assert.ok(patch);
  assert.equal(optimistic[0].english, "Gradient descent minimizes the loss.");
  assert.equal(optimistic[1].english, "");

  // Simulate concurrent arrival of segment B via onFinal/polling AND an
  // intervening translation arriving on both seg-other and seg-a's Chinese.
  const withConcurrentUpdates = [
    { ...optimistic[0], chinese: "梯度下降（并发更新译文）" },
    optimistic[1],
    { ...optimistic[2], chinese: "另一句的新译文。" },
    {
      id: "seg-new",
      offset_ms: 4000,
      english: "Newly arrived segment B.",
      chinese: "新到达的片段 B。",
      translation_group: [],
    },
  ];

  // Cross-classroom rollback must be a no-op.
  const wrongClassroom = revertOptimisticSegmentEdit(
    withConcurrentUpdates,
    "cls-2",
    patch,
  );
  assert.equal(wrongClassroom, withConcurrentUpdates);

  // Same-classroom rollback reverts seg-a.english and cleared follower seg-b.english,
  // while preserving seg-a's intervening chinese update, seg-other's translation,
  // and the newly arrived seg-new.
  const reverted = revertOptimisticSegmentEdit(
    withConcurrentUpdates,
    "cls-1",
    patch,
  );
  assert.equal(reverted.length, 4);
  assert.equal(reverted[0].english, "Gradient decent");
  assert.equal(reverted[0].chinese, "梯度下降（并发更新译文）");
  assert.equal(reverted[1].english, "minimizes the loss.");
  assert.equal(reverted[2].chinese, "另一句的新译文。");
  assert.equal(reverted[3].id, "seg-new");
  assert.equal(reverted[3].english, "Newly arrived segment B.");

  // If another update already overwrote the optimistically edited field,
  // rollback must not clobber the newer value.
  const withOverwrittenAnchor = withConcurrentUpdates.map((row) =>
    row.id === "seg-a" ? { ...row, english: "Authoritative polled English." } : row,
  );
  const revertedAfterOverwrite = revertOptimisticSegmentEdit(
    withOverwrittenAnchor,
    "cls-1",
    patch,
  );
  assert.equal(revertedAfterOverwrite[0].english, "Authoritative polled English.");
  assert.equal(revertedAfterOverwrite[1].english, "minimizes the loss.");
});

async function createUseSegmentEditorHarness() {
  const hookStates = [];
  const hookRefs = [];
  const effectDeps = [];
  let stateIdx = 0;
  let refIdx = 0;
  let effectIdx = 0;
  let pendingEffects = [];

  const reactShimSource = `
    let _hooks;
    export function __setHooks(h) { _hooks = h; }
    export function useState(init) { return _hooks.useState(init); }
    export function useRef(init) { return _hooks.useRef(init); }
    export function useMemo(fn) { return fn(); }
    export function useCallback(fn) { return fn; }
    export function useEffect(fn, deps) { _hooks.useEffect(fn, deps); }
  `;
  const reactShimUrl =
    "data:text/javascript;base64," +
    Buffer.from(reactShimSource).toString("base64");

  const clientShimSource = `
    let _handler = async () => { throw new Error("unexpected api call"); };
    export function __setApiHandler(fn) { _handler = fn; }
    export function api(path, init) { return _handler(path, init); }
    export function toRecoveryError(err, fallback = "error") {
      if (err && typeof err === "object" && "message" in err) {
        return {
          message: String(err.message),
          ...(typeof err.status === "number" ? { status: err.status } : {}),
        };
      }
      return { message: fallback };
    }
  `;
  const clientShimUrl =
    "data:text/javascript;base64," +
    Buffer.from(clientShimSource).toString("base64");

  const wiredSegmentEditUrl = await compileTsToDataUrl("../lib/segment-edit.ts", [
    ['"./classroom-client"', JSON.stringify(clientShimUrl)],
    ['"./connection-preferences"', JSON.stringify(stubPrefsUrl)],
    ['"./translation-config"', JSON.stringify(stubConfigUrl)],
  ]);

  const useSegmentEditorUrl = await compileTsToDataUrl(
    "../hooks/use-segment-editor.ts",
    [
      [JSON.stringify(reactUrl), JSON.stringify(reactShimUrl)],
      ["@/lib/classroom-client", clientShimUrl],
      ["@/lib/classroom-types", classroomTypesUrl],
      ["@/lib/segment-edit", wiredSegmentEditUrl],
    ],
  );

  const reactShim = await import(reactShimUrl);
  const clientShim = await import(clientShimUrl);
  const { requestSegmentRetranslation, SEGMENT_CHINESE_MAX_LENGTH } =
    await import(wiredSegmentEditUrl);
  const { useSegmentEditor: runSegmentEditor } = await import(
    useSegmentEditorUrl,
  );

  let stateDirty = false;
  reactShim.__setHooks({
    useState(init) {
      const i = stateIdx++;
      if (!(i in hookStates)) {
        hookStates[i] = typeof init === "function" ? init() : init;
      }
      const setState = (next) => {
        const value =
          typeof next === "function" ? next(hookStates[i]) : next;
        if (!Object.is(hookStates[i], value)) {
          hookStates[i] = value;
          stateDirty = true;
        }
      };
      return [hookStates[i], setState];
    },
    useRef(init) {
      const i = refIdx++;
      if (!(i in hookRefs)) {
        hookRefs[i] = { current: init };
      }
      return hookRefs[i];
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
        pendingEffects.push(fn);
      }
    },
  });

  function render(options) {
    let controller;
    for (let pass = 0; pass < 4; pass++) {
      stateIdx = 0;
      refIdx = 0;
      effectIdx = 0;
      pendingEffects = [];
      stateDirty = false;
      controller = runSegmentEditor(options);
      for (const fn of pendingEffects) {
        fn();
      }
      if (!stateDirty) break;
    }
    return controller;
  }

  return {
    render,
    setApiHandler: clientShim.__setApiHandler,
    requestSegmentRetranslation,
    SEGMENT_CHINESE_MAX_LENGTH,
  };
}

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test("useSegmentEditor delayed 409 rejection reverts only optimistic fields/followers and preserves concurrent segment B and translations", async () => {
  const { render, setApiHandler } = await createUseSegmentEditorHarness();
  const patchDeferred = createDeferred();
  setApiHandler(async (path, init) => {
    assert.match(path, /\/api\/classrooms\/cls-1\/segments\/seg-a$/);
    assert.equal(init.method, "PATCH");
    return patchDeferred.promise;
  });

  let activeClassroomId = "cls-1";
  let rawSegments = [
    {
      id: "seg-a",
      offset_ms: 1000,
      english: "Gradient decent",
      chinese: "梯度下降",
      translation_group: ["seg-a", "seg-b"],
    },
    {
      id: "seg-b",
      offset_ms: 2000,
      english: "minimizes the loss.",
      chinese: "",
      translation_group: [],
    },
    {
      id: "seg-other",
      offset_ms: 3000,
      english: "Other line.",
      chinese: "",
      translation_group: [],
    },
  ];

  const baseOptions = () => ({
    classroomId: activeClassroomId,
    visibleSegments: displaySegments(rawSegments),
    showTranslation: true,
    enabled: true,
    settings: {
      deepseekKey: "",
      translationKeys: [],
      translationModel: "",
      translationUrl: "",
      translationProtocol: "openai",
      translationThinking: false,
      translationThinkingControl: false,
    },
    onApplyOptimistic: (classroomId, anchorId, english, chinese, clearedIds) => {
      let patch = null;
      const applied = applyOptimisticSegmentEdit(
        rawSegments,
        classroomId,
        anchorId,
        english,
        chinese,
        clearedIds,
      );
      patch = applied.patch;
      rawSegments = applied.segments;
      return () => {
        if (activeClassroomId !== classroomId || !patch) return;
        rawSegments = revertOptimisticSegmentEdit(
          rawSegments,
          activeClassroomId,
          patch,
        );
      };
    },
    onCommitSuccess: () => {},
    onRefreshOnConflict: async () => null,
  });

  let editor = render(baseOptions());
  const visibleA = displaySegments(rawSegments)[0];
  editor.startEdit(visibleA, "english", visibleA.english.length);
  editor = render(baseOptions());
  editor.updateDraft("Gradient descent minimizes the loss.");
  editor = render(baseOptions());
  assert.equal(editor.hasActiveEdit(), true);

  // Hold the PATCH in flight.
  const commitPromise = editor.commitEdit();

  // Optimistic edit applied: anchor updated, follower cleared.
  assert.equal(rawSegments[0].english, "Gradient descent minimizes the loss.");
  assert.equal(rawSegments[1].english, "");

  // While PATCH is pending, segment B arrives via onFinal/polling and
  // seg-other receives an intervening translation.
  rawSegments = [
    ...rawSegments.map((row) =>
      row.id === "seg-other" ? { ...row, chinese: "另一行的译文。" } : row,
    ),
    {
      id: "seg-new-b",
      offset_ms: 4000,
      english: "Segment B arrived concurrently.",
      chinese: "并发到达的片段 B。",
      translation_group: [],
    },
  ];

  // Now reject the held PATCH with 409.
  patchDeferred.reject({
    status: 409,
    message: "课堂转写已在其他窗口更新，请刷新后重试保存。",
  });
  const ok = await commitPromise;
  assert.equal(ok, false);

  editor = render(baseOptions());
  // Anchor & cleared follower reverted cleanly.
  assert.equal(rawSegments[0].english, "Gradient decent");
  assert.equal(rawSegments[1].english, "minimizes the loss.");
  // Concurrent segment B and intervening translation preserved!
  assert.equal(rawSegments.length, 4);
  assert.equal(rawSegments[2].chinese, "另一行的译文。");
  assert.equal(rawSegments[3].id, "seg-new-b");
  assert.equal(rawSegments[3].english, "Segment B arrived concurrently.");
  assert.equal(rawSegments[3].chinese, "并发到达的片段 B。");
  // User's draft and 409 conflict banner preserved for retry.
  assert.equal(editor.activeEdit?.error?.status, 409);
  assert.equal(
    editor.activeEdit?.draft,
    "Gradient descent minimizes the loss.",
  );
  assert.equal(editor.hasActiveEdit(), true);
});

test("useSegmentEditor delayed rejection after classroom switch skips rollback and never restores previous classroom data", async () => {
  const { render, setApiHandler } = await createUseSegmentEditorHarness();
  const patchDeferred = createDeferred();
  setApiHandler(async () => patchDeferred.promise);

  const classroom1Segments = [
    {
      id: "seg-a",
      offset_ms: 1000,
      english: "Classroom 1 original.",
      chinese: "课堂1原文。",
      translation_group: [],
    },
  ];
  const classroom2Segments = [
    {
      id: "seg-2",
      offset_ms: 500,
      english: "Classroom 2 data.",
      chinese: "课堂2数据。",
      translation_group: [],
    },
  ];

  let activeClassroomId = "cls-1";
  let rawSegments = classroom1Segments.slice();
  let rollbackCalls = 0;

  const baseOptions = () => ({
    classroomId: activeClassroomId,
    visibleSegments: displaySegments(rawSegments),
    showTranslation: true,
    enabled: true,
    settings: {
      deepseekKey: "",
      translationKeys: [],
      translationModel: "",
      translationUrl: "",
      translationProtocol: "openai",
      translationThinking: false,
      translationThinkingControl: false,
    },
    onApplyOptimistic: (classroomId, anchorId, english, chinese, clearedIds) => {
      const applied = applyOptimisticSegmentEdit(
        rawSegments,
        classroomId,
        anchorId,
        english,
        chinese,
        clearedIds,
      );
      rawSegments = applied.segments;
      return () => {
        rollbackCalls += 1;
        if (activeClassroomId !== classroomId || !applied.patch) return;
        rawSegments = revertOptimisticSegmentEdit(
          rawSegments,
          activeClassroomId,
          applied.patch,
        );
      };
    },
    onCommitSuccess: () => {},
    onRefreshOnConflict: async () => null,
  });

  let editor = render(baseOptions());
  editor.startEdit(rawSegments[0], "english", 0);
  editor = render(baseOptions());
  editor.updateDraft("Classroom 1 edited.");
  editor = render(baseOptions());

  const commitPromise = editor.commitEdit();
  assert.equal(rawSegments[0].english, "Classroom 1 edited.");

  // Switch to classroom 2 before the PATCH settles.
  activeClassroomId = "cls-2";
  rawSegments = classroom2Segments.slice();
  editor = render(baseOptions());
  assert.equal(editor.activeEdit, null);

  // Late 409 rejection arrives for classroom 1.
  patchDeferred.reject({ status: 409, message: "stale conflict" });
  const ok = await commitPromise;
  assert.equal(ok, false);

  editor = render(baseOptions());
  // useSegmentEditor checked classroomId BEFORE calling rollback().
  assert.equal(rollbackCalls, 0);
  // Classroom 2 segments are completely intact and no stale error leaked.
  assert.deepEqual(rawSegments, classroom2Segments);
  assert.equal(editor.activeEdit, null);
});

test("useSegmentEditor delayed rejection after round-trip switch (cls-1 -> cls-2 -> cls-1) skips stale rollback", async () => {
  const { render, setApiHandler } = await createUseSegmentEditorHarness();
  const patchDeferred = createDeferred();
  setApiHandler(async () => patchDeferred.promise);

  let activeClassroomId = "cls-1";
  let rawSegments = [
    {
      id: "seg-a",
      offset_ms: 1000,
      english: "Initial text.",
      chinese: "初始译文。",
      translation_group: [],
    },
  ];
  let rollbackCalls = 0;

  const baseOptions = () => ({
    classroomId: activeClassroomId,
    visibleSegments: displaySegments(rawSegments),
    showTranslation: true,
    enabled: true,
    settings: {
      deepseekKey: "",
      translationKeys: [],
      translationModel: "",
      translationUrl: "",
      translationProtocol: "openai",
      translationThinking: false,
      translationThinkingControl: false,
    },
    onApplyOptimistic: (classroomId, anchorId, english, chinese, clearedIds) => {
      const applied = applyOptimisticSegmentEdit(
        rawSegments,
        classroomId,
        anchorId,
        english,
        chinese,
        clearedIds,
      );
      rawSegments = applied.segments;
      return () => {
        rollbackCalls += 1;
        rawSegments = revertOptimisticSegmentEdit(
          rawSegments,
          activeClassroomId,
          applied.patch,
        );
      };
    },
    onCommitSuccess: () => {},
    onRefreshOnConflict: async () => null,
  });

  let editor = render(baseOptions());
  editor.startEdit(rawSegments[0], "english", 0);
  editor = render(baseOptions());
  editor.updateDraft("Edited in first visit.");
  editor = render(baseOptions());

  const commitPromise = editor.commitEdit();

  // Navigate away to cls-2, then return to cls-1 with freshly loaded state.
  activeClassroomId = "cls-2";
  rawSegments = [];
  render(baseOptions());

  activeClassroomId = "cls-1";
  rawSegments = [
    {
      id: "seg-a",
      offset_ms: 1000,
      english: "Edited in first visit.",
      chinese: "重新加载后的译文。",
      translation_group: [],
    },
  ];
  editor = render(baseOptions());

  patchDeferred.reject({ status: 409, message: "late conflict" });
  const ok = await commitPromise;
  assert.equal(ok, false);

  editor = render(baseOptions());
  assert.equal(rollbackCalls, 0);
  assert.equal(rawSegments[0].english, "Edited in first visit.");
  assert.equal(editor.activeEdit, null);
});

test("useSegmentEditor delayed rejection during triggerRetranslate after classroom switch skips rollback", async () => {
  const { render, setApiHandler } = await createUseSegmentEditorHarness();
  const retranslatePatchDeferred = createDeferred();
  setApiHandler(async (path, init) => {
    if (path === "/api/translate") {
      return { translation: "新翻译结果。" };
    }
    if (init.method === "PATCH") {
      const body = JSON.parse(init.body);
      if (body.chinese === "新翻译结果。") {
        return retranslatePatchDeferred.promise;
      }
      return {
        segment: {
          id: "seg-a",
          offset_ms: 1000,
          english: body.english,
          chinese: body.chinese,
        },
        cleared_segment_ids: [],
        segments_revision: 3,
      };
    }
    throw new Error(`unexpected request: ${path}`);
  });

  const classroom2Segments = [
    {
      id: "seg-2",
      offset_ms: 500,
      english: "Classroom 2 untouched.",
      chinese: "课堂2不受影响。",
      translation_group: [],
    },
  ];

  let activeClassroomId = "cls-1";
  let rawSegments = [
    {
      id: "seg-a",
      offset_ms: 1000,
      english: "Old English.",
      chinese: "旧中文。",
      translation_group: [],
    },
  ];
  let rollbackCalls = 0;

  const baseOptions = () => ({
    classroomId: activeClassroomId,
    visibleSegments: displaySegments(rawSegments),
    showTranslation: true,
    enabled: true,
    settings: {
      deepseekKey: "",
      translationKeys: [],
      translationModel: "",
      translationUrl: "",
      translationProtocol: "openai",
      translationThinking: false,
      translationThinkingControl: false,
    },
    onApplyOptimistic: (classroomId, anchorId, english, chinese, clearedIds) => {
      const applied = applyOptimisticSegmentEdit(
        rawSegments,
        classroomId,
        anchorId,
        english,
        chinese,
        clearedIds,
      );
      rawSegments = applied.segments;
      return () => {
        rollbackCalls += 1;
        if (activeClassroomId !== classroomId || !applied.patch) return;
        rawSegments = revertOptimisticSegmentEdit(
          rawSegments,
          activeClassroomId,
          applied.patch,
        );
      };
    },
    onCommitSuccess: (classroomId, result) => {
      if (activeClassroomId !== classroomId) return;
      rawSegments = applyLocalSegmentEdit(
        rawSegments,
        result.segment.id,
        result.segment.english,
        result.segment.chinese,
        result.cleared_segment_ids,
      );
    },
    onRefreshOnConflict: async () => null,
  });

  let editor = render(baseOptions());
  editor.startEdit(rawSegments[0], "english", 0);
  editor = render(baseOptions());
  editor.updateDraft("New English.");
  editor = render(baseOptions());
  const saved = await editor.commitEdit();
  assert.equal(saved, true);

  editor = render(baseOptions());
  assert.equal(editor.retranslatePrompt?.segmentId, "seg-a");

  const retranslatePromise = editor.triggerRetranslate();
  // Let /api/translate resolve and reach the held PATCH.
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(rawSegments[0].chinese, "新翻译结果。");

  // Switch classroom before the re-translate PATCH settles.
  activeClassroomId = "cls-2";
  rawSegments = classroom2Segments.slice();
  editor = render(baseOptions());
  assert.equal(editor.retranslatePrompt, null);

  retranslatePatchDeferred.reject({ status: 409, message: "stale conflict" });
  await retranslatePromise;

  editor = render(baseOptions());
  assert.equal(rollbackCalls, 0);
  assert.deepEqual(rawSegments, classroom2Segments);
  assert.equal(editor.retranslatePrompt, null);
});

test("requestSegmentRetranslation rejects fidelity-failed, empty, and oversized responses while accepting passing drafts", async () => {
  const { setApiHandler, requestSegmentRetranslation, SEGMENT_CHINESE_MAX_LENGTH } =
    await createUseSegmentEditorHarness();
  const baseParams = {
    classroomId: "cls-1",
    text: "Do not skip validation.",
    segments: [
      { id: "seg-edit-1", offset_ms: 1000, english: "Do not skip validation.", chinese: "不要跳过校验。" },
    ],
    segmentId: "seg-edit-1",
    settings: {
      deepseekKey: "",
      translationKeys: [],
      translationModel: "",
      translationUrl: "",
      translationProtocol: "openai",
      translationThinking: false,
      translationThinkingControl: false,
    },
  };

  // fidelityPassed: false throws with clear Chinese message.
  setApiHandler(async () => ({
    translation: "跳过校验。",
    fidelityPassed: false,
    fidelityIssues: [
      { code: "negation_polarity_loss", detail: "Missing negation" },
    ],
  }));
  await assert.rejects(
    () => requestSegmentRetranslation(baseParams),
    /忠实度校验/,
  );

  // Empty / whitespace-only translation throws.
  setApiHandler(async () => ({ translation: "   " }));
  await assert.rejects(
    () => requestSegmentRetranslation(baseParams),
    /为空或过长/,
  );

  // Translation exceeding SEGMENT_CHINESE_MAX_LENGTH throws.
  setApiHandler(async () => ({
    translation: "译".repeat(SEGMENT_CHINESE_MAX_LENGTH + 1),
  }));
  await assert.rejects(
    () => requestSegmentRetranslation(baseParams),
    /为空或过长/,
  );

  // Passing response with omitted fidelityPassed returns the translation.
  setApiHandler(async () => ({ translation: "不要跳过校验。" }));
  const okTranslation = await requestSegmentRetranslation(baseParams);
  assert.equal(okTranslation, "不要跳过校验。");
});

test("useSegmentEditor triggerRetranslate rejects fidelityPassed: false without optimistic update or PATCH and populates retranslatePrompt.error", async () => {
  const { render, setApiHandler } = await createUseSegmentEditorHarness();
  let patchCalls = 0;
  let optimisticCalls = 0;
  setApiHandler(async (path, init) => {
    if (path === "/api/translate") {
      return {
        translation: "跳过校验。",
        fidelityPassed: false,
        fidelityIssues: [
          { code: "negation_polarity_loss", detail: "Missing negation" },
        ],
      };
    }
    if (init.method === "PATCH") {
      const body = JSON.parse(init.body);
      patchCalls += 1;
      return {
        segment: {
          id: "seg-edit-1",
          offset_ms: 1000,
          english: body.english,
          chinese: body.chinese,
        },
        cleared_segment_ids: [],
        segments_revision: 3,
      };
    }
    throw new Error(`unexpected request: ${path}`);
  });

  let rawSegments = [
    {
      id: "seg-edit-1",
      offset_ms: 1000,
      english: "Skip validation.",
      chinese: "旧的正确译文。",
      translation_group: [],
    },
  ];

  const baseOptions = () => ({
    classroomId: "cls-1",
    visibleSegments: displaySegments(rawSegments),
    showTranslation: true,
    enabled: true,
    settings: {
      deepseekKey: "",
      translationKeys: [],
      translationModel: "",
      translationUrl: "",
      translationProtocol: "openai",
      translationThinking: false,
      translationThinkingControl: false,
    },
    onApplyOptimistic: (classroomId, anchorId, english, chinese, clearedIds) => {
      optimisticCalls += 1;
      const applied = applyOptimisticSegmentEdit(
        rawSegments,
        classroomId,
        anchorId,
        english,
        chinese,
        clearedIds,
      );
      rawSegments = applied.segments;
      return () => {
        if (!applied.patch) return;
        rawSegments = revertOptimisticSegmentEdit(
          rawSegments,
          classroomId,
          applied.patch,
        );
      };
    },
    onCommitSuccess: (classroomId, result) => {
      rawSegments = applyLocalSegmentEdit(
        rawSegments,
        result.segment.id,
        result.segment.english,
        result.segment.chinese,
        result.cleared_segment_ids,
      );
    },
    onRefreshOnConflict: async () => null,
  });

  let editor = render(baseOptions());
  editor.startEdit(rawSegments[0], "english", 0);
  editor = render(baseOptions());
  editor.updateDraft("Do not skip validation.");
  editor = render(baseOptions());
  const saved = await editor.commitEdit();
  assert.equal(saved, true);

  editor = render(baseOptions());
  assert.equal(editor.retranslatePrompt?.segmentId, "seg-edit-1");
  const patchCallsAfterEdit = patchCalls;
  const optimisticCallsAfterEdit = optimisticCalls;

  await editor.triggerRetranslate();
  editor = render(baseOptions());

  // Fidelity-failed re-translation must not apply optimistically or PATCH D1.
  assert.equal(optimisticCalls, optimisticCallsAfterEdit);
  assert.equal(patchCalls, patchCallsAfterEdit);
  assert.equal(rawSegments[0].chinese, "旧的正确译文。");
  assert.equal(editor.retranslatePrompt?.running, false);
  assert.match(editor.retranslatePrompt?.error?.message ?? "", /忠实度校验/);
});

test("useSegmentEditor commitEdit blocks PATCH when enabled becomes false or segment is locked by active refinement window, while allowing non-overlapping edits", async () => {
  const { render, setApiHandler } = await createUseSegmentEditorHarness();
  let patchCalls = 0;
  let optimisticCalls = 0;

  setApiHandler(async (path, init) => {
    if (String(path).includes("/segments/") && init?.method === "PATCH") {
      patchCalls += 1;
      const body = JSON.parse(init.body);
      const segId = String(path).split("/").at(-1);
      return {
        segment: {
          id: segId,
          offset_ms: segId === "seg-old" ? 1000 : 2000,
          english: body.english,
          chinese: body.chinese,
          translation_group: [],
        },
        segments_revision: 3,
        cleared_segment_ids: [],
      };
    }
    throw new Error(`Unexpected request: ${path}`);
  });

  let rawSegments = [
    {
      id: "seg-old",
      offset_ms: 1000,
      english: "Older sentence.",
      chinese: "旧句子。",
      translation_group: [],
    },
    {
      id: "seg-recent",
      offset_ms: 2000,
      english: "Classical recent sentence.",
      chinese: "经典最近句子。",
      translation_group: [],
    },
  ];
  let enabled = true;
  let refiningIds = new Set();

  const makeOptions = () => ({
    classroomId: "cls-lock",
    visibleSegments: displaySegments(rawSegments),
    showTranslation: true,
    enabled,
    canEditSegment: (seg) => !refiningIds.has(seg.id),
    settings: {
      deepseekKey: "",
      translationKeys: [],
      translationModel: "",
      translationUrl: "",
      translationProtocol: "openai",
      translationThinking: false,
      translationThinkingControl: false,
    },
    onApplyOptimistic: (classroomId, anchorId, english, chinese, clearedIds) => {
      optimisticCalls += 1;
      const applied = applyOptimisticSegmentEdit(
        rawSegments,
        classroomId,
        anchorId,
        english,
        chinese,
        clearedIds,
      );
      rawSegments = applied.segments;
      return () => {
        if (!applied.patch) return;
        rawSegments = revertOptimisticSegmentEdit(
          rawSegments,
          classroomId,
          applied.patch,
        );
      };
    },
    onCommitSuccess: (_classroomId, result) => {
      rawSegments = applyLocalSegmentEdit(
        rawSegments,
        result.segment.id,
        result.segment.english,
        result.segment.chinese,
        result.cleared_segment_ids,
      );
    },
    onRefreshOnConflict: async () => null,
  });

  // 1. Open edit on seg-recent while unlocked, then lock seg-recent via refiningIds
  let editor = render(makeOptions());
  editor.startEdit(rawSegments[1], "english", 0);
  editor = render(makeOptions());
  editor.updateDraft("Quantum recent sentence.");
  refiningIds = new Set(["seg-recent"]);
  editor = render(makeOptions());

  const blockedByWindow = await editor.commitEdit();
  editor = render(makeOptions());
  assert.equal(blockedByWindow, false);
  assert.equal(patchCalls, 0);
  assert.equal(optimisticCalls, 0);
  assert.equal(editor.activeEdit?.draft, "Quantum recent sentence.");
  assert.ok(editor.activeEdit?.error?.message);

  // 2. While seg-recent is still locked by refinement, editing non-overlapping seg-old succeeds
  editor.cancelEdit();
  editor = render(makeOptions());
  editor.startEdit(rawSegments[0], "english", 0);
  editor = render(makeOptions());
  editor.updateDraft("Updated older sentence.");
  editor = render(makeOptions());
  const nonOverlapSaved = await editor.commitEdit();
  editor = render(makeOptions());
  assert.equal(nonOverlapSaved, true);
  assert.equal(patchCalls, 1);
  assert.equal(rawSegments[0].english, "Updated older sentence.");

  // 3. Global enabled=false also blocks commitEdit without submitting PATCH
  editor.startEdit(rawSegments[0], "english", 0);
  editor = render(makeOptions());
  editor.updateDraft("Blocked when globally disabled.");
  enabled = false;
  editor = render(makeOptions());
  const blockedByEnabled = await editor.commitEdit();
  editor = render(makeOptions());
  assert.equal(blockedByEnabled, false);
  assert.equal(patchCalls, 1);
  assert.equal(editor.activeEdit?.draft, "Blocked when globally disabled.");
  assert.ok(editor.activeEdit?.error?.message);
});

test("FastTranslator.invalidate suppresses delayed draft resolution, delayed draft error, and allows subsequent re-translation", async () => {
  const retryAfterUrl = await compileTsToDataUrl("../lib/retry-after.ts");
  const fastTranslationUrl = await compileTsToDataUrl(
    "../lib/fast-translation.ts",
    [
      ['"./retry-after"', JSON.stringify(retryAfterUrl)],
      ['"./semantic-translation"', JSON.stringify(semanticUrl)],
    ],
  );
  const { FastTranslator } = await import(fastTranslationUrl);

  const d1 = createDeferred();
  const d2 = createDeferred();
  const d3 = createDeferred();
  const queues = new Map([
    ["s1", [d1, d3]],
    ["s2", [d2]],
  ]);
  const drafts = [];
  const errors = [];
  let latestPending = { drafts: 0, polishing: false };
  const rows = [
    { id: "s1", offset_ms: 0, english: "First sentence.", chinese: "" },
    { id: "s2", offset_ms: 1000, english: "Second sentence.", chinese: "" },
  ];

  const translator = new FastTranslator(
    {
      concurrency: () => 2,
      snapshot: () => rows,
      translate: async (fragment) => {
        const next = queues.get(fragment.id)?.shift();
        assert.ok(next, `unexpected translate call for ${fragment.id}`);
        return next.promise;
      },
      refine: async () => [],
      onDraft: (fragment, translation) => {
        drafts.push({ id: fragment.id, translation });
      },
      onRefined: async () => true,
      onPending: (count, polishing) => {
        latestPending = { drafts: count, polishing };
      },
      onError: (message, ids, stage) => {
        errors.push({ message, ids, stage });
      },
    },
    { debounce: 50, maxWait: 200 },
  );

  try {
    translator.append({ id: "s1", text: "First sentence." });
    translator.append({ id: "s2", text: "Second sentence." });
    assert.equal(latestPending.drafts, 2);

    // Invalidate both segments while their translations are in flight.
    const cancelled = translator.invalidate(["s1", "s2", "non-existent"]);
    assert.deepEqual(cancelled, ["s1", "s2"]);
    assert.equal(latestPending.drafts, 0);
    assert.equal(translator.has("s1"), false);
    assert.equal(translator.has("s2"), false);
    assert.deepEqual(translator.invalidate(["s1"]), []);

    // Delayed draft resolution for s1 and delayed error for s2 must both be ignored.
    d1.resolve("旧翻译");
    d2.reject(new Error("network failed"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(drafts, []);
    assert.deepEqual(errors, []);

    // A later explicit append for s1 (e.g. user clicked retry translation) still works.
    translator.append({ id: "s1", text: "First sentence." });
    d3.resolve("新的重译");
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(drafts, [{ id: "s1", translation: "新的重译" }]);
  } finally {
    translator.dispose();
  }
});

test("requestSegmentRetranslation forwards trimmed customVocabulary as glossary and omits whitespace-only values", async () => {
  const captured = [];
  const captureClientUrl =
    "data:text/javascript;base64," +
    Buffer.from(
      `export async function api(path, init) {
         globalThis.__capturedRetranslateCalls.push({ path, init, body: JSON.parse(init.body) });
         return { translation: "反向传播计算梯度。" };
       }`,
    ).toString("base64");
  const captureSegmentEditUrl = await compileTsToDataUrl("../lib/segment-edit.ts", [
    ['"./classroom-client"', JSON.stringify(captureClientUrl)],
    ['"./connection-preferences"', JSON.stringify(stubPrefsUrl)],
    ['"./translation-config"', JSON.stringify(stubConfigUrl)],
  ]);
  const { requestSegmentRetranslation } = await import(captureSegmentEditUrl);

  const segments = [
    { id: "s1", offset_ms: 0, english: "First sentence.", chinese: "第一句。" },
    { id: "s2", offset_ms: 1000, english: "Backpropagation computes gradients.", chinese: "" },
  ];
  const baseSettings = {
    deepseekKey: "",
    translationKeys: [],
    translationModel: "deepseek-chat",
    translationUrl: "https://api.deepseek.com",
    translationProtocol: "deepseek",
    translationThinking: false,
    translationThinkingControl: false,
  };

  globalThis.__capturedRetranslateCalls = captured;
  try {
    await requestSegmentRetranslation({
      classroomId: "cls-1",
      text: "Backpropagation computes gradients.",
      segments,
      segmentId: "s2",
      settings: {
        ...baseSettings,
        customVocabulary: "  backpropagation = 反向传播  ",
      },
    });
    assert.equal(captured.length, 1);
    assert.equal(captured[0].path, "/api/translate");
    assert.equal(captured[0].body.glossary, "backpropagation = 反向传播");

    await requestSegmentRetranslation({
      classroomId: "cls-1",
      text: "Backpropagation computes gradients.",
      segments,
      segmentId: "s2",
      settings: {
        ...baseSettings,
        customVocabulary: "   \n\t  ",
      },
    });
    assert.equal(captured.length, 2);
    assert.equal(captured[1].path, "/api/translate");
    assert.equal("glossary" in captured[1].body, false);
  } finally {
    delete globalThis.__capturedRetranslateCalls;
  }
});

test("useSegmentEditor triggerRetranslate carries customVocabulary through settings and omits whitespace-only glossary", async () => {
  const { render, setApiHandler } = await createUseSegmentEditorHarness();
  const translateBodies = [];
  setApiHandler(async (path, init) => {
    const body = JSON.parse(init.body);
    if (path === "/api/translate") {
      translateBodies.push(body);
      return { translation: "反向传播计算梯度。" };
    }
    if (init.method === "PATCH") {
      return {
        segment: {
          id: "seg-a",
          offset_ms: 1000,
          english: body.english,
          chinese: body.chinese,
        },
        cleared_segment_ids: [],
        segments_revision: 3,
      };
    }
    throw new Error(`unexpected request: ${path}`);
  });

  let rawSegments = [
    {
      id: "seg-a",
      offset_ms: 1000,
      english: "Old English.",
      chinese: "旧中文。",
      translation_group: [],
    },
  ];
  let customVocabulary = "  backpropagation = 反向传播  ";

  const makeOptions = () => ({
    classroomId: "cls-1",
    visibleSegments: displaySegments(rawSegments),
    showTranslation: true,
    enabled: true,
    settings: {
      deepseekKey: "",
      translationKeys: [],
      translationModel: "deepseek-chat",
      translationUrl: "https://api.deepseek.com",
      translationProtocol: "deepseek",
      translationThinking: false,
      translationThinkingControl: false,
      customVocabulary,
    },
    onApplyOptimistic: (classroomId, anchorId, english, chinese, clearedIds) => {
      const applied = applyOptimisticSegmentEdit(
        rawSegments,
        classroomId,
        anchorId,
        english,
        chinese,
        clearedIds,
      );
      rawSegments = applied.segments;
      return () => {};
    },
    onCommitSuccess: (_classroomId, result) => {
      rawSegments = applyLocalSegmentEdit(
        rawSegments,
        result.segment.id,
        result.segment.english,
        result.segment.chinese,
        result.cleared_segment_ids,
      );
    },
    onRefreshOnConflict: async () => null,
  });

  let editor = render(makeOptions());
  editor.startEdit(rawSegments[0], "english", 0);
  editor = render(makeOptions());
  editor.updateDraft("Backpropagation computes gradients.");
  editor = render(makeOptions());
  assert.equal(await editor.commitEdit(), true);
  editor = render(makeOptions());
  assert.equal(editor.retranslatePrompt?.segmentId, "seg-a");

  await editor.triggerRetranslate();
  assert.equal(translateBodies.length, 1);
  assert.equal(translateBodies[0].glossary, "backpropagation = 反向传播");

  customVocabulary = "   \n  ";
  editor = render(makeOptions());
  editor.startEdit(rawSegments[0], "english", 0);
  editor = render(makeOptions());
  editor.updateDraft("Backpropagation computes exact gradients.");
  editor = render(makeOptions());
  assert.equal(await editor.commitEdit(), true);
  editor = render(makeOptions());
  assert.equal(editor.retranslatePrompt?.segmentId, "seg-a");

  await editor.triggerRetranslate();
  assert.equal(translateBodies.length, 2);
  assert.equal("glossary" in translateBodies[1], false);
});

test("app/page.tsx applies active-edit guard to importing into a new classroom", async () => {
  const pageSource = await readFile(
    new URL("../app/page.tsx", import.meta.url),
    "utf8",
  );
  assert.match(pageSource, /const activeSegmentEdit = Boolean\(segmentEditor\.activeEdit\);/);
  assert.match(pageSource, /activeSegmentEdit\s*\?\s*segmentEditGuardMessage/);
  assert.match(pageSource, /canCreateNew=\{!locked && !activeSegmentEdit\}/);
  assert.match(
    pageSource,
    /params\.destination === "new" \|\|\s*!c\.current \|\|\s*c\.demo \|\|\s*!canAppendImportToCurrent\)\s*&&\s*hasActiveEdit\(\)/,
  );
});

function withGlobals(overrides, fn) {
  const previous = new Map();
  for (const [key, value] of Object.entries(overrides)) {
    previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    if (value === undefined) {
      delete globalThis[key];
    } else {
      Object.defineProperty(globalThis, key, {
        value,
        configurable: true,
        writable: true,
      });
    }
  }
  try {
    return fn();
  } finally {
    for (const [key, descriptor] of previous.entries()) {
      if (descriptor) {
        Object.defineProperty(globalThis, key, descriptor);
      } else {
        delete globalThis[key];
      }
    }
  }
}

test("hasActiveTextSelection handles missing globals, empty selections, and active selections", () => {
  withGlobals({ window: undefined }, () => {
    assert.equal(hasActiveTextSelection(), false);
  });

  withGlobals({ window: {} }, () => {
    assert.equal(hasActiveTextSelection(), false);
  });

  withGlobals({ window: { getSelection: () => null } }, () => {
    assert.equal(hasActiveTextSelection(), false);
  });

  withGlobals(
    { window: { getSelection: () => ({ toString: () => "" }) } },
    () => {
      assert.equal(hasActiveTextSelection(), false);
    },
  );

  withGlobals(
    { window: { getSelection: () => ({ toString: () => "selected text" }) } },
    () => {
      assert.equal(hasActiveTextSelection(), true);
    },
  );
});

test("computeCaretOffsetFromClick falls back cleanly when container or document is unavailable", () => {
  withGlobals({ document: undefined }, () => {
    assert.equal(computeCaretOffsetFromClick(null, 10, 20, 42), 42);
    assert.equal(computeCaretOffsetFromClick({}, 10, 20, 15), 15);
    assert.equal(computeCaretOffsetFromClick(null, 10, 20, -5), 0);
  });

  withGlobals({ document: {} }, () => {
    assert.equal(computeCaretOffsetFromClick(null, 10, 20, 18), 18);
  });
});

test("computeCaretOffsetFromClick resolves offsets via caretPositionFromPoint and TreeWalker", () => {
  const text1 = { textContent: "Hello " };
  const text2 = { textContent: "world" };
  const text3 = { textContent: "!" };
  const outsideNode = { textContent: "outside" };
  const nonTextChild = { textContent: "mark" };

  const insideSet = new Set([text1, text2, text3, nonTextChild]);
  const container = {
    childNodes: [text1, text2, text3],
    contains(node) {
      return node === container || insideSet.has(node);
    },
  };

  let lastPoint = null;
  let nextPos = { offsetNode: text2, offset: 3 };
  let walkerNodes = [text1, text2, text3];

  withGlobals(
    {
      NodeFilter: { SHOW_TEXT: 4 },
      document: {
        caretPositionFromPoint(x, y) {
          lastPoint = { x, y };
          return nextPos;
        },
        createTreeWalker(root, whatToShow) {
          assert.equal(root, container);
          assert.equal(whatToShow, 4);
          let idx = 0;
          return {
            nextNode() {
              return idx < walkerNodes.length ? walkerNodes[idx++] : null;
            },
          };
        },
      },
    },
    () => {
      // "Hello " (6) + 3 inside "world" = 9
      assert.equal(computeCaretOffsetFromClick(container, 120, 45, 12), 9);
      assert.deepEqual(lastPoint, { x: 120, y: 45 });

      // Clamping: negative offset clamps to 0, overflow clamps to fallbackLength, float rounds
      nextPos = { offsetNode: text1, offset: -4 };
      assert.equal(computeCaretOffsetFromClick(container, 0, 0, 12), 0);

      nextPos = { offsetNode: text3, offset: 50 };
      assert.equal(computeCaretOffsetFromClick(container, 0, 0, 12), 12);

      nextPos = { offsetNode: text2, offset: 2.6 };
      assert.equal(computeCaretOffsetFromClick(container, 0, 0, 12), 9);

      // Hit node outside container falls back to fallbackLength
      nextPos = { offsetNode: outsideNode, offset: 2 };
      assert.equal(computeCaretOffsetFromClick(container, 0, 0, 12), 12);

      // Null hit position falls back to fallbackLength
      nextPos = null;
      assert.equal(computeCaretOffsetFromClick(container, 0, 0, 12), 12);

      // Hit node inside container but not yielded by text TreeWalker falls back
      nextPos = { offsetNode: nonTextChild, offset: 1 };
      assert.equal(computeCaretOffsetFromClick(container, 0, 0, 12), 12);
    },
  );
});

test("computeCaretOffsetFromClick supports caretRangeFromPoint and container childNodes offsets", () => {
  const child0 = { textContent: "Alpha " };
  const child1 = { textContent: null };
  const child2 = { textContent: "Beta" };
  const outsideNode = { textContent: "external" };

  const insideSet = new Set([child0, child1, child2]);
  const container = {
    childNodes: [child0, child1, child2],
    contains(node) {
      return node === container || insideSet.has(node);
    },
  };

  let nextRange = { startContainer: child2, startOffset: 2 };

  withGlobals(
    {
      NodeFilter: { SHOW_TEXT: 4 },
      document: {
        caretRangeFromPoint() {
          return nextRange;
        },
        createTreeWalker() {
          const nodes = [child0, child1, child2];
          let idx = 0;
          return {
            nextNode() {
              return idx < nodes.length ? nodes[idx++] : null;
            },
          };
        },
      },
    },
    () => {
      // TreeWalker via caretRangeFromPoint: "Alpha " (6) + null (0) + 2 = 8
      assert.equal(computeCaretOffsetFromClick(container, 30, 40, 10), 8);

      // Hit on container itself sums textContent lengths of childNodes[0..offset)
      nextRange = { startContainer: container, startOffset: 1 };
      assert.equal(computeCaretOffsetFromClick(container, 30, 40, 10), 6);

      // Offset exceeding childNodes.length clamps to childNodes.length and fallbackLength
      nextRange = { startContainer: container, startOffset: 99 };
      assert.equal(computeCaretOffsetFromClick(container, 30, 40, 10), 10);
      assert.equal(computeCaretOffsetFromClick(container, 30, 40, 8), 8);

      // Outside container falls back
      nextRange = { startContainer: outsideNode, startOffset: 1 };
      assert.equal(computeCaretOffsetFromClick(container, 30, 40, 10), 10);
    },
  );
});

test("applyLocalSegmentEdit dissolves group metadata and removes cleared followers when server returns empty translation_group", () => {
  const raw = [
    {
      id: "seg-a",
      offset_ms: 1000,
      english: "First half",
      chinese: "完整译文",
      translation_group: ["seg-a", "seg-b"],
    },
    {
      id: "seg-b",
      offset_ms: 2000,
      english: "second half.",
      chinese: "",
      translation_group: [],
    },
    {
      id: "seg-single",
      offset_ms: 3000,
      english: "Single refined sentence.",
      chinese: "单句精修译文。",
      translation_group: ["seg-single"],
    },
    {
      id: "seg-c",
      offset_ms: 4000,
      english: "Following sentence.",
      chinese: "下一句。",
      translation_group: [],
    },
  ];

  // Non-empty Chinese edit keeps translation_group and follower row intact
  const keptGroup = applyLocalSegmentEdit(
    raw,
    "seg-a",
    "First half second half.",
    "修改后的完整译文",
    ["seg-b"],
    ["seg-a", "seg-b"],
  );
  assert.equal(keptGroup.length, 4);
  assert.deepEqual(keptGroup[0].translation_group, ["seg-a", "seg-b"]);
  assert.equal(keptGroup[1].id, "seg-b");
  assert.equal(keptGroup[1].english, "");

  // Empty Chinese edit with server translation_group: [] dissolves anchor and removes cleared follower
  const dissolvedMulti = applyLocalSegmentEdit(
    raw,
    "seg-a",
    "First half second half.",
    "",
    ["seg-b"],
    [],
  );
  assert.deepEqual(
    dissolvedMulti.map((s) => s.id),
    ["seg-a", "seg-single", "seg-c"],
  );
  assert.equal(dissolvedMulti[0].english, "First half second half.");
  assert.equal(dissolvedMulti[0].chinese, "");
  assert.deepEqual(dissolvedMulti[0].translation_group, []);
  const displayed = displaySegments(dissolvedMulti);
  assert.deepEqual(
    displayed.map((s) => s.id),
    ["seg-a", "seg-single", "seg-c"],
  );

  // Whitespace-only Chinese edit on single-member group clears translation_group without dropping anchor
  const dissolvedSingle = applyLocalSegmentEdit(
    dissolvedMulti,
    "seg-single",
    "Single refined sentence.",
    "   ",
    [],
    [],
  );
  assert.deepEqual(
    dissolvedSingle.map((s) => s.id),
    ["seg-a", "seg-single", "seg-c"],
  );
  assert.deepEqual(dissolvedSingle[1].translation_group, []);
});

test("collectRefinedSegmentIds and classroom/records hooks allow draft recovery for empty or whitespace-only Chinese rows", async () => {
  const idbHelpersUrl = await compileTsToDataUrl("../lib/idb-helpers.ts");
  const segmentJournalUrl = await compileTsToDataUrl("../lib/segment-journal.ts", [
    ['"./classroom-types"', JSON.stringify(classroomTypesUrl)],
    ['"./idb-helpers"', JSON.stringify(idbHelpersUrl)],
    ['"./semantic-translation"', JSON.stringify(semanticUrl)],
  ]);
  const { collectRefinedSegmentIds } = await import(segmentJournalUrl);

  const refined = collectRefinedSegmentIds([
    {
      id: "legacy-empty",
      chinese: "",
      translation_group: ["legacy-empty", "legacy-follower"],
    },
    {
      id: "legacy-whitespace",
      chinese: "   ",
      translation_group: ["legacy-whitespace"],
    },
    {
      id: "real-refined",
      chinese: "精修译文",
      translation_group: ["real-refined", "real-follower"],
    },
  ]);
  assert.deepEqual([...refined].sort(), ["real-follower", "real-refined"]);
  assert.equal(refined.has("legacy-empty"), false);
  assert.equal(refined.has("legacy-follower"), false);
  assert.equal(refined.has("legacy-whitespace"), false);

  const hookSource = await readFile(
    new URL("../hooks/use-classroom.ts", import.meta.url),
    "utf8",
  );
  assert.match(hookSource, /if\s*\(\s*segment\.chinese\.trim\(\)\s*\)\s*\{\s*translator\.retryRefinement/);
  assert.match(hookSource, /if\s*\(\s*s\.chinese\.trim\(\)\s*\)\s*break;/);
  assert.match(
    hookSource,
    /!s\.chinese\.trim\(\)\s*&&\s*s\.translationError\s*&&\s*s\.english\.trim\(\)/,
  );
  assert.match(
    hookSource,
    /applyLocalSegmentEdit\(\s*rows,\s*result\.segment\.id,\s*result\.segment\.english,\s*result\.segment\.chinese,\s*result\.cleared_segment_ids,\s*result\.segment\.translation_group,\s*result\.segment\.manually_edited \?\? true,?\s*\)/,
  );

  const recordsPageSource = await readFile(
    new URL("../app/records/[id]/page.tsx", import.meta.url),
    "utf8",
  );
  assert.match(
    recordsPageSource,
    /applyLocalSegmentEdit\(\s*prev\.segments,\s*result\.segment\.id,\s*result\.segment\.english,\s*result\.segment\.chinese,\s*result\.cleared_segment_ids,\s*result\.segment\.translation_group,\s*result\.segment\.manually_edited \?\? true,?\s*\)/,
  );
});

test("reconcileConflictSegment updates only conflicted segment and its translation_group while preserving in-flight and post-snapshot live segments", () => {
  const local = [
    {
      id: "s0",
      offset_ms: 500,
      english: "Intro.",
      chinese: "引言。",
      translation_group: [],
    },
    {
      id: "s1",
      offset_ms: 1000,
      english: "Part one",
      chinese: "第一部分",
      translation_group: ["s1", "s1b"],
    },
    {
      id: "s1b",
      offset_ms: 1200,
      english: "part two.",
      chinese: "",
      translation_group: [],
    },
    {
      id: "s2",
      offset_ms: 2000,
      english: "In-flight untranslated live speech.",
      chinese: "",
      translation_group: [],
    },
    {
      id: "s3",
      offset_ms: 3000,
      english: "Post-snapshot acknowledged live speech.",
      chinese: "",
      translation_group: [],
    },
  ];
  const server = [
    {
      id: "s0",
      offset_ms: 500,
      english: "Intro edited in another window.",
      chinese: "其他窗口改过的引言。",
      translation_group: [],
    },
    {
      id: "s1",
      offset_ms: 1000,
      english: "Part one, part two (server).",
      chinese: "第一、二部分（服务端）。",
      translation_group: ["s1", "s1b"],
    },
    {
      id: "s1b",
      offset_ms: 1200,
      english: "",
      chinese: "",
      translation_group: [],
    },
    {
      id: "s2",
      offset_ms: 2000,
      english: "In-flight untranslated live speech.",
      chinese: "",
      translation_group: [],
    },
  ];

  const reconciled = reconcileConflictSegment(local, server, "s1");
  assert.equal(reconciled.length, 5);
  // Unrelated s0 is untouched during scoped live conflict reconciliation.
  assert.equal(reconciled[0].english, "Intro.");
  // Conflicted group (s1, s1b) is updated from server.
  assert.equal(reconciled[1].english, "Part one, part two (server).");
  assert.equal(reconciled[1].chinese, "第一、二部分（服务端）。");
  assert.equal(reconciled[2].english, "");
  // In-flight untranslated s2 stays untouched without translationError: true.
  assert.equal(reconciled[3].id, "s2");
  assert.equal(reconciled[3].chinese, "");
  assert.equal(reconciled[3].translationError, undefined);
  // Newly acknowledged s3 absent from server snapshot is preserved.
  assert.equal(reconciled[4].id, "s3");
  assert.equal(reconciled[4].english, "Post-snapshot acknowledged live speech.");
  assert.equal(reconciled[4].translationError, undefined);

  // Cross-window merge: server merged s1 into s0's translation_group.
  const localUngrouped = [
    { id: "s0", offset_ms: 500, english: "First", chinese: "第一", translation_group: [] },
    { id: "s1", offset_ms: 1000, english: "Second", chinese: "第二", translation_group: [] },
    { id: "s2", offset_ms: 2000, english: "Live", chinese: "", translation_group: [] },
  ];
  const serverMerged = [
    {
      id: "s0",
      offset_ms: 500,
      english: "First",
      chinese: "第一和第二",
      translation_group: ["s0", "s1"],
    },
    { id: "s1", offset_ms: 1000, english: "Second", chinese: "", translation_group: [] },
  ];
  const reconciledMerge = reconcileConflictSegment(
    localUngrouped,
    serverMerged,
    "s1",
  );
  assert.deepEqual(reconciledMerge[0].translation_group, ["s0", "s1"]);
  assert.equal(reconciledMerge[1].chinese, "");
  assert.equal(reconciledMerge[2].id, "s2");
  assert.equal(reconciledMerge[2].translationError, undefined);
  const displayedMerge = displaySegments(reconciledMerge);
  assert.equal(displayedMerge.find((row) => row.id === "s1"), undefined);
});

test("useSegmentEditor omits expected_segments_revision on commitEdit, retryCommit, and triggerRetranslate and passes segmentId to onRefreshOnConflict", async () => {
  const { render, setApiHandler } = await createUseSegmentEditorHarness();
  const patchBodies = [];
  const refreshCalls = [];
  let failNextPatch409 = true;

  setApiHandler(async (path, init) => {
    if (path === "/api/translate") {
      return { translation: "重新翻译的中文。" };
    }
    if (init.method === "PATCH") {
      const body = JSON.parse(init.body);
      patchBodies.push(body);
      if (failNextPatch409) {
        failNextPatch409 = false;
        throw { status: 409, message: "该段译文已在其他窗口更新，请刷新后重试保存。" };
      }
      return {
        segment: {
          id: "seg-1",
          offset_ms: 1000,
          english: body.english,
          chinese: body.chinese,
        },
        cleared_segment_ids: [],
        segments_revision: 12,
      };
    }
    throw new Error(`unexpected request: ${path}`);
  });

  let rawSegments = [
    {
      id: "seg-1",
      offset_ms: 1000,
      english: "Old English.",
      chinese: "旧译文。",
      translation_group: [],
    },
  ];

  const baseOptions = () => ({
    classroomId: "cls-1",
    visibleSegments: displaySegments(rawSegments),
    showTranslation: true,
    enabled: true,
    settings: {
      deepseekKey: "",
      translationKeys: [],
      translationModel: "",
      translationUrl: "",
      translationProtocol: "openai",
      translationThinking: false,
      translationThinkingControl: false,
    },
    onApplyOptimistic: (classroomId, anchorId, english, chinese, clearedIds) => {
      const applied = applyOptimisticSegmentEdit(
        rawSegments,
        classroomId,
        anchorId,
        english,
        chinese,
        clearedIds,
      );
      rawSegments = applied.segments;
      return () => {
        if (!applied.patch) return;
        rawSegments = revertOptimisticSegmentEdit(
          rawSegments,
          classroomId,
          applied.patch,
        );
      };
    },
    onCommitSuccess: (_classroomId, result) => {
      rawSegments = applyLocalSegmentEdit(
        rawSegments,
        result.segment.id,
        result.segment.english,
        result.segment.chinese,
        result.cleared_segment_ids,
      );
    },
    onRefreshOnConflict: async (segmentId) => {
      refreshCalls.push(segmentId);
      rawSegments = [
        {
          id: "seg-1",
          offset_ms: 1000,
          english: "Old English.",
          chinese: "其他窗口新译文。",
          translation_group: [],
        },
      ];
      return {
        segmentsRevision: 11,
        segments: displaySegments(rawSegments),
      };
    },
  });

  let editor = render(baseOptions());
  editor.startEdit(rawSegments[0], "english", 0);
  editor = render(baseOptions());
  editor.updateDraft("New English.");
  editor = render(baseOptions());

  // 1. Initial commitEdit -> omits expected_segments_revision, hits 409.
  assert.equal(await editor.commitEdit(), false);
  editor = render(baseOptions());
  assert.equal(editor.activeEdit?.error?.status, 409);

  // 2. retryCommit -> passes segmentId to onRefreshOnConflict, omits expected_segments_revision.
  assert.equal(await editor.retryCommit(), true);
  editor = render(baseOptions());
  assert.deepEqual(refreshCalls, ["seg-1"]);

  // 3. triggerRetranslate -> omits expected_segments_revision.
  assert.equal(editor.retranslatePrompt?.segmentId, "seg-1");
  await editor.triggerRetranslate();
  editor = render(baseOptions());

  assert.equal(patchBodies.length, 3);
  for (const body of patchBodies) {
    assert.equal(
      "expected_segments_revision" in body,
      false,
      "Single-segment PATCH must not send classroom-wide expected_segments_revision",
    );
  }
  assert.equal(patchBodies[0].expected_english, "Old English.");
  assert.equal(patchBodies[0].expected_chinese, "旧译文。");
  assert.equal(patchBodies[1].expected_english, "Old English.");
  assert.equal(patchBodies[1].expected_chinese, "其他窗口新译文。");
  assert.equal(patchBodies[2].expected_english, "New English.");
  assert.equal(patchBodies[2].expected_chinese, "其他窗口新译文。");
});

test("useSegmentEditor startEdit calls markSegmentEdited with follower IDs and commitEdit re-checks canEditSegment before sending PATCH", async () => {
  const { render, setApiHandler } = await createUseSegmentEditorHarness();
  const patchCalls = [];
  setApiHandler(async (path, init) => {
    patchCalls.push({ path, method: init.method, body: JSON.parse(init.body) });
    return {
      segment: {
        id: "seg-a",
        offset_ms: 1000,
        english: "Manual English",
        chinese: "手动译文",
        translation_group: ["seg-a", "seg-b"],
        manually_edited: true,
      },
      cleared_segment_ids: ["seg-b"],
      segments_revision: 3,
    };
  });

  const markCalls = [];
  let editable = true;
  const rawSegments = [
    {
      id: "seg-a",
      offset_ms: 1000,
      english: "Draft part one",
      chinese: "初译",
      translation_group: ["seg-a", "seg-b"],
    },
    {
      id: "seg-b",
      offset_ms: 2000,
      english: "part two.",
      chinese: "",
      translation_group: [],
    },
  ];

  const makeOptions = () => ({
    classroomId: "cls-guard",
    visibleSegments: displaySegments(rawSegments),
    showTranslation: true,
    enabled: true,
    canEditSegment: () => editable,
    settings: {
      deepseekKey: "",
      translationKeys: [],
      translationModel: "",
      translationUrl: "",
      translationProtocol: "openai",
      translationThinking: false,
      translationThinkingControl: false,
    },
    onApplyOptimistic: () => () => {},
    onCommitSuccess: () => {},
    onRefreshOnConflict: async () => null,
    markSegmentEdited: (classroomId, anchorId, clearedIds) => {
      markCalls.push({ classroomId, anchorId, clearedIds });
    },
  });

  let editor = render(makeOptions());
  const visibleA = displaySegments(rawSegments)[0];
  editor.startEdit(visibleA, "chinese", visibleA.chinese.length);
  editor = render(makeOptions());

  // startEdit cancels in-flight drafts for anchor and follower segments.
  assert.deepEqual(markCalls, [
    { classroomId: "cls-guard", anchorId: "seg-a", clearedIds: ["seg-b"] },
  ]);

  editor.updateDraft("手动译文");
  editor = render(makeOptions());

  // Segment becomes temporarily ineligible (e.g. pending save in queue) before commit.
  editable = false;
  editor = render(makeOptions());
  const blockedOk = await editor.commitEdit();
  editor = render(makeOptions());
  assert.equal(blockedOk, false);
  assert.equal(patchCalls.length, 0);
  assert.match(editor.activeEdit?.error?.message ?? "", /正在同步/);

  // Once eligible again, retryCommit succeeds and sends PATCH.
  editable = true;
  editor = render(makeOptions());
  const retryOk = await editor.retryCommit();
  editor = render(makeOptions());
  assert.equal(retryOk, true);
  assert.equal(patchCalls.length, 1);
  assert.equal(editor.activeEdit, null);
});

test("useSegmentEditor invokes onCancelSegmentEdit on cancel, unchanged commit, and segment switch without firing on committed save", async () => {
  const { render, setApiHandler } = await createUseSegmentEditorHarness();
  setApiHandler(async () => ({
    segment: {
      id: "seg-2",
      offset_ms: 2000,
      english: "Second edited",
      chinese: "第二段",
      translation_group: [],
      manually_edited: true,
    },
    cleared_segment_ids: [],
    segments_revision: 3,
  }));

  const cancelCalls = [];
  const rawSegments = [
    {
      id: "seg-1",
      offset_ms: 1000,
      english: "First part one",
      chinese: "",
      translation_group: ["seg-1", "seg-1b"],
    },
    {
      id: "seg-1b",
      offset_ms: 1500,
      english: "part two",
      chinese: "",
      translation_group: [],
    },
    {
      id: "seg-2",
      offset_ms: 2000,
      english: "Second",
      chinese: "第二段",
      translation_group: [],
    },
  ];
  const visible = displaySegments(rawSegments);

  const makeOptions = () => ({
    classroomId: "cls-cancel-cb",
    visibleSegments: visible,
    showTranslation: true,
    enabled: true,
    settings: {
      deepseekKey: "",
      translationKeys: [],
      translationModel: "",
      translationUrl: "",
      translationProtocol: "openai",
      translationThinking: false,
      translationThinkingControl: false,
    },
    onApplyOptimistic: () => () => {},
    onCommitSuccess: () => {},
    onRefreshOnConflict: async () => null,
    markSegmentEdited: () => {},
    onCancelSegmentEdit: (classroomId, anchorId, clearedIds) => {
      cancelCalls.push({ classroomId, anchorId, clearedIds });
    },
  });

  let editor = render(makeOptions());

  // 1. Open seg-1 then cancelEdit -> notifies onCancelSegmentEdit with follower IDs.
  editor.startEdit(visible[0], "chinese", 0);
  editor = render(makeOptions());
  editor.cancelEdit();
  editor = render(makeOptions());
  assert.deepEqual(cancelCalls, [
    { classroomId: "cls-cancel-cb", anchorId: "seg-1", clearedIds: ["seg-1b"] },
  ]);

  // 2. Open seg-1 english, switch to seg-1 chinese (same segment -> NO cancel), then unchanged commit -> cancels.
  editor.startEdit(visible[0], "english", 0);
  editor = render(makeOptions());
  editor.startEdit(visible[0], "chinese", 0);
  editor = render(makeOptions());
  assert.equal(cancelCalls.length, 1);
  await editor.commitEdit();
  editor = render(makeOptions());
  assert.equal(cancelCalls.length, 2);
  assert.deepEqual(cancelCalls[1], {
    classroomId: "cls-cancel-cb",
    anchorId: "seg-1",
    clearedIds: ["seg-1b"],
  });

  // 3. Open seg-1, switch directly to seg-2 -> cancels seg-1.
  editor.startEdit(visible[0], "chinese", 0);
  editor = render(makeOptions());
  editor.startEdit(visible[1], "english", 0);
  editor = render(makeOptions());
  assert.equal(cancelCalls.length, 3);
  assert.deepEqual(cancelCalls[2], {
    classroomId: "cls-cancel-cb",
    anchorId: "seg-1",
    clearedIds: ["seg-1b"],
  });

  // 4. Edit seg-2 and commit successfully -> does NOT fire onCancelSegmentEdit.
  editor.updateDraft("Second edited");
  editor = render(makeOptions());
  const ok = await editor.commitEdit();
  editor = render(makeOptions());
  assert.equal(ok, true);
  assert.equal(cancelCalls.length, 3);
});

test("patchRowBookmark, patchRowSpeaker, and patchSegmentRows preserve object identity when unchanged and clean fields when cleared", () => {
  const baseRow = {
    id: "seg-1",
    offset_ms: 1000,
    english: "Hello world.",
    chinese: "你好世界。",
    translation_group: [],
  };

  // Bookmark set / no-op / clear
  assert.equal(patchRowBookmark(baseRow, false), baseRow);
  const bookmarkedRow = patchRowBookmark(baseRow, true);
  assert.equal(bookmarkedRow.bookmarked, true);
  assert.equal(patchRowBookmark(bookmarkedRow, true), bookmarkedRow);
  const unbookmarkedRow = patchRowBookmark(bookmarkedRow, false);
  assert.equal("bookmarked" in unbookmarkedRow, false);

  // Speaker set / trim / no-op / clear
  assert.equal(patchRowSpeaker(baseRow, null), baseRow);
  assert.equal(patchRowSpeaker(baseRow, "   "), baseRow);
  const speakerRow = patchRowSpeaker(baseRow, " speaker_1 ");
  assert.equal(speakerRow.speaker, "speaker_1");
  assert.equal(patchRowSpeaker(speakerRow, "speaker_1"), speakerRow);
  const clearedRow = patchRowSpeaker(speakerRow, "  ");
  assert.equal("speaker" in clearedRow, false);

  // patchSegmentRows returns original array reference when nothing changes
  const otherRow = { ...speakerRow, id: "seg-2" };
  const rows = [baseRow, otherRow];
  assert.equal(
    patchSegmentRows(rows, new Set(["seg-1"]), (row) => patchRowBookmark(row, false)),
    rows,
  );
  const patched = patchSegmentRows(rows, new Set(["seg-1"]), (row) =>
    patchRowBookmark(row, true),
  );
  assert.notEqual(patched, rows);
  assert.equal(patched[0].bookmarked, true);
  assert.equal(patched[1], otherRow);
});

test("applyTokenGuardedSegmentPatch, snapshotConfirmedSegmentValues, rollbackTokenGuardedSegmentPatch, resolveSegmentGroupTargetIds, and pruneSupersededPendingEntries handle grouped rapid edits", () => {
  const rows = [
    {
      id: "seg-a",
      offset_ms: 1000,
      english: "First part",
      chinese: "第一部分",
      translation_group: ["seg-a", "seg-b"],
      bookmarked: true,
      speaker: "speaker_2",
    },
    {
      id: "seg-b",
      offset_ms: 2000,
      english: "second part",
      chinese: "",
      translation_group: [],
      bookmarked: true,
      speaker: "speaker_2",
    },
    {
      id: "seg-c",
      offset_ms: 3000,
      english: "Other",
      chinese: "其他",
      translation_group: [],
      bookmarked: false,
      speaker: "speaker_1",
    },
  ];

  // resolveSegmentGroupTargetIds deduplicates anchor, segment group, and current anchor group
  const targetIds = resolveSegmentGroupTargetIds(
    { id: "seg-a", translation_group: ["seg-a", "seg-x"] },
    rows,
  );
  assert.deepEqual(targetIds, ["seg-a", "seg-x", "seg-b"]);

  // Token guard skips rows superseded by a newer token
  const tokens = new Map([
    ["cls-1:seg-a", 1],
    ["cls-1:seg-b", 2],
  ]);
  const updated = applyTokenGuardedSegmentPatch(
    rows,
    "cls-1",
    new Set(["seg-a", "seg-b"]),
    1,
    tokens,
    (row) => patchRowSpeaker(row, "speaker_3"),
  );
  assert.equal(updated[0].speaker, "speaker_3");
  assert.equal(updated[1].speaker, "speaker_2");
  assert.equal(updated[2].speaker, "speaker_1");

  // Snapshot isolates rollback baseline even if live confirmed map is cleared before updater runs
  const confirmed = new Map([
    ["cls-1:seg-a", "speaker_1"],
    ["cls-1:seg-b", null],
  ]);
  const snapshot = snapshotConfirmedSegmentValues(
    "cls-1",
    ["seg-a", "seg-b"],
    confirmed,
  );
  confirmed.clear();

  const reverted = rollbackTokenGuardedSegmentPatch(
    updated,
    "cls-1",
    new Set(["seg-a", "seg-b"]),
    1,
    tokens,
    snapshot,
    patchRowSpeaker,
  );
  assert.equal(reverted[0].speaker, "speaker_1");
  assert.equal(reverted[1].speaker, "speaker_2");
  assert.equal(reverted[2].speaker, "speaker_1");

  // pruneSupersededPendingEntries removes only fully superseded entries in the matching classroom
  const pending = new Map([
    [
      "cls-1:seg-a",
      { classroomId: "cls-1", targetIds: ["seg-a", "seg-b"], token: 1 },
    ],
    [
      "cls-1:seg-b",
      { classroomId: "cls-1", targetIds: ["seg-b"], token: 2 },
    ],
    [
      "cls-2:seg-a",
      { classroomId: "cls-2", targetIds: ["seg-a"], token: 1 },
    ],
  ]);
  tokens.set("cls-1:seg-a", 3);
  const removed = pruneSupersededPendingEntries(
    pending,
    "cls-1",
    new Set(["seg-a", "seg-b"]),
    tokens,
  );
  assert.deepEqual(
    removed.map((entry) => `${entry.classroomId}:${entry.token}`),
    ["cls-1:1"],
  );
  assert.equal(pending.has("cls-1:seg-a"), false);
  assert.equal(pending.has("cls-1:seg-b"), true);
  assert.equal(pending.has("cls-2:seg-a"), true);
});

test("patchSegmentBookmark and patchSegmentSpeaker route through api() with Chinese HTTP fallback messages", async () => {
  const calls = [];
  const captureClientUrl =
    "data:text/javascript;base64," +
    Buffer.from(
      `export const calls = [];
export async function api(path, options) {
  calls.push({ path, options });
  return { segment: { id: "seg-1" }, cleared_segment_ids: [], segments_revision: 5 };
}`,
    ).toString("base64");
  const wiredSegmentEditUrl = await compileTsToDataUrl("../lib/segment-edit.ts", [
    ['"./classroom-client"', JSON.stringify(captureClientUrl)],
    ['"./connection-preferences"', JSON.stringify(stubPrefsUrl)],
    ['"./translation-config"', JSON.stringify(stubConfigUrl)],
  ]);
  const clientMod = await import(captureClientUrl);
  const segEditMod = await import(wiredSegmentEditUrl);

  await segEditMod.patchSegmentBookmark("cls/1", "seg 1", true, 4);
  await segEditMod.patchSegmentBookmark("cls/1", "seg 1", false);
  await segEditMod.patchSegmentSpeaker("cls/1", "seg 1", "speaker_2", 5);
  await segEditMod.patchSegmentSpeaker("cls/1", "seg 1", null);

  calls.push(...clientMod.calls);
  assert.equal(calls.length, 4);
  assert.equal(calls[0].path, "/api/classrooms/cls%2F1/segments/seg%201");
  assert.equal(calls[0].options.method, "PATCH");
  assert.equal(calls[0].options.httpErrorMessage, "更新收藏状态失败。");
  assert.deepEqual(JSON.parse(calls[0].options.body), {
    bookmarked: true,
    expected_segments_revision: 4,
  });
  assert.deepEqual(JSON.parse(calls[1].options.body), {
    bookmarked: false,
  });
  assert.equal(calls[2].options.httpErrorMessage, "更新发言人失败。");
  assert.deepEqual(JSON.parse(calls[2].options.body), {
    speaker: "speaker_2",
    expected_segments_revision: 5,
  });
  assert.deepEqual(JSON.parse(calls[3].options.body), {
    speaker: null,
  });
});

