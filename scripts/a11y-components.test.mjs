import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { renderToStaticMarkup } from "react-dom/server";
import React from "react";
import ts from "typescript";

const reactUrl = import.meta.resolve("react");
const lucideUrl = import.meta.resolve("lucide-react");

async function loadTsxModule(relativePath, extraReplacements = []) {
  let source = await readFile(new URL(relativePath, import.meta.url), "utf8");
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
  return import(
    "data:text/javascript;base64," + Buffer.from(wrapped).toString("base64")
  );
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

const { LiveStatusRegion } = await loadTsxModule(
  "../components/live-status-region.tsx",
);
const { MicLevelMeter, quantizeMicLevel } = await loadTsxModule(
  "../components/mic-level-meter.tsx",
);
const { BilingualTranscriptRow } = await loadTsxModule(
  "../components/bilingual-transcript-row.tsx",
  [["@/lib/classroom-types", classroomTypesDataUrl]],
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
