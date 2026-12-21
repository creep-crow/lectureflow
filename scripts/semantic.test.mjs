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

test("displaySegments preserves 100% object identity on 1,000 unchanged historical grouped rows when appending to 2,000 segments", () => {
  const rows = [];
  for (let i = 0; i < 1000; i++) {
    const a = `g${i}-a`;
    const b = `g${i}-b`;
    rows.push(
      {
        id: a,
        english: `First half of sentence ${i}.`,
        chinese: `第 ${i} 句完整中文翻译。`,
        offset_ms: i * 4000,
        translation_group: [a, b],
      },
      {
        id: b,
        english: `Second half of sentence ${i}.`,
        chinese: "",
        offset_ms: i * 4000 + 2000,
        translation_group: [],
      },
    );
  }
  const before = displaySegments(rows);
  assert.equal(before.length, 1000);

  // Append one new segment (simulating live transcription append)
  const appended = [
    ...rows,
    {
      id: "seg-2000",
      english: "A brand new live utterance.",
      chinese: "",
      offset_ms: 4_000_000,
    },
  ];
  const after = displaySegments(appended);
  assert.equal(after.length, 1001);

  let churnCount = 0;
  for (let i = 0; i < 1000; i++) {
    if (after[i] !== before[i]) churnCount++;
  }
  assert.equal(
    churnCount,
    0,
    `expected 0% object-identity churn on unchanged grouped rows, got ${churnCount}/1000`,
  );
  assert.equal(after[1000], appended[2000]);

  // Replacing a single member invalidates only that group while keeping all 999 others identical
  const updated = appended.slice();
  updated[1] = { ...updated[1], english: "Revised second half of sentence 0." };
  const afterUpdate = displaySegments(updated);
  assert.notEqual(afterUpdate[0], after[0]);
  assert.equal(
    afterUpdate[0].english,
    "First half of sentence 0. Revised second half of sentence 0.",
  );
  for (let i = 1; i < 1000; i++) {
    assert.equal(afterUpdate[i], after[i]);
  }
});
