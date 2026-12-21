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
  displaySegments,
  joinEnglishFragments,
  applyReloadTranslationErrors,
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

test("joinEnglishFragments and displaySegments join cleanly across hyphens, brackets, punctuation, and contractions", () => {
  assert.equal(
    joinEnglishFragments(["This is non-", "convex optimization", ", without", "constraints."]),
    "This is non-convex optimization, without constraints.",
  );
  assert.equal(
    joinEnglishFragments(["See (", "eq.", "1", ")", ";", "Newton", "'s law", "do", "n't fail", "!"]),
    "See (eq. 1); Newton's law don't fail!",
  );
  assert.equal(
    joinEnglishFragments(['He said "', "array[", "0", "]", ":", "ready", "?"]),
    'He said "array[0]: ready?',
  );

  const raw = [
    {
      id: "p1",
      english: "non-",
      chinese: "非凸优化，无需约束。",
      offset_ms: 1000,
      translation_group: ["p1", "p2", "p3"],
    },
    { id: "p2", english: "convex optimization", chinese: "", offset_ms: 2000 },
    { id: "p3", english: ", without constraints.", chinese: "", offset_ms: 3000 },
  ];
  const snapshot = JSON.stringify(raw);
  const visible = displaySegments(raw);
  assert.equal(visible.length, 1);
  assert.equal(visible[0].english, "non-convex optimization, without constraints.");
  assert.equal(visible[0].chinese, "非凸优化，无需约束。");
  assert.equal(JSON.stringify(raw), snapshot);
});

test("applyReloadTranslationErrors excludes covered group members and flags only uncovered untranslated rows", async () => {
  const reloaded = applyReloadTranslationErrors([
    {
      id: "p1",
      english: "Part 1",
      chinese: "整句译文",
      translation_group: ["p1", "p2", "p3"],
    },
    { id: "p2", english: "Part 2", chinese: "", translation_group: [] },
    { id: "p3", english: "Part 3", chinese: "", translation_group: [] },
    { id: "u1", english: "Untranslated", chinese: "", translation_group: [] },
    { id: "t1", english: "Translated", chinese: "已译", translation_group: [] },
    {
      id: "e1",
      english: "Empty anchor",
      chinese: "",
      translation_group: ["e1", "e2"],
    },
    { id: "e2", english: "Uncovered follower", chinese: "", translation_group: [] },
  ]);

  assert.deepEqual(
    reloaded.map((r) => [r.id, r.translationError]),
    [
      ["p1", false],
      ["p2", false],
      ["p3", false],
      ["u1", true],
      ["t1", false],
      ["e1", true],
      ["e2", true],
    ],
  );

  const hookSource = await readFile(
    new URL("../hooks/use-classroom.ts", import.meta.url),
    "utf8",
  );
  assert.match(hookSource, /applyReloadTranslationErrors\(data\.segments\)/);
});
