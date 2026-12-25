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

const bilingualRowUrl = await compileTsToDataUrl(
  "../components/bilingual-transcript-row.tsx",
  [
    ["@/lib/classroom-types", classroomTypesUrl],
    ["@/lib/transcript-search", transcriptSearchUrl],
  ],
);

const {
  applyLocalSegmentEdit,
  buildRetranslateContext,
  resolveNextEditableTarget,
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

test("buildRetranslateContext collects up to 3 preceding segments", () => {
  const segments = [
    { id: "s1", offset_ms: 0, english: "First", chinese: "第一" },
    { id: "s2", offset_ms: 1000, english: "Second", chinese: "第二" },
    { id: "s3", offset_ms: 2000, english: "Third", chinese: "第三" },
    { id: "s4", offset_ms: 3000, english: "Fourth", chinese: "第四" },
    { id: "s5", offset_ms: 4000, english: "Fifth", chinese: "第五" },
  ];
  const ctx = buildRetranslateContext(segments, "s5");
  assert.deepEqual(ctx.lookback, ["Second", "Third", "Fourth"]);
  assert.match(ctx.context, /Second => 第二/);
  assert.match(ctx.context, /Fourth => 第四/);
  assert.doesNotMatch(ctx.context, /First/);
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
});
