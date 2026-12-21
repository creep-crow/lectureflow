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
const { validateGroups, displaySegments } = await import(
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
