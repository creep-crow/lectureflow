import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import ts from "typescript";
const source = await readFile(
  new URL("../lib/semantic-translation.ts", import.meta.url),
  "utf8",
);
const compiled = ts.transpileModule(source, {
  compilerOptions: {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ES2022,
  },
}).outputText;
const {
  validateGroups,
  checkTranslationFidelity,
  validateTranslationFidelity,
  displaySegments,
} = await import(
  "data:text/javascript;base64," + Buffer.from(compiled).toString("base64")
);
const fragments = [
  { id: "a", text: "And, you know, if" },
  {
    id: "b",
    text: "you look at why these things were thought up, they were thought up to solve, you know",
  },
  {
    id: "c",
    text: "polynomial equations you couldn't solve in the number system before. Uh",
  },
];

test("Semantic output may defer a tail, but must never skip, repeat or invent source IDs", () => {
  assert.equal(validateGroups(fragments, []), 0);
  assert.equal(
    validateGroups(fragments, [{ ids: ["a", "b"], translation: "翻译" }]),
    2,
  );
  assert.throws(() =>
    validateGroups(fragments, [{ ids: ["b"], translation: "x" }]),
  );
  assert.throws(() =>
    validateGroups(fragments, [{ ids: ["a", "a"], translation: "x" }]),
  );
  assert.throws(() =>
    validateGroups(fragments, [{ ids: ["a", "unknown"], translation: "x" }]),
  );
  assert.throws(() => validateGroups(fragments, [], true));
});

test("Persisted grouping restores coherent display and retains every original word/timestamp", () => {
  const raw = fragments.map((f, i) => ({
    id: f.id,
    english: f.text,
    chinese: i === 0 ? "中文整句" : "",
    offset_ms: 61000 + i * 5000,
    ...(i === 0 ? { translation_group: ["a", "b", "c"] } : {}),
  }));
  const snapshot = JSON.stringify(raw);
  const visible = displaySegments(JSON.parse(snapshot));
  assert.equal(visible.length, 1);
  assert.equal(visible[0].english, fragments.map((f) => f.text).join(" "));
  assert.equal(visible[0].offset_ms, 61000);
  assert.equal(JSON.stringify(raw), snapshot);
  assert.equal(
    displaySegments(raw.slice(0, 2)).length,
    2,
    "incomplete pages must not hide unseen sources",
  );
});

test("Fidelity validator catches all 4 synthetic corrupted outputs (S6a)", () => {
  // 1. Untranslated English passthrough
  const passthroughFragments = [
    {
      id: "p1",
      text: "The natural numbers are contained in the integers, and the integers are contained in the rational numbers.",
    },
  ];
  const passthroughGroups = [
    {
      ids: ["p1"],
      translation:
        "The natural numbers are contained in the integers, and the integers are contained in the rational numbers.",
    },
  ];
  const passthroughIssues = checkTranslationFidelity(
    passthroughFragments,
    passthroughGroups,
  );
  assert.ok(
    passthroughIssues.some((i) => i.code === "untranslated_passthrough"),
    "should flag untranslated English passthrough",
  );
  assert.throws(() =>
    validateTranslationFidelity(passthroughFragments, passthroughGroups),
  );

  // 2. Dropped numeric / equation tokens
  const numericFragments = [
    {
      id: "n1",
      text: "We train the model with learning rate 0.001, batch size 64, and 50 epochs to solve x^2 + 3x + 2 = 0.",
    },
  ];
  const numericGroups = [
    {
      ids: ["n1"],
      translation: "我们用较小的学习率、适中的批量大小和若干轮次来训练模型以求解多项式方程。",
    },
  ];
  const numericIssues = checkTranslationFidelity(
    numericFragments,
    numericGroups,
  );
  assert.ok(
    numericIssues.some((i) => i.code === "missing_numeric_token"),
    "should flag dropped numeric/equation tokens",
  );
  assert.throws(() =>
    validateTranslationFidelity(numericFragments, numericGroups),
  );

  // 3. Severe length-ratio truncation / omission
  const truncatedFragments = [
    {
      id: "t1",
      text: "First we define a complete metric space where every Cauchy sequence converges to a limit inside the space itself, and then we prove the Banach fixed-point theorem using contraction mappings.",
    },
  ];
  const truncatedGroups = [
    {
      ids: ["t1"],
      translation: "首先定义度量空间。",
    },
  ];
  const truncatedIssues = checkTranslationFidelity(
    truncatedFragments,
    truncatedGroups,
  );
  assert.ok(
    truncatedIssues.some((i) => i.code === "severe_truncation"),
    "should flag severe length-ratio truncation",
  );
  assert.throws(() =>
    validateTranslationFidelity(truncatedFragments, truncatedGroups),
  );

  // 4. Duplicated long passage across adjacent groups
  const dupFragments = [
    {
      id: "d1",
      text: "First let us examine eigenvalue decomposition for symmetric matrices.",
    },
    {
      id: "d2",
      text: "Next we will discuss singular value decomposition for rectangular matrices.",
    },
  ];
  const dupGroups = [
    {
      ids: ["d1"],
      translation:
        "首先我们来研究对称矩阵的特征值分解方法，它可以把对称矩阵正交对角化。",
    },
    {
      ids: ["d2"],
      translation:
        "首先我们来研究对称矩阵的特征值分解方法，它可以把对称矩阵正交对角化。接下来我们讨论矩形矩阵的奇异值分解。",
    },
  ];
  const dupIssues = checkTranslationFidelity(dupFragments, dupGroups);
  assert.ok(
    dupIssues.some((i) => i.code === "duplicate_adjacent_passage"),
    "should flag duplicated passage across adjacent groups",
  );
  assert.throws(() => validateTranslationFidelity(dupFragments, dupGroups));
});

test("Valid bilingual math and CS lectures with formulas, code, and acronyms pass with zero false positives", () => {
  const lectureFragments = [
    {
      id: "m1",
      text: "If f(x) = x^2 + 3x + 2 = (x + 1)(x + 2), then the roots are x = -1 and x = -2.",
    },
    {
      id: "m2",
      text: "Merge sort runs in O(n log n) time, whereas an HTTP 502 error from the REST API triggers a retry after 250 ms.",
    },
    {
      id: "m3",
      text: "There are 3 main cases, and we need 2 additional steps using `const x = await fetch(url)` in SQL or JSON workflows.",
    },
    {
      id: "m4",
      text: "And, you know, if you look at why these things were thought up, they were thought up to solve, you know, polynomial equations you couldn't solve in the number system before. Uh",
    },
  ];
  const lectureGroups = [
    {
      ids: ["m1"],
      translation:
        "如果 f(x) = x² + 3x + 2 = (x + 1)(x + 2)，那么它的根是 x = -1 和 x = -2。",
    },
    {
      ids: ["m2"],
      translation:
        "归并排序的时间复杂度是 O(n log n)，而来自 REST API 的 HTTP 502 错误会在 250 毫秒后触发重试。",
    },
    {
      ids: ["m3"],
      translation:
        "这里有三种主要情况，我们需要在 SQL 或 JSON 工作流中使用 `const x = await fetch(url)` 完成另外两个步骤。",
    },
    {
      ids: ["m4"],
      translation:
        "如果你看看为什么人们会想到这些概念，它们是为了解出以前数系中无法解出的多项式方程。",
    },
  ];
  assert.deepEqual(
    checkTranslationFidelity(lectureFragments, lectureGroups),
    [],
  );
  assert.doesNotThrow(() =>
    validateTranslationFidelity(lectureFragments, lectureGroups),
  );
});

