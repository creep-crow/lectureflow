import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import ts from "typescript";
const moduleUrl = (code) =>
  "data:text/javascript;base64," + Buffer.from(code).toString("base64");
async function compile(path) {
  return ts.transpileModule(
    await readFile(new URL(path, import.meta.url), "utf8"),
    {
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.ES2022,
      },
    },
  ).outputText;
}
const semanticUrl = moduleUrl(await compile("../lib/semantic-translation.ts"));
const retryAfterUrl = moduleUrl(await compile("../lib/retry-after.ts"));
const { TranslationKeyPool } = await import(
  moduleUrl(
    (await compile("../lib/translation-key-pool.ts")).replace(
      'from "./retry-after"',
      "from " + JSON.stringify(retryAfterUrl),
    ),
  )
);
const {
  FastTranslator,
  DRAFT_CONTEXT_BUDGET,
  completedContext,
  draftContext,
  refinementWindow,
  snapshotMatches,
  applyRefinement,
  hasCompleteSentenceEnding,
  isStandaloneSentence,
} = await import(
    moduleUrl(
      (await compile("../lib/fast-translation.ts"))
        .replace(
          'from "./semantic-translation"',
          "from " + JSON.stringify(semanticUrl),
        )
        .replace(
          'from "./retry-after"',
          "from " + JSON.stringify(retryAfterUrl),
        ),
    )
  );
const { applyReloadTranslationErrors, displaySegments, validateGroups } =
  await import(semanticUrl);
const delay = () => new Promise((r) => setTimeout(r, 5));
function fixture(
  overrides = {},
  initial = [],
  timing = { debounce: 1000, maxWait: 2000 },
) {
  let rows = initial;
  const drafts = [],
    refines = [],
    errors = [],
    counts = [];
  const callbacks = {
    concurrency: () => 2,
    snapshot: () => rows,
    translate: async (f) => "初译" + f.id,
    refine: async (window) => {
      refines.push(window);
      return [
        {
          ids: window.fragments.map((f) => f.id),
          translation: "润色后的连贯译文",
        },
      ];
    },
    onDraft: (f, translation) => {
      drafts.push(f.id);
      rows = rows.map((r) =>
        r.id === f.id
          ? { ...r, chinese: translation, translation_group: [] }
          : r,
      );
    },
    onRefined: async (window, groups) => {
      const next = applyRefinement(rows, window.expected, groups);
      if (next === rows) return false;
      rows = next;
      return true;
    },
    onPending: (...values) => counts.push(values),
    onError: (...values) => errors.push(values),
    ...overrides,
  };
  const translator = new FastTranslator(callbacks, timing);
  return {
    translator,
    drafts,
    refines,
    errors,
    counts,
    rows: () => rows,
    setRows: (value) => { rows = value; },
    append(id, text = "And if") {
      rows = [
        ...rows,
        { id, english: text, chinese: "", offset_ms: rows.length * 1000 },
      ];
      translator.append({ id, text });
    },
  };
}
test("Unfinished fragments request immediately; completed drafts are visible before post-editing", async () => {
  let release;
  const gate = new Promise((r) => {
    release = r;
  });
  const calls = [];
  const f = fixture({
    translate: (fragment) => {
      calls.push(fragment);
      return gate;
    },
  });
  try {
    f.append("a");
    assert.equal(calls.length, 1, "no debounce or sentence-completion wait");
    assert.equal(calls[0].text, "And if");
    release("如果……");
    await delay();
    assert.equal(f.rows()[0].chinese, "如果……");
    assert.equal(f.refines.length, 0);
    await f.translator.finish();
    assert.equal(f.refines[0].drafts[0].translation, "如果……");
    assert.equal(f.rows()[0].chinese, "润色后的连贯译文");
  } finally {
    f.translator.dispose();
  }
});
test("Primary requests run concurrently and a quick later draft is not held behind a slower request", async () => {
  let release;
  const gate = new Promise((r) => {
    release = r;
  });
  let active = 0,
    peak = 0;
  const f = fixture({
    translate: async (fragment) => {
      active++;
      peak = Math.max(peak, active);
      if (fragment.id === "a") await gate;
      active--;
      return "译" + fragment.id;
    },
  });
  try {
    f.append("a");
    f.append("b");
    await delay();
    assert.equal(peak, 2);
    assert.equal(f.rows()[1].chinese, "译b");
    assert.equal(f.rows()[0].chinese, "");
    release();
    await f.translator.finish();
    assert.deepEqual(
      f.refines[0].fragments.map((r) => r.id),
      ["a", "b"],
    );
  } finally {
    release();
    f.translator.dispose();
  }
});
test("Later translations read completed bilingual sentences instead of only raw English", async () => {
  const contexts = [];
  const f = fixture({
    translate: async (fragment, context) => {
      contexts.push(context);
      return "术语译文" + fragment.id;
    },
  });
  try {
    f.append("a", "The natural numbers are contained in the integers.");
    await delay();
    f.append("b", "And these are contained in the rational numbers.");
    await f.translator.finish();
    assert.equal(contexts[1][0].chinese, "术语译文a");
    assert.equal(
      contexts[1][0].english,
      "The natural numbers are contained in the integers.",
    );
  } finally {
    f.translator.dispose();
  }
});
test("Post-editing may merge and later split whole previous groups without losing English or timestamps", () => {
  const rows = ["a", "b", "c"].map((id, i) => ({
    id,
    english: "Raw " + id,
    chinese: "初译" + id,
    offset_ms: i * 1000,
    translation_group: [],
  }));
  const first = refinementWindow(rows, new Set(["a", "b"]));
  const merged = applyRefinement(rows, first.expected, [
    { ids: ["a", "b", "c"], translation: "合并句" },
  ]);
  assert.equal(displaySegments(merged).length, 1);
  const second = refinementWindow(merged, new Set(["c"]));
  assert.deepEqual(second.drafts[0].ids, ["a", "b", "c"]);
  const split = applyRefinement(merged, second.expected, [
    { ids: ["a", "b"], translation: "第一句" },
    { ids: ["c"], translation: "第二句" },
  ]);
  assert.equal(displaySegments(split).length, 2);
  assert.deepEqual(
    split.map((r) => [r.id, r.english, r.offset_ms]),
    rows.map((r) => [r.id, r.english, r.offset_ms]),
  );
  const newer = split.map((r) => ({ ...r, chinese: r.chinese + "更新" }));
  assert.equal(
    applyRefinement(newer, second.expected, [
      { ids: ["a", "b", "c"], translation: "旧结果" },
    ]),
    newer,
  );
});
test("Post-edit failure preserves visible draft translations and supports an explicit retry", async () => {
  let fail = true;
  const f = fixture({
    refine: async (window) => {
      if (fail) throw new Error("offline");
      return [
        { ids: window.fragments.map((r) => r.id), translation: "润色成功" },
      ];
    },
  });
  try {
    f.append("a");
    await f.translator.finish();
    assert.equal(f.rows()[0].chinese, "初译a");
    assert.equal(f.errors[0][2], "refine");
    assert.equal(f.counts.at(-1)[1], false);
    fail = false;
    f.translator.retryRefinement("a");
    await f.translator.finish();
    assert.equal(f.rows()[0].chinese, "润色成功");
  } finally {
    f.translator.dispose();
  }
});
test("Failed primary requests remain retryable; stop drains both stages exactly once", async () => {
  let fail = true,
    calls = 0;
  const f = fixture({
    translate: async () => {
      calls++;
      if (fail) throw new Error("offline");
      return "恢复初译";
    },
  });
  try {
    f.append("a");
    await delay();
    assert.ok(f.translator.has("a"));
    assert.equal(f.errors[0][2], "draft");
    fail = false;
    await Promise.all([f.translator.finish(), f.translator.finish()]);
    assert.equal(calls, 2);
    assert.equal(f.refines.length, 1);
    assert.ok(!f.translator.has("a"));
  } finally {
    f.translator.dispose();
  }
});
test("After save recovery, failed post-edits resume together without retranslating initial drafts", async () => {
  let canSave = false, commits = 0;
  const f = fixture({
    onRefined: async (window, groups) => {
      commits++;
      if (!canSave) throw new Error("初译尚未保存");
      const current = f.rows();
      const next = applyRefinement(current, window.expected, groups);
      if (next === current) return false;
      f.setRows(next);
      return true;
    },
  });
  try {
    f.append("a");
    f.append("b");
    await f.translator.finish();
    assert.equal(f.errors.at(-1)[2], "refine");
    assert.equal(f.drafts.length, 2);
    canSave = true;
    f.translator.retryRefinements(["a", "b"]);
    await f.translator.finish();
    assert.equal(commits, 2);
    assert.equal(f.drafts.length, 2);
    assert.deepEqual(f.rows()[0].translation_group, ["a", "b"]);
    assert.equal(f.counts.at(-1)[1], false);
  } finally {
    f.translator.dispose();
  }
});
test("Disposed classrooms ignore late initial and refinement responses", async () => {
  let release;
  const gate = new Promise((r) => {
    release = r;
  });
  const f = fixture({ translate: () => gate });
  f.append("a");
  f.translator.dispose();
  release("旧课堂初译");
  await delay();
  assert.equal(f.drafts.length, 0);
  let finishRefine;
  const polishGate = new Promise((r) => {
    finishRefine = r;
  });
  const g = fixture({ refine: () => polishGate });
  g.append("b");
  await delay();
  const finishing = g.translator.finish();
  await delay();
  g.translator.dispose();
  finishRefine([{ ids: ["b"], translation: "旧课堂润色" }]);
  await finishing;
  assert.equal(g.rows()[0].chinese, "初译b");
});
test("Context and editing windows are bounded and cannot merge across an untranslated gap", () => {
  const rows = Array.from({ length: 26 }, (_, i) => ({
    id: String(i),
    english: "English " + i,
    chinese: i === 22 ? "" : "译文" + i,
    offset_ms: i * 1000,
    notes: "private",
    apiKey: "secret",
  }));
  const context = completedContext(rows, "25");
  assert.equal(context.length, 8);
  assert.ok(
    context.every((r) => Object.keys(r).join(",") === "english,chinese"),
  );
  const window = refinementWindow(rows, new Set(["23", "24"]));
  assert.deepEqual(
    window.fragments.map((r) => r.id),
    ["23", "24", "25"],
  );
  const bounded = refinementWindow(rows, new Set(["0"]));
  assert.ok(bounded.fragments.length <= 20);
});
test("Automatic post-editing runs after drafts and revisits a previous completed group when speech continues", async () => {
  const f = fixture({}, [], { debounce: 1, maxWait: 10 });
  try {
    f.append("a", "Integers were introduced because");
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(f.refines.length, 1);
    assert.deepEqual(f.rows()[0].translation_group, ["a"]);
    f.append("b", "natural numbers cannot solve x + 1 = 0.");
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(f.refines.length, 2);
    assert.deepEqual(
      f.refines[1].drafts.map((r) => r.translation),
      ["润色后的连贯译文", "初译b"],
    );
    assert.deepEqual(f.rows()[0].translation_group, ["a", "b"]);
    assert.equal(f.rows()[1].chinese, "");
  } finally {
    f.translator.dispose();
  }
});
test("Dirty-only refinement windows keep already-refined units in read-only context and exclude settled neighbours", () => {
  const rows = [
    {
      id: "u0",
      english: "First settled sentence.",
      chinese: "第一句定稿。",
      offset_ms: 0,
      translation_group: ["u0"],
    },
    {
      id: "u1",
      english: "Second settled sentence.",
      chinese: "第二句定稿。",
      offset_ms: 1000,
      translation_group: ["u1"],
    },
    {
      id: "u2",
      english: "Third settled sentence.",
      chinese: "第三句定稿。",
      offset_ms: 2000,
      translation_group: ["u2"],
    },
    {
      id: "u3",
      english: "And now a dirty fragment",
      chinese: "初译u3",
      offset_ms: 3000,
      translation_group: [],
    },
  ];
  const window = refinementWindow(rows, new Set(["u3"]));
  assert.deepEqual(
    window.fragments.map((r) => r.id),
    ["u3"],
  );
  assert.deepEqual(
    window.expected.map((r) => r.id),
    ["u3"],
  );
  assert.deepEqual(
    window.drafts.map((r) => r.id),
    ["u3"],
  );
  assert.deepEqual(window.context, [
    { english: "First settled sentence.", chinese: "第一句定稿。" },
    { english: "Second settled sentence.", chinese: "第二句定稿。" },
    { english: "Third settled sentence.", chinese: "第三句定稿。" },
  ]);

  // Explicit retry of an earlier unit does not pull settled following units into the window.
  const retryWindow = refinementWindow(rows, new Set(["u1"]));
  assert.deepEqual(
    retryWindow.fragments.map((r) => r.id),
    ["u1"],
  );
  assert.deepEqual(retryWindow.context, [
    { english: "First settled sentence.", chinese: "第一句定稿。" },
  ]);
});
test("Standalone complete sentences skip refinement while drafts stay immediate and unfinished clauses still refine", async () => {
  assert.equal(
    isStandaloneSentence("The natural numbers are contained in the integers."),
    true,
  );
  assert.equal(isStandaloneSentence("Does anyone have any questions?"), true);
  assert.equal(isStandaloneSentence('He said, "The proof is complete."'), true);
  assert.equal(
    isStandaloneSentence("natural numbers cannot solve x + 1 = 0."),
    false,
  );
  assert.equal(isStandaloneSentence("Integers were introduced because"), false);
  assert.equal(isStandaloneSentence("So we have..."), false);
  assert.equal(isStandaloneSentence("See Fig."), false);
  assert.equal(isStandaloneSentence("Okay."), false);
  assert.equal(hasCompleteSentenceEnding("See Prof."), false);
  assert.equal(
    hasCompleteSentenceEnding("The proof is complete."),
    true,
  );

  const f = fixture({}, [], { debounce: 1, maxWait: 10 });
  try {
    f.append("s1", "The natural numbers are contained in the integers.");
    await new Promise((r) => setTimeout(r, 20));
    f.append("s2", "Does anyone have any questions?");
    await new Promise((r) => setTimeout(r, 20));
    f.append("s3", "That concludes our proof!");
    await f.translator.finish();
    assert.deepEqual(f.drafts, ["s1", "s2", "s3"]);
    assert.equal(f.refines.length, 0);
    assert.equal(f.rows()[0].chinese, "初译s1");
    assert.equal(f.rows()[1].chinese, "初译s2");
    assert.equal(f.rows()[2].chinese, "初译s3");
  } finally {
    f.translator.dispose();
  }
});
test("Steady pauses never re-emit settled units and still merge split cross-fragment sentences cleanly", async () => {
  const f = fixture(
    {
      refine: async (window) => {
        f.refines.push(window);
        return [
          {
            ids: window.fragments.map((r) => r.id),
            translation: "润色:" + window.fragments.map((r) => r.id).join("+"),
          },
        ];
      },
    },
    [],
    { debounce: 1, maxWait: 10 },
  );
  try {
    f.append("a", "Integers were introduced because");
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(f.refines.length, 1);
    assert.deepEqual(
      f.refines[0].fragments.map((r) => r.id),
      ["a"],
    );

    f.append("b", "natural numbers cannot solve x + 1 = 0.");
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(f.refines.length, 2);
    assert.deepEqual(
      f.refines[1].fragments.map((r) => r.id),
      ["a", "b"],
    );
    assert.deepEqual(f.rows()[0].translation_group, ["a", "b"]);
    assert.equal(f.rows()[0].chinese, "润色:a+b");

    // Next unfinished fragment arrives after the now-complete [a, b] unit:
    // [a, b] must stay immutable in read-only context and never be re-emitted.
    f.append("c", "Now consider a new topic");
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(f.refines.length, 3);
    assert.deepEqual(
      f.refines[2].fragments.map((r) => r.id),
      ["c"],
    );
    assert.deepEqual(f.refines[2].context, [
      {
        english:
          "Integers were introduced because natural numbers cannot solve x + 1 = 0.",
        chinese: "润色:a+b",
      },
    ]);
    assert.equal(f.rows()[0].chinese, "润色:a+b");
    assert.deepEqual(f.rows()[0].translation_group, ["a", "b"]);

    // Continuation of c merges [c, d] while [a, b] remains untouched.
    f.append("d", "which uses rational numbers.");
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(f.refines.length, 4);
    assert.deepEqual(
      f.refines[3].fragments.map((r) => r.id),
      ["c", "d"],
    );
    assert.equal(f.rows()[0].chinese, "润色:a+b");
    assert.deepEqual(f.rows()[2].translation_group, ["c", "d"]);

    // Standalone complete sentence after complete [c, d] skips refinement completely.
    f.append("e", "Every rational number is a ratio of two integers.");
    await f.translator.finish();
    assert.equal(f.refines.length, 4);
    assert.equal(f.rows()[4].chinese, "初译e");
  } finally {
    f.translator.dispose();
  }
});
test("FastTranslator.polish keeps preceding settled units immutable and rejects responses that re-emit them", async () => {
  const initial = [
    {
      id: "a",
      english: "First settled sentence.",
      chinese: "已定稿A。",
      offset_ms: 0,
      translation_group: ["a"],
    },
  ];
  let attempt = 0;
  const f = fixture(
    {
      refine: async (window) => {
        attempt++;
        if (attempt === 1) {
          return [
            { ids: ["a"], translation: "篡改A" },
            { ids: ["b"], translation: "润色B" },
          ];
        }
        return window.fragments.map((r) => ({
          ids: [r.id],
          translation: "润色" + r.id,
        }));
      },
    },
    initial,
    { debounce: 1, maxWait: 10 },
  );
  try {
    f.append("b", "Because x is positive");
    await f.translator.finish();
    assert.equal(f.errors[0][2], "refine");
    assert.equal(f.rows()[0].chinese, "已定稿A。");
    assert.equal(f.rows()[1].chinese, "初译b");

    f.translator.retryRefinement("b");
    await f.translator.finish();
    assert.equal(f.rows()[0].chinese, "已定稿A。");
    assert.equal(f.rows()[1].chinese, "润色b");
  } finally {
    f.translator.dispose();
  }
});
test("Dirty-only refinement preserves unapplied fragments when onRefined returns false and across separated dirty windows", async () => {
  const initial = [
    {
      id: "u0",
      english: "First settled sentence.",
      chinese: "已定稿0。",
      offset_ms: 0,
      translation_group: ["u0"],
    },
    {
      id: "u1",
      english: "First dirty clause",
      chinese: "初译u1",
      offset_ms: 1000,
      translation_group: [],
    },
    {
      id: "u2",
      english: "Middle settled sentence.",
      chinese: "已定稿2。",
      offset_ms: 2000,
      translation_group: ["u2"],
    },
    {
      id: "u3",
      english: "Second dirty clause",
      chinese: "初译u3",
      offset_ms: 3000,
      translation_group: [],
    },
  ];
  let skippedFirst = false;
  const f = fixture(
    {
      refine: async (window) => {
        f.refines.push(window);
        return [
          {
            ids: window.fragments.map((r) => r.id),
            translation: "润色:" + window.fragments.map((r) => r.id).join("+"),
          },
        ];
      },
      onRefined: async (window, groups) => {
        if (!skippedFirst && window.fragments[0].id === "u1") {
          skippedFirst = true;
          // Simulate state drifting on u1 before apply; must NOT clear u1 or u3 from dirty.
          f.setRows(
            f.rows().map((r) =>
              r.id === "u1" ? { ...r, chinese: "更新初译u1" } : r,
            ),
          );
          return false;
        }
        const current = f.rows();
        const next = applyRefinement(current, window.expected, groups);
        if (next === current) return false;
        f.setRows(next);
        return true;
      },
    },
    initial,
    { debounce: 5, maxWait: 20 },
  );
  try {
    f.translator.retryRefinements(["u1", "u3"]);
    await f.translator.finish();
    assert.deepEqual(
      f.refines.map((w) => w.fragments.map((r) => r.id)),
      [["u1"], ["u1"], ["u3"]],
    );
    assert.equal(f.refines[1].drafts[0].translation, "更新初译u1");
    assert.equal(f.rows()[0].chinese, "已定稿0。");
    assert.equal(f.rows()[1].chinese, "润色:u1");
    assert.deepEqual(f.rows()[1].translation_group, ["u1"]);
    assert.equal(f.rows()[2].chinese, "已定稿2。");
    assert.equal(f.rows()[3].chinese, "润色:u3");
    assert.deepEqual(f.rows()[3].translation_group, ["u3"]);
  } finally {
    f.translator.dispose();
  }
});
test("Snapshot drift during async onRefined retains dirty IDs and retries automatically", async () => {
  let drifted = false;
  let attempts = 0;
  const f = fixture(
    {
      onRefined: async (window, groups) => {
        attempts++;
        if (!drifted) {
          drifted = true;
          // Simulate state drifting while drainSaves() is awaiting.
          await delay();
          f.setRows(
            f.rows().map((r) =>
              r.id === "a" ? { ...r, chinese: "更新后的初译a" } : r,
            ),
          );
          const next = applyRefinement(f.rows(), window.expected, groups);
          if (next === f.rows()) return false;
          f.setRows(next);
          return true;
        }
        const current = f.rows();
        const next = applyRefinement(current, window.expected, groups);
        if (next === current) return false;
        f.setRows(next);
        return true;
      },
    },
    [],
    { debounce: 5, maxWait: 20 },
  );
  try {
    f.append("a", "First clause");
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(attempts, 2);
    assert.equal(f.refines.length, 2);
    assert.equal(f.refines[1].drafts[0].translation, "更新后的初译a");
    assert.deepEqual(f.rows()[0].translation_group, ["a"]);
    assert.equal(f.rows()[0].chinese, "润色后的连贯译文");
  } finally {
    f.translator.dispose();
  }
});
test("finish() bounds retries if onRefined repeatedly returns false, clears busy state, and supports manual retry", async () => {
  let attempts = 0;
  let allowApply = false;
  const f = fixture(
    {
      onRefined: async (window, groups) => {
        attempts++;
        if (!allowApply) return false;
        const current = f.rows();
        const next = applyRefinement(current, window.expected, groups);
        if (next === current) return false;
        f.setRows(next);
        return true;
      },
    },
    [],
    { debounce: 5, maxWait: 20 },
  );
  try {
    f.append("a", "First clause");
    await f.translator.finish();
    assert.equal(attempts, 3);
    assert.equal(f.rows()[0].chinese, "初译a");
    assert.equal(f.errors.length, 1);
    assert.deepEqual(f.errors[0][1], ["a"]);
    assert.equal(f.errors[0][2], "refine");
    assert.deepEqual(f.counts.at(-1), [0, false]);

    await new Promise((r) => setTimeout(r, 60));
    assert.equal(attempts, 3);
    assert.deepEqual(f.counts.at(-1), [0, false]);

    f.setRows(
      f.rows().map((r) => (r.id === "a" ? { ...r, chinese: "最新初译a" } : r)),
    );
    allowApply = true;
    f.translator.retryRefinement("a");
    await f.translator.finish();
    assert.equal(attempts, 4);
    assert.equal(f.refines.at(-1).drafts[0].translation, "最新初译a");
    assert.equal(f.rows()[0].chinese, "润色后的连贯译文");
    assert.deepEqual(f.rows()[0].translation_group, ["a"]);
    assert.deepEqual(f.counts.at(-1), [0, false]);
  } finally {
    f.translator.dispose();
  }
});
test("Continuous speech honors maxWait while draft tasks remain active", async () => {
  const refineTimes = [];
  let firstDraftDoneAt = 0;
  let activeDrafts = 0;
  let activeAtFirstRefine = 0;
  const f = fixture(
    {
      translate: async (fragment) => {
        activeDrafts++;
        await new Promise((r) => setTimeout(r, 35));
        activeDrafts--;
        if (!firstDraftDoneAt) firstDraftDoneAt = Date.now();
        return "初译" + fragment.id;
      },
      refine: async (window) => {
        if (!refineTimes.length) activeAtFirstRefine = activeDrafts;
        refineTimes.push({
          at: Date.now(),
          ids: window.fragments.map((frag) => frag.id),
        });
        f.refines.push(window);
        return [
          {
            ids: window.fragments.map((frag) => frag.id),
            translation: "润色后的连贯译文",
          },
        ];
      },
    },
    [],
    { debounce: 50, maxWait: 80 },
  );
  try {
    for (let i = 0; i < 8; i++) {
      f.append("s" + i, "Sentence " + i);
      await new Promise((r) => setTimeout(r, 25));
    }
    await f.translator.finish();
    assert.ok(refineTimes.length >= 1, "expected at least one refinement");
    const elapsed = refineTimes[0].at - firstDraftDoneAt;
    assert.ok(
      elapsed < 160,
      `expected first refinement near maxWait (80ms), got ${elapsed}ms`,
    );
    assert.ok(
      activeAtFirstRefine > 0,
      "expected first refinement to run while draft tasks were still active",
    );
    assert.ok(
      refineTimes[0].ids.length < 8,
      "expected refinement to include only already-completed drafts",
    );
  } finally {
    f.translator.dispose();
  }
});

function referenceCompletedContext(rows, beforeId) {
  const before = rows.findIndex((r) => r.id === beforeId);
  const result = [];
  let size = 0;
  for (const row of displaySegments(
    rows.slice(0, Math.max(0, before)),
  ).reverse()) {
    if (!row.chinese) continue;
    const item = { english: row.english, chinese: row.chinese };
    const length = JSON.stringify(item).length;
    if (size + length > 11000 || result.length === 8) break;
    result.unshift(item);
    size += length;
  }
  return result;
}

function referenceRefinementWindow(rows, dirty) {
  const units = displaySegments(rows);
  const first = units.findIndex(
    (r) =>
      r.chinese &&
      (r.translation_group?.length ? r.translation_group : [r.id]).some((id) =>
        dirty.has(id),
      ),
  );
  if (first < 0) return;
  let selected = [];
  let size = 0;
  for (const unit of units.slice(first)) {
    if (!unit.chinese) break;
    const ids = unit.translation_group?.length
      ? unit.translation_group
      : [unit.id];
    const isDirty = ids.some((id) => dirty.has(id));
    if (!isDirty && unit.translation_group?.length) break;
    const sources = ids.map((id) => rows.find((r) => r.id === id));
    const nextSize = sources.reduce((n, r) => n + r.english.length, 0);
    if (
      selected.length + ids.length > 20 ||
      size + nextSize > 12000 ||
      selected.reduce((n, r) => n + r.chinese.length, 0) +
        sources.reduce((n, r) => n + r.chinese.length, 0) >
        32000
    )
      break;
    selected = selected.concat(sources);
    size += nextSize;
    if (selected.some((r) => dirty.has(r.id)) && selected.length >= 12) break;
  }
  if (!selected.length || !selected.some((r) => dirty.has(r.id))) return;
  return {
    fragments: selected.map((r) => ({ id: r.id, text: r.english })),
    expected: selected.map((r) => ({
      id: r.id,
      english: r.english,
      chinese: r.chinese,
      translation_group: r.translation_group || [],
      speaker: r.speaker?.trim() || null,
    })),
    drafts: selected
      .filter((r) => r.chinese)
      .map((r) => ({
        id: r.id,
        ids: r.translation_group?.length ? r.translation_group : [r.id],
        translation: r.chinese,
      })),
    context: referenceCompletedContext(rows, selected[0].id),
  };
}

function referenceSnapshotMatches(rows, expected) {
  return expected.every((prior) => {
    const row = rows.find((r) => r.id === prior.id);
    return (
      !!row &&
      row.english === prior.english &&
      row.chinese === prior.chinese &&
      JSON.stringify(row.translation_group || []) ===
        JSON.stringify(prior.translation_group || []) &&
      (prior.speaker === undefined ||
        (row.speaker?.trim() || null) === (prior.speaker?.trim() || null))
    );
  });
}

test("completedContext matches full-history displaySegments across grouped rows, boundaries, and size limits", () => {
  const rows = [
    { id: "s0", english: "Zero", chinese: "零", translation_group: [] },
    {
      id: "s1",
      english: "One",
      chinese: "一和二",
      translation_group: ["s1", "s2"],
    },
    { id: "s2", english: "Two", chinese: "", translation_group: [] },
    { id: "s3", english: "Three", chinese: "", translation_group: [] },
    {
      id: "s4",
      english: "Four",
      chinese: "四五六",
      translation_group: ["s4", "s5", "s6"],
    },
    { id: "s5", english: "Five", chinese: "", translation_group: [] },
    { id: "s6", english: "Six", chinese: "", translation_group: [] },
    { id: "s7", english: "Seven", chinese: "七", translation_group: [] },
  ];
  for (const beforeId of ["missing", "s0", "s1", "s2", "s3", "s5", "s7"]) {
    assert.deepEqual(
      completedContext(rows, beforeId),
      referenceCompletedContext(rows, beforeId),
      `mismatch for beforeId=${beforeId}`,
    );
  }
  assert.deepEqual(completedContext(rows, "missing"), []);
  assert.deepEqual(completedContext(rows, "s0"), []);
  // Mid-group beforeId leaves the anchor English unjoined when a group member is outside the prefix.
  assert.deepEqual(completedContext(rows, "s5").at(-1), {
    english: "Four",
    chinese: "四五六",
  });

  // 11000-character serialized limit stops before exceeding the budget.
  const largeRows = Array.from({ length: 10 }, (_, i) => ({
    id: "l" + i,
    english: "E".repeat(1800) + i,
    chinese: "中".repeat(1800) + i,
    translation_group: [],
  }));
  assert.deepEqual(
    completedContext(largeRows, "l9"),
    referenceCompletedContext(largeRows, "l9"),
  );
  assert.ok(completedContext(largeRows, "l9").length < 8);
});

test("refinementWindow matches full-history displaySegments for non-anchor dirty IDs, untranslated gaps, retry fallback, and size caps", () => {
  // Grouped rows + untranslated gap + non-anchor dirty IDs.
  const rows = [
    { id: "r0", english: "E0", chinese: "C0", translation_group: ["r0", "r1"] },
    { id: "r1", english: "E1", chinese: "", translation_group: [] },
    { id: "r2", english: "E2", chinese: "C2", translation_group: ["r2", "r3"] },
    { id: "r3", english: "E3", chinese: "", translation_group: [] },
    { id: "r4", english: "E4", chinese: "", translation_group: [] },
    { id: "r5", english: "E5", chinese: "C5", translation_group: ["r5", "r6"] },
    { id: "r6", english: "E6", chinese: "", translation_group: [] },
    { id: "r7", english: "E7", chinese: "C7", translation_group: [] },
    { id: "r8", english: "E8", chinese: "C8", translation_group: [] },
  ];
  for (const dirtyIds of [
    [],
    ["missing"],
    ["r4"],
    ["r4", "r6"],
    ["r1"],
    ["r3"],
    ["r6"],
    ["r7"],
    ["r8"],
    ["r1", "r8"],
  ]) {
    const dirty = new Set(dirtyIds);
    assert.deepEqual(
      refinementWindow(rows, dirty),
      referenceRefinementWindow(rows, dirty),
      `mismatch for dirty=${dirtyIds.join(",")}`,
    );
  }

  // Older large group consumes the 20-segment window -> retries from dirty unit with full context.
  const largeGroupIds = Array.from({ length: 16 }, (_, i) => "g" + i);
  const retryRows = [
    { id: "ctx0", english: "Prior", chinese: "前文", translation_group: [] },
    ...largeGroupIds.map((id, i) => ({
      id,
      english: "Old " + i,
      chinese: i === 0 ? "旧大组" : "",
      translation_group: i === 0 ? largeGroupIds : [],
    })),
    ...Array.from({ length: 6 }, (_, i) => ({
      id: "d" + i,
      english: "Dirty " + i,
      chinese: i === 0 ? "新组" : "",
      translation_group: i === 0 ? ["d0", "d1", "d2", "d3", "d4", "d5"] : [],
    })),
    { id: "tail", english: "Tail", chinese: "尾部", translation_group: [] },
  ];
  const retryWin = refinementWindow(retryRows, new Set(["d3"]));
  const expectedRetryWin = referenceRefinementWindow(
    retryRows,
    new Set(["d3"]),
  );
  assert.deepEqual(retryWin, expectedRetryWin);
  assert.equal(retryWin.fragments[0].id, "d0");
  assert.equal(retryWin.context.at(-1).chinese, "旧大组");

  // English (12000) and Chinese (32000) character caps.
  const engCapRows = Array.from({ length: 8 }, (_, i) => ({
    id: "e" + i,
    english: "A".repeat(4500),
    chinese: "译" + i,
    translation_group: [],
  }));
  assert.deepEqual(
    refinementWindow(engCapRows, new Set(["e5"])),
    referenceRefinementWindow(engCapRows, new Set(["e5"])),
  );

  const zhCapRows = Array.from({ length: 8 }, (_, i) => ({
    id: "z" + i,
    english: "En " + i,
    chinese: "中".repeat(12000),
    translation_group: [],
  }));
  assert.deepEqual(
    refinementWindow(zhCapRows, new Set(["z5"])),
    referenceRefinementWindow(zhCapRows, new Set(["z5"])),
  );
});

test("snapshotMatches matches linear scan semantics across tail, head, mutated, and missing rows", () => {
  const rows = Array.from({ length: 30 }, (_, i) => ({
    id: "m" + i,
    english: "En " + i,
    chinese: i % 3 === 0 ? "译" + i : "",
    translation_group: i % 3 === 0 ? ["m" + i, "m" + (i + 1)] : [],
  }));
  const tailExpected = rows.slice(24).map((r) => ({
    id: r.id,
    english: r.english,
    chinese: r.chinese,
    translation_group: r.translation_group,
  }));
  const headExpected = rows.slice(0, 3).map((r) => ({
    id: r.id,
    english: r.english,
    chinese: r.chinese,
    translation_group: r.translation_group,
  }));
  const cases = [
    [],
    tailExpected,
    headExpected,
    [
      ...tailExpected.slice(0, -1),
      { ...tailExpected.at(-1), english: "Changed English" },
    ],
    [
      ...tailExpected.slice(0, -1),
      { ...tailExpected.at(-1), chinese: "changed" },
    ],
    [
      { ...headExpected[0], translation_group: ["m0"] },
      ...headExpected.slice(1),
    ],
    [...tailExpected, { id: "missing", english: "", chinese: "", translation_group: [] }],
  ];
  for (const expected of cases) {
    assert.equal(
      snapshotMatches(rows, expected),
      referenceSnapshotMatches(rows, expected),
    );
  }
});

test("Continuous speech spanning 7.5x maxWait executes multiple single-flight refinement batches while drafts remain active", async () => {
  let activeRefines = 0;
  let peakActiveRefines = 0;
  let activeDrafts = 0;
  let refinesDuringActiveDrafts = 0;

  const maxWait = 60;
  const f = fixture(
    {
      concurrency: () => 2,
      translate: async (fragment) => {
        activeDrafts++;
        try {
          await new Promise((r) => setTimeout(r, 25));
          return "初译" + fragment.id;
        } finally {
          activeDrafts--;
        }
      },
      refine: async (window) => {
        activeRefines++;
        peakActiveRefines = Math.max(peakActiveRefines, activeRefines);
        if (activeDrafts > 0) refinesDuringActiveDrafts++;
        try {
          await new Promise((r) => setTimeout(r, 15));
          f.refines.push(window);
          return [
            {
              ids: window.fragments.map((r) => r.id),
              translation: "润色-" + window.fragments[0].id,
            },
          ];
        } finally {
          activeRefines--;
        }
      },
    },
    [],
    { debounce: 30, maxWait },
  );

  try {
    // Emit continuous unfinished clauses every 15ms for ~450ms (7.5x maxWait) so draft tasks stay active
    const totalSegments = 30;
    for (let i = 0; i < totalSegments; i++) {
      f.append(`c${i}`, `continuing lecture clause number ${i}`);
      await new Promise((r) => setTimeout(r, 15));
    }

    assert.ok(
      f.refines.length >= 2,
      `expected multiple refinement batches during continuous speech, got ${f.refines.length}`,
    );
    assert.equal(
      peakActiveRefines,
      1,
      "refinement must remain strictly single-flight",
    );
    assert.ok(
      refinesDuringActiveDrafts >= 1,
      "expected at least one refinement batch to run while draft tasks were active",
    );

    await f.translator.finish();
    assert.equal(f.errors.length, 0);
  } finally {
    f.translator.dispose();
  }
});

test("completedContext and refinementWindow stay bounded as transcript length grows from 500 to 2,000 segments", () => {
  function buildRows(n) {
    const rows = [];
    for (let i = 0; i < n; i += 2) {
      rows.push(
        {
          id: `s${i}`,
          english: `Lecture segment ${i} explaining mathematical structures.`,
          chinese: `第 ${i} 段关于数学结构的讲解。`,
          offset_ms: i * 2000,
          translation_group: [`s${i}`, `s${i + 1}`],
        },
        {
          id: `s${i + 1}`,
          english: `Continuation of segment ${i}.`,
          chinese: "",
          offset_ms: (i + 1) * 2000,
          translation_group: [],
        },
      );
    }
    return rows;
  }

  const rows500 = buildRows(500);
  const rows2000 = buildRows(2000);
  const dirty500 = new Set(["s498", "s499"]);
  const dirty2000 = new Set(["s1998", "s1999"]);

  // Warmup
  for (let i = 0; i < 50; i++) {
    completedContext(rows500, "s499");
    refinementWindow(rows500, dirty500);
    completedContext(rows2000, "s1999");
    refinementWindow(rows2000, dirty2000);
  }

  const iterations = 500;
  const start500 = performance.now();
  for (let i = 0; i < iterations; i++) {
    const ctx = completedContext(rows500, "s499");
    const win = refinementWindow(rows500, dirty500);
    assert.equal(ctx.length, 8);
    assert.ok(win && win.fragments.length <= 20);
  }
  const elapsed500 = performance.now() - start500;

  const start2000 = performance.now();
  for (let i = 0; i < iterations; i++) {
    const ctx = completedContext(rows2000, "s1999");
    const win = refinementWindow(rows2000, dirty2000);
    assert.equal(ctx.length, 8);
    assert.ok(win && win.fragments.length <= 20);
  }
  const elapsed2000 = performance.now() - start2000;

  // Constant-time tail lookups should remain well under 3x even across a 4x transcript size jump
  assert.ok(
    elapsed2000 < Math.max(elapsed500 * 3, 50),
    `expected constant-time tail lookups: 500-seg=${elapsed500.toFixed(2)}ms, 2000-seg=${elapsed2000.toFixed(2)}ms`,
  );
});

test("Segments completing draft translation during FastTranslator.finish() are rescheduled for refinement instead of stranded", async () => {
  let releaseRefineA;
  const refineAGate = new Promise((r) => {
    releaseRefineA = r;
  });
  let releaseDraftB;
  const draftBGate = new Promise((r) => {
    releaseDraftB = r;
  });
  let refineCalls = 0;
  const f = fixture(
    {
      translate: async (fragment) => {
        if (fragment.id === "b") return await draftBGate;
        return "初译" + fragment.id;
      },
      refine: async (window) => {
        refineCalls++;
        f.refines.push(window);
        if (refineCalls === 1) {
          await refineAGate;
        }
        return [
          {
            ids: window.fragments.map((r) => r.id),
            translation: "润色" + window.fragments.map((r) => r.id).join("+"),
          },
        ];
      },
    },
    [],
    { debounce: 25, maxWait: 50 },
  );
  try {
    // Session 1: segment "a" completes draft and enters finish() polishing.
    f.append("a", "This happens because");
    await delay();
    const finishing = f.translator.finish();
    await delay();
    assert.equal(refineCalls, 1);

    // User resumes recording while finish() is polishing "a": segment "b" arrives.
    f.append("b", "the radius changes.");
    await delay();

    // "a" finishes polishing while "b" completes its draft; "b" must be refined
    // (either during finish() or via finish().finally() rescheduling) and never stranded.
    releaseRefineA();
    await Promise.resolve();
    releaseDraftB("初译b");
    await finishing;
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(refineCalls, 2, "segment b must be refined and not stranded");
    assert.equal(f.rows()[0].chinese, "润色a+b");
    assert.deepEqual(f.rows()[0].translation_group, ["a", "b"]);
  } finally {
    releaseRefineA?.();
    releaseDraftB?.("初译b");
    f.translator.dispose();
  }
});
test("Concurrent draft dispatch supplies in-flight English lookback in source order (S3a)", async () => {
  for (const concurrency of [2, 3, 4, 5, 6]) {
    const gates = new Map();
    const seen = new Map();
    const f = fixture({
      concurrency: () => concurrency,
      translate: (fragment, context, lookback) => {
        seen.set(fragment.id, { context, lookback });
        return new Promise((resolve) => {
          gates.set(fragment.id, resolve);
        });
      },
    });
    try {
      const clauses = Array.from(
        { length: concurrency },
        (_, i) => `Clause ${i + 1} with negation and term ${i + 1}.`,
      );
      clauses.forEach((text, i) => f.append(`seg-${i + 1}`, text));
      assert.equal(
        seen.size,
        concurrency,
        `all ${concurrency} fragments should dispatch immediately in parallel`,
      );
      for (let i = 0; i < concurrency; i++) {
        const entry = seen.get(`seg-${i + 1}`);
        assert.deepEqual(entry.context, []);
        assert.deepEqual(
          entry.lookback,
          clauses.slice(0, i),
          `concurrency=${concurrency} seg-${i + 1} should see all preceding in-flight clauses`,
        );
      }
      for (const [id, resolve] of gates) resolve(`译文-${id}`);
      await f.translator.finish();
    } finally {
      for (const resolve of gates.values()) resolve("cleanup");
      f.translator.dispose();
    }
  }
});

test("Out-of-order completion preserves row order, combines completed and in-flight lookback, and refines cleanly (S3b)", async () => {
  const gates = new Map();
  const seen = new Map();
  const f = fixture({
    concurrency: () => 3,
    translate: (fragment, context, lookback) => {
      seen.set(fragment.id, { context, lookback });
      return new Promise((resolve) => {
        gates.set(fragment.id, resolve);
      });
    },
    refine: async (window) => {
      f.refines.push(window);
      return [
        {
          ids: window.fragments.slice(0, 2).map((r) => r.id),
          translation: "合并一二句",
        },
        {
          ids: window.fragments.slice(2).map((r) => r.id),
          translation: "润色第三句",
        },
      ];
    },
  });
  try {
    f.append("seg-1", "Do not assume the matrix is invertible");
    f.append("seg-2", "unless its determinant is non-zero");
    f.append("seg-3", "because singular matrices have no inverse.");
    assert.deepEqual(seen.get("seg-1"), { context: [], lookback: [] });
    assert.deepEqual(seen.get("seg-2"), {
      context: [],
      lookback: ["Do not assume the matrix is invertible"],
    });
    assert.deepEqual(seen.get("seg-3"), {
      context: [],
      lookback: [
        "Do not assume the matrix is invertible",
        "unless its determinant is non-zero",
      ],
    });

    // Complete seg-2 first while seg-1 and seg-3 remain in-flight.
    gates.get("seg-2")("除非它的行列式不为零");
    await delay();
    assert.deepEqual(
      f.rows().map((r) => [r.id, r.chinese]),
      [
        ["seg-1", ""],
        ["seg-2", "除非它的行列式不为零"],
        ["seg-3", ""],
      ],
    );

    // Dispatching seg-4 should see seg-2 in completed context and seg-1, seg-3 in lookback.
    f.append("seg-4", "Let us check an example now.");
    assert.deepEqual(seen.get("seg-4"), {
      context: [
        {
          english: "unless its determinant is non-zero",
          chinese: "除非它的行列式不为零",
        },
      ],
      lookback: [
        "Do not assume the matrix is invertible",
        "because singular matrices have no inverse.",
      ],
    });

    // Finish remaining requests out of order: seg-4, then seg-3, then seg-1.
    gates.get("seg-4")("现在我们来看一个例子。");
    gates.get("seg-3")("因为奇异矩阵没有逆矩阵。");
    gates.get("seg-1")("不要假设该矩阵是可逆的");
    await f.translator.finish();

    assert.deepEqual(
      f.rows().map((r) => r.id),
      ["seg-1", "seg-2", "seg-3", "seg-4"],
    );
    assert.deepEqual(
      f.refines.map((w) => w.fragments.map((r) => r.id)),
      [["seg-1", "seg-2", "seg-3"]],
    );
    assert.deepEqual(f.rows()[0].translation_group, ["seg-1", "seg-2"]);
    assert.equal(f.rows()[0].chinese, "合并一二句");
    assert.equal(f.rows()[1].chinese, "");
    assert.deepEqual(f.rows()[2].translation_group, ["seg-3"]);
    assert.equal(f.rows()[2].chinese, "润色第三句");
    assert.deepEqual(f.rows()[3].translation_group, []);
    assert.equal(f.rows()[3].chinese, "现在我们来看一个例子。");
  } finally {
    for (const resolve of gates.values()) resolve("cleanup");
    f.translator.dispose();
  }
});

test("draftContext excludes merged non-anchor rows from lookback, strips private fields, and enforces combined budget", () => {
  const rows = [
    {
      id: "s0",
      english: "Zero",
      chinese: "零",
      translation_group: [],
      notes: "private-note",
      apiKey: "secret-key",
    },
    {
      id: "s1",
      english: "One",
      chinese: "一和二",
      translation_group: ["s1", "s2"],
    },
    { id: "s2", english: "Two", chinese: "", translation_group: [] },
    {
      id: "s3",
      english: "Three in flight",
      chinese: "",
      translation_group: [],
      notes: "private-note-3",
      apiKey: "secret-key-3",
    },
    { id: "s4", english: "   ", chinese: "", translation_group: [] },
    { id: "s5", english: "Four target", chinese: "", translation_group: [] },
  ];
  const ctx = draftContext(rows, "s5");
  assert.deepEqual(ctx.completed, [
    { english: "Zero", chinese: "零" },
    { english: "One Two", chinese: "一和二" },
  ]);
  assert.deepEqual(ctx.lookback, ["Three in flight"]);
  assert.ok(
    ctx.completed.every((r) => Object.keys(r).join(",") === "english,chinese"),
  );
  assert.ok(!JSON.stringify(ctx).includes("private-note"));
  assert.ok(!JSON.stringify(ctx).includes("secret-key"));

  // Combined 8-item and 11,000-character budget across completed and lookback.
  const mixedMany = Array.from({ length: 12 }, (_, i) => ({
    id: `m${i}`,
    english: `English ${i}`,
    chinese: i % 2 === 0 ? `译文${i}` : "",
    translation_group: [],
  }));
  const boundedCount = draftContext(mixedMany, "m11");
  assert.equal(boundedCount.completed.length + boundedCount.lookback.length, 8);

  const largeMixed = Array.from({ length: 10 }, (_, i) => ({
    id: `b${i}`,
    english: "E".repeat(2500) + i,
    chinese: i % 2 === 0 ? "中".repeat(2500) + i : "",
    translation_group: [],
  }));
  const boundedChars = draftContext(largeMixed, "b9");
  const combinedSerialized =
    JSON.stringify(boundedChars.completed).length +
    JSON.stringify(boundedChars.lookback).length;
  assert.ok(combinedSerialized <= DRAFT_CONTEXT_BUDGET);
  assert.ok(boundedChars.completed.length + boundedChars.lookback.length < 8);
});

test("draftContext subtracts serialized glossary size for plain, multiline, whitespace-only, and oversized glossaries", () => {
  const rows = Array.from({ length: 10 }, (_, i) => ({
    id: `g${i}`,
    english: "E".repeat(1107) + i,
    chinese: i % 2 === 0 ? "中".repeat(500) + i : "",
    translation_group: [],
  }));
  const targetId = "g9";

  const withoutGlossary = draftContext(rows, targetId);
  const withoutSerialized =
    JSON.stringify(withoutGlossary.completed).length +
    JSON.stringify(withoutGlossary.lookback).length;
  assert.ok(
    withoutSerialized > 10975 && withoutSerialized <= DRAFT_CONTEXT_BUDGET,
    `expected baseline context near budget, got ${withoutSerialized}`,
  );

  // Whitespace-only glossary matches omitting glossary.
  const whitespaceGlossary = draftContext(rows, targetId, "   \n\t  ");
  assert.deepEqual(whitespaceGlossary, withoutGlossary);

  // 1,024-character plain glossary would overflow 12,000 without subtraction,
  // and must stay <= DRAFT_CONTEXT_BUDGET (and <= 12,000) with subtraction.
  const plainGlossary = "A".repeat(1024);
  const plainCtx = draftContext(rows, targetId, plainGlossary);
  const plainContextSize = JSON.stringify(plainCtx.completed).length;
  const plainLookbackSize = plainCtx.lookback.length
    ? JSON.stringify(plainCtx.lookback).length
    : 0;
  const plainGlossarySize = JSON.stringify(plainGlossary).length;
  assert.equal(plainGlossarySize, 1026);
  assert.ok(withoutSerialized + plainGlossarySize > 12000);
  assert.ok(
    plainContextSize + plainLookbackSize + plainGlossarySize <=
      DRAFT_CONTEXT_BUDGET,
  );
  assert.ok(plainContextSize + plainLookbackSize + plainGlossarySize <= 12000);
  assert.ok(plainContextSize + plainLookbackSize < withoutSerialized);

  // 1,024-character multiline glossary (escaped \n characters expand serialized JSON length).
  const multilineGlossary = Array.from({ length: 64 }, (_, i) =>
    `T${String(i).padStart(2, "0")}=${"x".repeat(12)}`,
  )
    .join("\n")
    .slice(0, 1024);
  assert.equal(multilineGlossary.length, 1024);
  const trimmedMultiline = multilineGlossary.trim();
  const multilineGlossarySize = JSON.stringify(trimmedMultiline).length;
  assert.ok(multilineGlossarySize > 1026);
  const multilineCtx = draftContext(rows, targetId, multilineGlossary);
  const multilineContextSize = JSON.stringify(multilineCtx.completed).length;
  const multilineLookbackSize = multilineCtx.lookback.length
    ? JSON.stringify(multilineCtx.lookback).length
    : 0;
  assert.ok(
    multilineContextSize + multilineLookbackSize + multilineGlossarySize <=
      DRAFT_CONTEXT_BUDGET,
  );
  assert.ok(
    multilineContextSize + multilineLookbackSize + multilineGlossarySize <= 12000,
  );

  // Oversized glossary clamps budget to 0 and returns empty completed and lookback arrays.
  const oversizedGlossary = "Q".repeat(DRAFT_CONTEXT_BUDGET);
  const clampedCtx = draftContext(rows, targetId, oversizedGlossary);
  assert.deepEqual(clampedCtx, { completed: [], lookback: [] });
});

test("FastTranslator passes callbacks.glossary into draftContext to bound dispatched draft payloads", async () => {
  const initial = Array.from({ length: 8 }, (_, i) => ({
    id: `p${i}`,
    english: "E".repeat(1107) + i,
    chinese: i % 2 === 0 ? "中".repeat(500) + i : "",
    translation_group: [],
    offset_ms: i * 1000,
  }));
  const multilineGlossary = Array.from({ length: 64 }, (_, i) =>
    `K${String(i).padStart(2, "0")}:${"v".repeat(12)}`,
  )
    .join("\n")
    .slice(0, 1024);
  let activeGlossary = multilineGlossary;
  let glossaryReads = 0;
  const observed = [];

  const f = fixture(
    {
      glossary: () => {
        glossaryReads += 1;
        return activeGlossary;
      },
      translate: async (fragment, context, lookback, glossary) => {
        observed.push({ id: fragment.id, context, lookback, glossary });
        return "初译" + fragment.id;
      },
    },
    initial,
  );

  try {
    f.append("target-1", "First target sentence.");
    await delay();
    assert.equal(observed.length, 1);
    assert.equal(glossaryReads, 1);
    const first = observed[0];
    assert.equal(first.glossary, multilineGlossary);
    const glossarySize = JSON.stringify(multilineGlossary.trim()).length;
    const firstCombined =
      JSON.stringify(first.context).length +
      (first.lookback.length ? JSON.stringify(first.lookback).length : 0) +
      glossarySize;
    assert.ok(firstCombined <= DRAFT_CONTEXT_BUDGET);
    assert.ok(firstCombined <= 12000);

    // Updating the glossary getter dynamically applies to subsequent draft requests.
    activeGlossary = "Z".repeat(DRAFT_CONTEXT_BUDGET);
    f.append("target-2", "Second target sentence.");
    await delay();
    assert.equal(observed.length, 2);
    assert.equal(glossaryReads, 2);
    assert.equal(observed[1].glossary, activeGlossary);
    assert.deepEqual(observed[1].context, []);
    assert.deepEqual(observed[1].lookback, []);
  } finally {
    f.translator.dispose();
  }
});
test("Re-marking an unfinished fragment dirty while polish() is in flight preserves dirty state for continuation merge", async () => {
  let releaseFirstOnRefined;
  const firstOnRefinedStarted = new Promise((resolve) => {
    releaseFirstOnRefined = resolve;
  });
  let unblockFirstOnRefined;
  const firstOnRefinedGate = new Promise((resolve) => {
    unblockFirstOnRefined = resolve;
  });
  let onRefinedCalls = 0;

  const f = fixture(
    {
      refine: async (window) => {
        f.refines.push(window);
        return [
          {
            ids: window.fragments.map((r) => r.id),
            translation: `润色(${window.fragments.map((r) => r.id).join("+")})`,
          },
        ];
      },
      onRefined: async (window, groups) => {
        onRefinedCalls++;
        if (onRefinedCalls === 1) {
          releaseFirstOnRefined();
          await firstOnRefinedGate;
        }
        const current = f.rows();
        const next = applyRefinement(current, window.expected, groups);
        if (next === current) return false;
        f.setRows(next);
        return true;
      },
    },
    [],
    { debounce: 5, maxWait: 20 },
  );

  try {
    f.append("a", "In this proof we derive the bound because");
    await firstOnRefinedStarted;

    // While polish(["a"]) is suspended inside onRefined, the continuation arrives and finishes drafting.
    f.append("b", "the resulting inequality governs convergence.");
    await delay(10);

    // Now let polish(["a"]) finish; "a" must remain dirty so a subsequent polish merges ["a", "b"].
    unblockFirstOnRefined();
    await f.translator.finish();

    assert.deepEqual(
      f.refines.map((w) => w.fragments.map((r) => r.id)),
      [["a"], ["a", "b"]],
    );
    assert.deepEqual(f.rows()[0].translation_group, ["a", "b"]);
    assert.equal(f.rows()[0].chinese, "润色(a+b)");
    assert.equal(f.rows()[1].chinese, "");
    assert.deepEqual(f.rows()[1].translation_group, []);
  } finally {
    f.translator.dispose();
  }
});

test("Standalone drafts failing fidelity validation route to refinement while valid standalone drafts still skip refinement", async () => {
  // 1. Plain-string corrupted standalone draft (polarity dropped) triggers refinement
  const f1 = fixture(
    {
      translate: async (fragment) =>
        fragment.id === "u1" ? "超过 0.25 毫克。" : "不要超过 0.25 毫克。",
      refine: async (window) => {
        f1.refines.push(window);
        return [
          {
            ids: window.fragments.map((r) => r.id),
            translation: "不要超过 0.25 毫克。",
          },
        ];
      },
    },
    [],
    { debounce: 1, maxWait: 10 },
  );
  try {
    f1.append("u1", "Do not exceed 0.25 mg.");
    await f1.translator.finish();
    assert.equal(f1.refines.length, 1, "corrupted standalone draft must trigger refinement");
    assert.deepEqual(
      f1.refines[0].fragments.map((r) => r.id),
      ["u1"],
    );
    assert.equal(f1.rows()[0].chinese, "不要超过 0.25 毫克。");

    // Subsequent valid standalone sentence skips refinement with zero extra calls
    f1.append("u2", "Do not exceed 0.25 mg.");
    await f1.translator.finish();
    assert.equal(f1.refines.length, 1, "valid standalone draft must skip refinement");
    assert.equal(f1.rows()[1].chinese, "不要超过 0.25 毫克。");
  } finally {
    f1.translator.dispose();
  }

  // 2. Structured { translation, fidelityPassed: false } from /api/translate forces refinement
  const f2 = fixture(
    {
      translate: async () => ({
        translation: "不要超过 0.25 毫克。",
        fidelityPassed: false,
      }),
      refine: async (window) => {
        f2.refines.push(window);
        return [
          {
            ids: window.fragments.map((r) => r.id),
            translation: "切勿超过 0.25 毫克。",
          },
        ];
      },
    },
    [],
    { debounce: 1, maxWait: 10 },
  );
  try {
    f2.append("u3", "Do not exceed 0.25 mg.");
    await f2.translator.finish();
    assert.equal(f2.drafts.length, 0, "fidelityPassed: false must withhold draft from onDraft");
    assert.equal(f2.refines.length, 1, "fidelityPassed: false must mark standalone fragment dirty");
    assert.equal(f2.rows()[0].chinese, "切勿超过 0.25 毫克。");
  } finally {
    f2.translator.dispose();
  }
});

test("Rejected drafts are withheld from saves and exports on interruption before refinement and on failed offline refinement", async () => {
  // 1. Interruption (reload/dispose) before refinement runs
  const savedBeforeRefine = [];
  const fInterrupt = fixture(
    {
      translate: async () => ({
        translation: "请超过25毫克。",
        fidelityPassed: false,
      }),
      onDraft: (fragment, translation) => {
        savedBeforeRefine.push({ id: fragment.id, chinese: translation });
        fInterrupt.drafts.push(fragment.id);
        fInterrupt.setRows(
          fInterrupt.rows().map((r) =>
            r.id === fragment.id
              ? { ...r, chinese: translation, translation_group: [] }
              : r,
          ),
        );
      },
    },
    [],
    { debounce: 500, maxWait: 1000 },
  );
  try {
    fInterrupt.append("u1", "Do not exceed 0.25 mg.");
    await delay();
    // Interrupt before debounce fires refinement
    fInterrupt.translator.dispose();

    assert.equal(
      savedBeforeRefine.length,
      0,
      "rejected draft must not be enqueued for normal save before refinement",
    );
    assert.equal(fInterrupt.refines.length, 0);
    assert.equal(
      fInterrupt.rows()[0].chinese,
      "",
      "rejected draft must not appear in segment state or exports",
    );
    const reloadedAfterInterrupt = applyReloadTranslationErrors(
      fInterrupt.rows(),
    );
    assert.equal(reloadedAfterInterrupt[0].chinese, "");
    assert.equal(
      reloadedAfterInterrupt[0].translationError,
      true,
      "reloaded segment after interruption must be flagged retryable",
    );
  } finally {
    fInterrupt.translator.dispose();
  }

  // 2. Failed offline refinement: rejected draft never saved, reload shows translationError=true, retry recovers
  const events = [];
  let offline = true;
  const fOffline = fixture(
    {
      translate: async () => ({
        translation: "请超过25毫克。",
        fidelityPassed: false,
      }),
      onDraft: (fragment, translation) => {
        events.push(`save:${translation}`);
        fOffline.drafts.push(fragment.id);
        fOffline.setRows(
          fOffline.rows().map((r) =>
            r.id === fragment.id
              ? { ...r, chinese: translation, translation_group: [] }
              : r,
          ),
        );
      },
      refine: async (window) => {
        events.push("refine");
        fOffline.refines.push(window);
        if (offline) throw new Error("offline");
        return [
          {
            ids: window.fragments.map((r) => r.id),
            translation: "请勿超过 0.25 毫克。",
          },
        ];
      },
      onError: (message, ids, stage) => {
        events.push(`error:${stage}`);
        fOffline.errors.push([message, ids, stage]);
        fOffline.setRows(
          fOffline.rows().map((r) =>
            ids.includes(r.id)
              ? {
                  ...r,
                  ...(stage === "draft"
                    ? { translationError: true }
                    : { refinementError: true }),
                }
              : r,
          ),
        );
      },
    },
    [],
    { debounce: 1, maxWait: 10 },
  );
  try {
    fOffline.append("u1", "Do not exceed 0.25 mg.");
    await fOffline.translator.finish();

    assert.deepEqual(
      events,
      ["refine", "error:draft"],
      "must not save rejected draft before offline refinement failure",
    );
    assert.equal(fOffline.rows()[0].chinese, "");
    assert.equal(fOffline.rows()[0].translationError, true);

    // Reloading persisted rows keeps rejected translation out and preserves retryable error
    const persisted = fOffline.rows().map(({ id, english, chinese, offset_ms, translation_group }) => ({
      id,
      english,
      chinese,
      offset_ms,
      translation_group,
    }));
    const reloaded = applyReloadTranslationErrors(persisted);
    assert.equal(reloaded[0].chinese, "");
    assert.equal(reloaded[0].translationError, true);

    // Exported display rows never contain the rejected translation
    const exported = displaySegments(persisted);
    assert.ok(!exported.some((row) => row.chinese.includes("请超过25毫克")));

    // Coming back online and retrying produces the validated translation
    offline = false;
    fOffline.translator.retryRefinement("u1");
    await fOffline.translator.finish();
    assert.equal(fOffline.rows()[0].chinese, "请勿超过 0.25 毫克。");
    assert.equal(fOffline.rows()[0].translationError, false);
  } finally {
    fOffline.translator.dispose();
  }
});

test("Late unfinished draft forward-dirties the immediately following refined unit so out-of-order o1+o2 merge (C5)", async () => {
  let releaseO1;
  const o1Gate = new Promise((resolve) => {
    releaseO1 = resolve;
  });
  let firstRefineDone;
  const firstRefinePromise = new Promise((resolve) => {
    firstRefineDone = resolve;
  });

  const f = fixture(
    {
      translate: async (fragment) => {
        if (fragment.id === "o1") {
          await o1Gate;
          return "初译：在这个方案中，请";
        }
        return "初译：不要超过 0.25 毫克。";
      },
      refine: async (window) => {
        f.refines.push(window);
        const ids = window.fragments.map((r) => r.id);
        if (ids.length === 1 && ids[0] === "o2") {
          return [{ ids: ["o2"], translation: "不要超过 0.25 毫克。" }];
        }
        return [
          {
            ids,
            translation: "在这个方案中，请不要超过 0.25 毫克。",
          },
        ];
      },
      onRefined: async (window, groups) => {
        const current = f.rows();
        const next = applyRefinement(current, window.expected, groups);
        if (next === current) return false;
        f.setRows(next);
        if (window.fragments.length === 1 && window.fragments[0].id === "o2") {
          firstRefineDone();
        }
        return true;
      },
    },
    [],
    { debounce: 5, maxWait: 20 },
  );

  try {
    f.append("o1", "In this protocol, please");
    f.append("o2", "Do not exceed 0.25 mg.");

    // Wait for o2 to refine alone via maxWait while o1 draft is still in flight.
    await firstRefinePromise;
    assert.deepEqual(f.rows()[1].translation_group, ["o2"]);
    assert.equal(f.rows()[0].chinese, "");

    // Now o1 completes draft translation late -> must mark both o1 and o2 dirty and merge ["o1", "o2"].
    releaseO1();
    await f.translator.finish();

    assert.deepEqual(
      f.refines.map((w) => w.fragments.map((r) => r.id)),
      [["o2"], ["o1", "o2"]],
    );
    assert.deepEqual(f.rows()[0].translation_group, ["o1", "o2"]);
    assert.equal(f.rows()[0].chinese, "在这个方案中，请不要超过 0.25 毫克。");
    assert.equal(f.rows()[1].chinese, "");
    assert.deepEqual(f.rows()[1].translation_group, []);
  } finally {
    releaseO1();
    f.translator.dispose();
  }
});

test("Forward dirtying is bounded to the single immediately following display unit and does not cascade", async () => {
  const initial = [
    {
      id: "o1",
      english: "In this protocol, please",
      chinese: "",
      offset_ms: 0,
      translation_group: [],
    },
    {
      id: "o2",
      english: "do not exceed",
      chinese: "不要超过 0.25 毫克。",
      offset_ms: 1000,
      translation_group: ["o2", "o3"],
    },
    {
      id: "o3",
      english: "0.25 mg.",
      chinese: "",
      offset_ms: 2000,
      translation_group: [],
    },
    {
      id: "o4",
      english: "Next paragraph starts here.",
      chinese: "下一段从这里开始。",
      offset_ms: 3000,
      translation_group: ["o4"],
    },
  ];
  const f = fixture(
    {
      translate: async () => "初译：在这个方案中，请",
      refine: async (window) => {
        f.refines.push(window);
        return [
          {
            ids: window.fragments.map((r) => r.id),
            translation: "在这个方案中，请不要超过 0.25 毫克。",
          },
        ];
      },
    },
    initial,
    { debounce: 5, maxWait: 20 },
  );

  try {
    f.translator.append({ id: "o1", text: "In this protocol, please" });
    await f.translator.finish();

    assert.deepEqual(
      f.refines.map((w) => w.fragments.map((r) => r.id)),
      [["o1", "o2", "o3"]],
      "must include only the single immediately following grouped unit [o2, o3] and stop before o4",
    );
    assert.deepEqual(f.rows()[0].translation_group, ["o1", "o2", "o3"]);
    assert.deepEqual(f.rows()[3].translation_group, ["o4"]);
    assert.equal(f.rows()[3].chinese, "下一段从这里开始。");
  } finally {
    f.translator.dispose();
  }
});

test("Forward dirtying stops before already-translated standalone sentences with translation_group: []", async () => {
  const initial = [
    {
      id: "o1",
      english: "In this protocol, please",
      chinese: "",
      offset_ms: 0,
      translation_group: [],
    },
    {
      id: "o2",
      english: "do not exceed",
      chinese: "不要超过 0.25 毫克。",
      offset_ms: 1000,
      translation_group: ["o2", "o3"],
    },
    {
      id: "o3",
      english: "0.25 mg.",
      chinese: "",
      offset_ms: 2000,
      translation_group: [],
    },
    {
      id: "o4",
      english: "Next paragraph starts here.",
      chinese: "下一段从这里开始。",
      offset_ms: 3000,
      translation_group: [],
    },
    {
      id: "o5",
      english: "Another standalone sentence follows.",
      chinese: "另一句独立句子紧随其后。",
      offset_ms: 4000,
      translation_group: [],
    },
  ];
  assert.equal(isStandaloneSentence(initial[3].english), true);
  assert.equal(isStandaloneSentence(initial[4].english), true);

  const f = fixture(
    {
      translate: async () => "初译：在这个方案中，请",
      refine: async (window) => {
        f.refines.push(window);
        return [
          {
            ids: window.fragments.map((r) => r.id),
            translation: "在这个方案中，请不要超过 0.25 毫克。",
          },
        ];
      },
    },
    initial,
    { debounce: 5, maxWait: 20 },
  );

  try {
    f.translator.append({ id: "o1", text: "In this protocol, please" });
    await f.translator.finish();

    assert.deepEqual(
      f.refines.map((w) => w.fragments.map((r) => r.id)),
      [["o1", "o2", "o3"]],
      "must stop before clean standalone sentences o4 and o5 with translation_group: []",
    );
    assert.deepEqual(f.rows()[0].translation_group, ["o1", "o2", "o3"]);
    assert.equal(f.rows()[0].chinese, "在这个方案中，请不要超过 0.25 毫克。");
    assert.deepEqual(f.rows()[3].translation_group, []);
    assert.equal(f.rows()[3].chinese, "下一段从这里开始。");
    assert.deepEqual(f.rows()[4].translation_group, []);
    assert.equal(f.rows()[4].chinese, "另一句独立句子紧随其后。");
  } finally {
    f.translator.dispose();
  }

  // Also verify direct refinementWindow includes a forward-dirtied standalone next unit
  // while keeping subsequent clean standalone sentences out of editable fragments.
  const standaloneRows = [
    {
      id: "s1",
      english: "In this protocol, please",
      chinese: "初译：在这个方案中，请",
      offset_ms: 0,
      translation_group: [],
    },
    {
      id: "s2",
      english: "Do not exceed 0.25 mg.",
      chinese: "不要超过 0.25 毫克。",
      offset_ms: 1000,
      translation_group: [],
    },
    {
      id: "s3",
      english: "Next paragraph starts here.",
      chinese: "下一段从这里开始。",
      offset_ms: 2000,
      translation_group: [],
    },
  ];
  const win = refinementWindow(standaloneRows, new Set(["s1", "s2"]));
  assert.deepEqual(
    win?.fragments.map((r) => r.id),
    ["s1", "s2"],
  );
});

test("Late draft skipped by onDraft for an already-refined row does not trigger re-refinement", async () => {
  const initial = [
    {
      id: "m1",
      english: "In this protocol, please",
      chinese: "在这个方案中，请不要超过 0.25 毫克。",
      offset_ms: 0,
      translation_group: ["m1", "m2"],
    },
    {
      id: "m2",
      english: "do not exceed 0.25 mg.",
      chinese: "",
      offset_ms: 1000,
      translation_group: [],
    },
  ];
  const f = fixture(
    {
      translate: async () => "初译：在这个方案中，请",
      onDraft: () => {
        // Simulate guarded onDraft performing a no-op because m1 is already refined.
      },
    },
    initial,
    { debounce: 5, maxWait: 20 },
  );

  try {
    f.translator.append({ id: "m1", text: "In this protocol, please" });
    await f.translator.finish();

    assert.equal(f.refines.length, 0);
    assert.deepEqual(f.rows()[0].translation_group, ["m1", "m2"]);
    assert.equal(f.rows()[0].chinese, "在这个方案中，请不要超过 0.25 毫克。");
  } finally {
    f.translator.dispose();
  }
});

test("Late draft for an already-refined anchor or follower skips unguarded onDraft and preserves translation_group", async () => {
  const initial = [
    {
      id: "u1",
      english: "In this protocol, please",
      chinese: "在这个方案中，请不要超过 0.25 毫克。",
      offset_ms: 0,
      translation_group: ["u1", "u2"],
    },
    {
      id: "u2",
      english: "do not exceed 0.25 mg.",
      chinese: "",
      offset_ms: 1000,
      translation_group: [],
    },
  ];
  // Use the default unguarded fixture onDraft (which overwrites chinese and clears translation_group).
  const f = fixture(
    {
      translate: async (fragment) => "过期初译：" + fragment.id,
    },
    initial,
    { debounce: 5, maxWait: 20 },
  );

  try {
    f.translator.append({ id: "u1", text: "In this protocol, please" });
    f.translator.append({ id: "u2", text: "do not exceed 0.25 mg." });
    await f.translator.finish();

    assert.deepEqual(f.drafts, []);
    assert.equal(f.refines.length, 0);
    assert.deepEqual(f.rows()[0].translation_group, ["u1", "u2"]);
    assert.equal(f.rows()[0].chinese, "在这个方案中，请不要超过 0.25 毫克。");
    assert.equal(f.rows()[1].chinese, "");
    assert.deepEqual(f.rows()[1].translation_group, []);
    const displayed = displaySegments(f.rows());
    assert.equal(displayed.length, 1);
    assert.equal(displayed[0].chinese, "在这个方案中，请不要超过 0.25 毫克。");
    assert.equal(
      displayed[0].english,
      "In this protocol, please do not exceed 0.25 mg.",
    );
    const lastPending = f.counts.at(-1);
    assert.deepEqual(lastPending?.slice(0, 2), [0, false]);
  } finally {
    f.translator.dispose();
  }
});

test("In-flight draft resolving after refinement does not invoke unguarded onDraft or clobber refined group", async () => {
  let releaseDraft;
  const draftGate = new Promise((resolve) => {
    releaseDraft = resolve;
  });
  const initial = [
    {
      id: "u1",
      english: "In this protocol, please",
      chinese: "",
      offset_ms: 0,
      translation_group: [],
    },
    {
      id: "u2",
      english: "do not exceed 0.25 mg.",
      chinese: "",
      offset_ms: 1000,
      translation_group: [],
    },
  ];
  const f = fixture(
    {
      translate: async () => {
        await draftGate;
        return "过期初译：在这个方案中，请";
      },
    },
    initial,
    { debounce: 5, maxWait: 20 },
  );

  try {
    f.translator.append({ id: "u1", text: "In this protocol, please" });
    await delay();
    // Simulate refinement completing for ["u1", "u2"] while u1's fast draft is still in flight.
    f.setRows([
      {
        id: "u1",
        english: "In this protocol, please",
        chinese: "在这个方案中，请不要超过 0.25 毫克。",
        offset_ms: 0,
        translation_group: ["u1", "u2"],
      },
      {
        id: "u2",
        english: "do not exceed 0.25 mg.",
        chinese: "",
        offset_ms: 1000,
        translation_group: [],
      },
    ]);
    releaseDraft();
    await f.translator.finish();

    assert.deepEqual(f.drafts, []);
    assert.equal(f.refines.length, 0);
    assert.deepEqual(f.rows()[0].translation_group, ["u1", "u2"]);
    assert.equal(f.rows()[0].chinese, "在这个方案中，请不要超过 0.25 毫克。");
    assert.equal(displaySegments(f.rows()).length, 1);
  } finally {
    f.translator.dispose();
  }
});

test("Draft recovery still invokes onDraft when translation_group is non-empty but chinese is empty or whitespace-only", async () => {
  const initial = [
    {
      id: "r1",
      english: "First sentence.",
      chinese: "   ",
      offset_ms: 0,
      translation_group: ["r1", "r2"],
    },
    {
      id: "r2",
      english: "Second sentence.",
      chinese: "",
      offset_ms: 1000,
      translation_group: [],
    },
  ];
  const f = fixture(
    {
      translate: async (fragment) =>
        fragment.id === "r1" ? "第一句。" : "第二句。",
    },
    initial,
    { debounce: 5, maxWait: 20 },
  );

  try {
    f.translator.append({ id: "r1", text: "First sentence." });
    f.translator.append({ id: "r2", text: "Second sentence." });
    await f.translator.finish();

    assert.deepEqual(f.drafts, ["r1", "r2"]);
    assert.equal(f.rows()[0].chinese, "第一句。");
    assert.equal(f.rows()[1].chinese, "第二句。");
  } finally {
    f.translator.dispose();
  }
});

test("draftContext joins grouped fragments with joinEnglishFragments to match completedContext", () => {
  const rows = [
    {
      id: "g1",
      english: "This runs in real",
      chinese: "这实时运行。",
      translation_group: ["g1", "g2", "g3"],
    },
    { id: "g2", english: "-time", chinese: "", translation_group: [] },
    { id: "g3", english: ".", chinese: "", translation_group: [] },
    {
      id: "g4",
      english: "We",
      chinese: "我们已达到目标的 50%。",
      translation_group: ["g4", "g5", "g6", "g7", "g8"],
    },
    { id: "g5", english: "'re at 50", chinese: "", translation_group: [] },
    { id: "g6", english: "%", chinese: "", translation_group: [] },
    { id: "g7", english: 'of "target"', chinese: "", translation_group: [] },
    { id: "g8", english: "now.", chinese: "", translation_group: [] },
    { id: "target", english: "Next sentence.", chinese: "", translation_group: [] },
  ];
  const draft = draftContext(rows, "target");
  const completed = completedContext(rows, "target");
  assert.deepEqual(draft.completed, [
    { english: "This runs in real-time.", chinese: "这实时运行。" },
    { english: 'We\'re at 50% of "target" now.', chinese: "我们已达到目标的 50%。" },
  ]);
  assert.deepEqual(draft.completed, completed);
});

test("previousDisplayUnit joins split abbreviations before hasCompleteSentenceEnding", async () => {
  const initialSplitAbbrev = [
    {
      id: "a1",
      english: "We say e.g",
      chinese: "例如",
      offset_ms: 0,
      translation_group: ["a1", "a2"],
    },
    {
      id: "a2",
      english: ".",
      chinese: "",
      offset_ms: 1000,
      translation_group: [],
    },
  ];
  const f = fixture({}, initialSplitAbbrev, { debounce: 1, maxWait: 10 });
  try {
    // Even though the new fragment is a standalone sentence on its own, the preceding
    // grouped unit ["We say e.g", "."] joins to "We say e.g." which is an unfinished
    // trailing abbreviation and must be pulled into refinement with the continuation.
    f.append("a3", "Gradient descent converges quickly.");
    await f.translator.finish();
    assert.equal(f.refines.length, 1);
    assert.deepEqual(
      f.refines[0].fragments.map((r) => r.id),
      ["a1", "a2", "a3"],
    );
    assert.deepEqual(f.rows()[0].translation_group, ["a1", "a2", "a3"]);
  } finally {
    f.translator.dispose();
  }

  // Control: a genuinely complete grouped unit ["We say hello", "."] stays settled.
  const initialComplete = [
    {
      id: "b1",
      english: "We say hello",
      chinese: "我们问好。",
      offset_ms: 0,
      translation_group: ["b1", "b2"],
    },
    {
      id: "b2",
      english: ".",
      chinese: "",
      offset_ms: 1000,
      translation_group: [],
    },
  ];
  const g = fixture({}, initialComplete, { debounce: 1, maxWait: 10 });
  try {
    g.append("b3", "Gradient descent converges quickly.");
    await g.translator.finish();
    assert.equal(g.refines.length, 0);
    assert.deepEqual(g.rows()[0].translation_group, ["b1", "b2"]);
  } finally {
    g.translator.dispose();
  }
});

test("FastTranslator schedules automatic post-cooldown recovery for retryable errors, keeps pending non-zero, and fast-fails 4xx", async () => {
  let attempts = 0;
  const f = fixture(
    {
      concurrency: () => 1,
      translate: async (fragment) => {
        if (fragment.id === "fatal") {
          throw Object.assign(new Error("bad request"), { status: 400 });
        }
        attempts++;
        if (attempts === 1) {
          throw Object.assign(new Error("rate limited"), {
            status: 429,
            retryAfterMs: 30,
          });
        }
        return "自动恢复译文";
      },
    },
    [],
    { debounce: 5, maxWait: 20, recoveryBaseMs: 20, recoveryMaxMs: 200, maxAutoRetries: 3 },
  );
  try {
    f.append("fatal", "Bad request sentence.");
    await delay();
    assert.equal(f.errors.length, 1);
    assert.deepEqual(f.errors[0][1], ["fatal"]);
    assert.equal(f.errors[0][2], "draft");

    f.append("ok1", "Transient rate limit sentence.");
    await delay();
    // While awaiting automatic recovery, pending draft count stays non-zero and no terminal error is emitted.
    assert.equal(f.counts.at(-1)[0], 1);
    assert.equal(f.errors.length, 1);

    await new Promise((r) => setTimeout(r, 70));
    assert.equal(f.rows().find((r) => r.id === "ok1")?.chinese, "自动恢复译文");
    assert.equal(attempts, 2);
    assert.equal(f.counts.at(-1)[0], 0);
  } finally {
    f.translator.dispose();
  }
});

test("Scenario 1A: Single-key pool with HTTP 429 Retry-After completes all 25 burst segments with 0 permanent drops", async () => {
  const pool = new TranslationKeyPool(["only-key"], 1, 30_000, {
    initialCooldownMs: 40,
    maxWaitMs: 300,
    backoffBaseMs: 0,
    backoffMaxMs: 0,
  });
  let injected429 = false;
  const f = fixture(
    {
      concurrency: () => pool.concurrency,
      translate: (fragment) =>
        pool.run(async () => {
          if (!injected429) {
            injected429 = true;
            throw Object.assign(new Error("Too Many Requests"), {
              status: 429,
              headers: new Headers({ "Retry-After": "0.04" }),
            });
          }
          const num = fragment.id.slice(1);
          return `第 ${num} 段是完整句子。`;
        }),
    },
    [],
    { debounce: 5, maxWait: 20, recoveryBaseMs: 25, recoveryMaxMs: 200, finishDrainBudgetMs: 1_000 },
  );
  try {
    const startedAt = Date.now();
    for (let i = 1; i <= 25; i++) {
      f.append(`s${i}`, `Segment number ${i} is a complete sentence.`);
    }
    await f.translator.finish();
    const elapsed = Date.now() - startedAt;
    assert.equal(injected429, true);
    assert.equal(f.rows().length, 25);
    assert.equal(
      f.rows().filter((r) => !r.chinese).length,
      0,
      "all 25 segments must be translated with 0 permanent drops",
    );
    assert.equal(
      displaySegments(f.rows()).filter((r) => !r.chinese).length,
      0,
    );
    assert.equal(f.errors.length, 0);
    assert.ok(elapsed < 2_000, `expected recovery well under 30s blackout, got ${elapsed}ms`);
  } finally {
    f.translator.dispose();
    pool.dispose();
  }
});

test("Scenario 1B: finish() called during HTTP 503 cooldown waits for recovery and completes all 6 segments with 0 gaps", async () => {
  const pool = new TranslationKeyPool(["only-key"], 1, 30_000, {
    initialCooldownMs: 40,
    maxWaitMs: 20, // Force pool to reject into FastTranslator scheduled recovery
    maxAttempts: 1,
    backoffBaseMs: 0,
    backoffMaxMs: 0,
  });
  const outageUntil = Date.now() + 90;
  const f = fixture(
    {
      concurrency: () => pool.concurrency,
      translate: (fragment) =>
        pool.run(async () => {
          if (Date.now() < outageUntil) {
            throw Object.assign(new Error("Service Unavailable"), { status: 503 });
          }
          const num = fragment.id.slice(1);
          return `第 ${num} 句课堂恢复译文。`;
        }),
    },
    [],
    {
      debounce: 5,
      maxWait: 20,
      recoveryBaseMs: 30,
      recoveryMaxMs: 200,
      maxAutoRetries: 5,
      finishDrainBudgetMs: 1_000,
    },
  );
  try {
    for (let i = 1; i <= 6; i++) {
      f.append(`b${i}`, `Lecture sentence ${i} finishes cleanly.`);
    }
    await new Promise((r) => setTimeout(r, 30));
    // During cooldown before finish(), pending count must stay non-zero (navigation guard active).
    assert.ok(f.counts.at(-1)[0] > 0, "pending drafts must stay non-zero during cooldown recovery");

    await f.translator.finish();
    assert.equal(
      f.rows().filter((r) => !r.chinese).length,
      0,
      "all 6 segments must be translated before finish() resolves",
    );
    assert.equal(
      displaySegments(f.rows()).filter((r) => !r.chinese).length,
      0,
    );
    assert.equal(f.errors.length, 0);
    assert.equal(f.counts.at(-1)[0], 0);
  } finally {
    f.translator.dispose();
    pool.dispose();
  }
});

test("Scenario 1C: Two-key pool with 503 blip completes all 25 burst segments with 0 permanent drops", async () => {
  const pool = new TranslationKeyPool(["k1", "k2"], 2, 30_000, {
    initialCooldownMs: 40,
    maxWaitMs: 300,
    backoffBaseMs: 0,
    backoffMaxMs: 0,
  });
  const blipUntil = Date.now() + 45;
  const f = fixture(
    {
      concurrency: () => pool.concurrency,
      translate: (fragment) =>
        pool.run(async () => {
          if (Date.now() < blipUntil) {
            throw Object.assign(new Error("Service Unavailable"), { status: 503 });
          }
          const num = fragment.id.slice(1);
          return `双密钥第 ${num} 句译文。`;
        }),
    },
    [],
    { debounce: 5, maxWait: 20, recoveryBaseMs: 25, recoveryMaxMs: 200, finishDrainBudgetMs: 1_000 },
  );
  try {
    for (let i = 1; i <= 25; i++) {
      f.append(`m${i}`, `Multi-key sentence ${i} is complete.`);
    }
    await f.translator.finish();
    assert.equal(f.rows().length, 25);
    assert.equal(
      f.rows().filter((r) => !r.chinese).length,
      0,
      "all 25 segments must complete with 0 permanent drops",
    );
    assert.equal(
      displaySegments(f.rows()).filter((r) => !r.chinese).length,
      0,
    );
    assert.equal(f.errors.length, 0);
  } finally {
    f.translator.dispose();
    pool.dispose();
  }
});

test("Prolonged outage exceeding finishDrainBudgetMs resolves within budget, sets translationError, and reports via onError", async () => {
  const pool = new TranslationKeyPool(["only-key"], 1, 30_000, {
    initialCooldownMs: 35,
    maxWaitMs: 20,
    maxAttempts: 1,
    backoffBaseMs: 0,
    backoffMaxMs: 0,
  });
  const reportedIds = new Set();
  const f = fixture(
    {
      concurrency: () => pool.concurrency,
      translate: () =>
        pool.run(async () => {
          throw Object.assign(new Error("Provider down"), { status: 503 });
        }),
      onError: (message, ids, stage) => {
        f.errors.push([message, ids, stage]);
        for (const id of ids) reportedIds.add(id);
        f.setRows(
          f.rows().map((row) =>
            ids.includes(row.id) ? { ...row, translationError: true } : row,
          ),
        );
      },
    },
    [],
    {
      debounce: 5,
      maxWait: 20,
      recoveryBaseMs: 30,
      recoveryMaxMs: 200,
      maxAutoRetries: 10,
      finishDrainBudgetMs: 110,
    },
  );
  try {
    f.append("p1", "First outage sentence.");
    f.append("p2", "Second outage sentence.");
    f.append("p3", "Third outage sentence.");
    await delay();

    const finishStartedAt = Date.now();
    await f.translator.finish();
    const finishDuration = Date.now() - finishStartedAt;

    assert.ok(
      finishDuration < 500,
      `finish() must resolve within bounded drain budget, took ${finishDuration}ms`,
    );
    assert.ok(f.errors.length > 0, "onError must be invoked when drain budget expires");
    assert.deepEqual([...reportedIds].sort(), ["p1", "p2", "p3"]);
    assert.ok(
      f.rows().every((row) => row.translationError === true && row.chinese === ""),
      "all untranslated segments must preserve translationError: true",
    );
    assert.ok(
      ["p1", "p2", "p3"].every((id) => f.translator.has(id)),
      "failed items remain tracked for explicit retry",
    );
  } finally {
    f.translator.dispose();
    pool.dispose();
  }
});

test("FastTranslator.dispose() cancels active recovery timers and unblocks in-flight finish()", async () => {
  const f = fixture(
    {
      concurrency: () => 1,
      translate: async () => {
        throw Object.assign(new Error("Service Unavailable"), {
          status: 503,
          retryAfterMs: 10_000,
        });
      },
    },
    [],
    {
      debounce: 5,
      maxWait: 20,
      recoveryBaseMs: 10_000,
      recoveryMaxMs: 20_000,
      maxAutoRetries: 3,
      finishDrainBudgetMs: 15_000,
    },
  );
  f.append("d1", "Disposed while recovering.");
  await delay();
  const startedAt = Date.now();
  const finishing = f.translator.finish();
  await delay();
  f.translator.dispose();
  await finishing;
  assert.ok(
    Date.now() - startedAt < 500,
    "dispose() must unblock finish() immediately without waiting for recovery timer",
  );
});

test("finish() bounds stalled in-flight recovery work, suppresses late writes, and reports timed-out IDs once", async () => {
  // Case 1: stalled recovery resolves late after finishDrainBudgetMs
  let calls = 0;
  let resolveStalled;
  const f = fixture(
    {
      concurrency: () => 1,
      translate: () => {
        calls++;
        if (calls === 1) {
          return Promise.reject(
            Object.assign(new Error("rate limited"), {
              status: 429,
              retryAfterMs: 20,
            }),
          );
        }
        return new Promise((resolve) => {
          resolveStalled = resolve;
        });
      },
    },
    [],
    {
      debounce: 5,
      maxWait: 20,
      finishDrainBudgetMs: 65,
    },
  );
  try {
    f.append("r1", "Stalled recovery sentence.");
    const startedAt = Date.now();
    const finishPromise = f.translator.finish();
    const outcome = await Promise.race([
      finishPromise.then(() => "finished"),
      new Promise((r) => setTimeout(() => r("timed-out-waiting"), 250)),
    ]);
    const elapsed = Date.now() - startedAt;

    assert.equal(outcome, "finished", "finish() must settle within finishDrainBudgetMs");
    assert.ok(elapsed < 220, `finish() took too long: ${elapsed}ms`);
    assert.equal(calls, 2, "recovery attempt must have started before deadline");
    assert.deepEqual(
      f.counts.at(-1),
      [0, false],
      "onPending must drop to [0, false] once timed out",
    );
    assert.equal(f.errors.length, 1, "onError must fire once for timed-out ID");
    assert.deepEqual(f.errors[0][1], ["r1"]);
    assert.equal(f.errors[0][2], "draft");
    assert.equal(f.drafts.length, 0);
    assert.equal(f.rows()[0].chinese, "");

    // Late resolution after timeout must be suppressed (no draft write, no extra error).
    resolveStalled("迟到的恢复译文。");
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(f.drafts.length, 0, "late response must not save a draft");
    assert.equal(f.rows()[0].chinese, "", "late response must not mutate row chinese");
    assert.equal(f.errors.length, 1, "onError must still have fired only once");
    assert.deepEqual(f.counts.at(-1), [0, false]);
  } finally {
    f.translator.dispose();
  }

  // Case 2: stalled recovery rejects late after finishDrainBudgetMs (must not duplicate onError)
  let calls2 = 0;
  let rejectStalled;
  const g = fixture(
    {
      concurrency: () => 1,
      translate: () => {
        calls2++;
        if (calls2 === 1) {
          return Promise.reject(
            Object.assign(new Error("rate limited"), {
              status: 429,
              retryAfterMs: 20,
            }),
          );
        }
        return new Promise((_, reject) => {
          rejectStalled = reject;
        });
      },
    },
    [],
    {
      debounce: 5,
      maxWait: 20,
      finishDrainBudgetMs: 65,
    },
  );
  try {
    g.append("r2", "Stalled recovery rejection sentence.");
    await g.translator.finish();
    assert.equal(calls2, 2);
    assert.equal(g.errors.length, 1);
    assert.deepEqual(g.errors[0][1], ["r2"]);

    rejectStalled(Object.assign(new Error("late 503"), { status: 503 }));
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(
      g.errors.length,
      1,
      "late rejection must not report timed-out ID a second time",
    );
    assert.deepEqual(g.counts.at(-1), [0, false]);
  } finally {
    g.translator.dispose();
  }
});

test("finish() drains healthy slow bursts exceeding finishDrainBudgetMs without spurious timeout errors", async () => {
  const f = fixture(
    {
      concurrency: () => 2,
      translate: async (fragment) => {
        await new Promise((r) => setTimeout(r, 35));
        const num = fragment.id.replace(/\D+/g, "");
        return `第 ${num} 段慢速译文已完成。`;
      },
    },
    [],
    {
      debounce: 5,
      maxWait: 20,
      finishDrainBudgetMs: 40,
    },
  );
  try {
    for (let i = 1; i <= 6; i++) {
      f.append(`slow-${i}`, `Healthy slow segment ${i} finishes cleanly.`);
    }
    await f.translator.finish();
    assert.equal(
      f.errors.length,
      0,
      "Healthy slow drafts with zero failures must not be aborted by finishDrainBudgetMs",
    );
    assert.equal(f.rows().length, 6);
    assert.ok(
      f.rows().every((row) => row.chinese.includes("慢速译文已完成")),
      "All healthy slow drafts must persist their translations",
    );
    assert.deepEqual(f.counts.at(-1), [0, false]);
  } finally {
    f.translator.dispose();
  }
});

test("finish() clears finishDeadline once transient recovery succeeds and keeps draining healthy backlog", async () => {
  let rejectedFirst = false;
  const f = fixture(
    {
      concurrency: () => 2,
      translate: async (fragment) => {
        if (!rejectedFirst && fragment.id === "0") {
          rejectedFirst = true;
          throw Object.assign(new Error("rate limited"), {
            status: 429,
            retryAfterMs: 8,
          });
        }
        await new Promise((r) => setTimeout(r, 40));
        return `第 ${fragment.id} 句正常译文。`;
      },
    },
    [],
    {
      debounce: 5,
      maxWait: 20,
      finishDrainBudgetMs: 114,
    },
  );
  try {
    for (let i = 0; i < 12; i++) {
      f.append(String(i), `Standalone lecture sentence number ${i}.`);
    }
    await f.translator.finish();
    assert.equal(rejectedFirst, true);
    assert.equal(
      f.errors.length,
      0,
      "transient recovery must not leave finishDeadline active to time out healthy items",
    );
    assert.equal(f.rows().length, 12);
    assert.ok(
      f.rows().every((row) => row.chinese === `第 ${row.id} 句正常译文。`),
      "all 12 sentences including recovered ID 0 and healthy IDs 4-11 must persist",
    );
    assert.deepEqual(f.counts.at(-1), [0, false]);
  } finally {
    f.translator.dispose();
  }
});

test("finish() times out only stalled recovering work while continuing to drain healthy backlog", async () => {
  let id0Calls = 0;
  let resolveStalled;
  const f = fixture(
    {
      concurrency: () => 2,
      translate: async (fragment) => {
        if (fragment.id === "0") {
          id0Calls++;
          if (id0Calls === 1) {
            throw Object.assign(new Error("rate limited"), {
              status: 429,
              retryAfterMs: 10,
            });
          }
          return new Promise((resolve) => {
            resolveStalled = resolve;
          });
        }
        await new Promise((r) => setTimeout(r, 35));
        return `健康句 ${fragment.id} 译文。`;
      },
    },
    [],
    {
      debounce: 5,
      maxWait: 20,
      finishDrainBudgetMs: 90,
    },
  );
  try {
    for (let i = 0; i < 8; i++) {
      f.append(String(i), `Mixed backlog sentence number ${i}.`);
    }
    await f.translator.finish();
    assert.equal(id0Calls, 2, "recovering item 0 must have started its retry");
    assert.equal(
      f.errors.length,
      1,
      "only the stalled recovering item should report an error",
    );
    assert.deepEqual(f.errors[0][1], ["0"]);
    assert.equal(f.errors[0][2], "draft");
    assert.equal(f.rows().find((r) => r.id === "0")?.chinese, "");
    for (let i = 1; i < 8; i++) {
      assert.equal(
        f.rows().find((r) => r.id === String(i))?.chinese,
        `健康句 ${i} 译文。`,
        `healthy item ${i} must still drain cleanly`,
      );
    }
    assert.deepEqual(f.counts.at(-1), [0, false]);

    // Late resolution for timed-out recovering item 0 must still be suppressed.
    resolveStalled("迟到的译文。");
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(f.rows().find((r) => r.id === "0")?.chinese, "");
    assert.equal(f.errors.length, 1);
  } finally {
    f.translator.dispose();
  }
});

test("append() during active finish() cancels draining mode so 429 retries past finishDrainBudgetMs recover normally", async () => {
  let releaseS1;
  const s1Gate = new Promise((r) => {
    releaseS1 = r;
  });
  let s2Calls = 0;
  const f = fixture(
    {
      concurrency: () => 2,
      translate: async (fragment) => {
        if (fragment.id === "s1") {
          return await s1Gate;
        }
        if (fragment.id === "s2") {
          s2Calls++;
          if (s2Calls === 1) {
            throw Object.assign(new Error("rate limited"), {
              status: 429,
              retryAfterMs: 65,
            });
          }
          return "第二句恢复后的译文。";
        }
        return `译文 ${fragment.id}。`;
      },
    },
    [],
    {
      debounce: 5,
      maxWait: 20,
      finishDrainBudgetMs: 25,
      recoveryBaseMs: 20,
      recoveryMaxMs: 200,
    },
  );
  try {
    f.append("s1", "First standalone sentence before stop.");
    await delay();
    const firstFinish = f.translator.finish();

    // Resume live recording by appending s2 while firstFinish is still draining s1.
    f.append("s2", "Second standalone sentence after resume.");
    await firstFinish;

    // Wait past finishDrainBudgetMs + retryAfterMs so s2 retries automatically.
    await new Promise((r) => setTimeout(r, 120));
    releaseS1("第一句译文。");
    await new Promise((r) => setTimeout(r, 30));

    assert.equal(s2Calls, 2, "s2 must retry automatically instead of failing on attempt 1");
    assert.equal(f.errors.length, 0, "no permanent draft error should be reported");
    assert.equal(f.rows().find((r) => r.id === "s1")?.chinese, "第一句译文。");
    assert.equal(
      f.rows().find((r) => r.id === "s2")?.chinese,
      "第二句恢复后的译文。",
    );
  } finally {
    releaseS1?.("第一句译文。");
    f.translator.dispose();
  }
});

test("append() during active finish() re-enables background semantic refinement during steady live segments", async () => {
  let releaseS1;
  const s1Gate = new Promise((r) => {
    releaseS1 = r;
  });
  let refineCalls = 0;
  let activeDrafts = 0;
  let refinedWhileDraftsActive = false;
  const f = fixture(
    {
      concurrency: () => 2,
      translate: async (fragment) => {
        activeDrafts++;
        try {
          if (fragment.id === "s1") {
            return await s1Gate;
          }
          await new Promise((r) => setTimeout(r, 25));
          return `初译${fragment.id}`;
        } finally {
          activeDrafts--;
        }
      },
      refine: async (window) => {
        refineCalls++;
        if (activeDrafts > 0) refinedWhileDraftsActive = true;
        return [
          {
            ids: window.fragments.map((r) => r.id),
            translation: `润色${window.fragments.map((r) => r.id).join("+")}`,
          },
        ];
      },
    },
    [],
    { debounce: 10, maxWait: 25 },
  );
  try {
    f.append("s1", "Before stop we started");
    await delay();
    const firstFinish = f.translator.finish();

    // Resume live flow while finish() is active.
    f.append("s2", "talking about caches");
    await firstFinish;
    releaseS1("初译s1");

    // Feed steady live segments to keep draft tasks continuously busy past maxWait.
    for (let i = 3; i <= 7; i++) {
      await new Promise((r) => setTimeout(r, 15));
      f.append(`s${i}`, `and step ${i} keeps flowing`);
    }

    assert.ok(
      refineCalls >= 1,
      "background refinement must run during steady live segments after cancelling finish()",
    );
    assert.equal(
      refinedWhileDraftsActive,
      true,
      "refinement should execute while draft tasks are still active instead of waiting for idle",
    );
    await f.translator.finish();
    assert.equal(f.errors.length, 0);
  } finally {
    releaseS1?.("初译s1");
    f.translator.dispose();
  }
});

test("resume() resolves an in-flight finish() without calling failRecoveringOnDeadline() and preserves auto-recovery", async () => {
  let s1Calls = 0;
  let releaseRetry;
  const retryGate = new Promise((r) => {
    releaseRetry = r;
  });
  const f = fixture(
    {
      concurrency: () => 1,
      translate: async (fragment) => {
        if (fragment.id === "s1") {
          s1Calls++;
          if (s1Calls === 1) {
            throw Object.assign(new Error("rate limited"), {
              status: 429,
              retryAfterMs: 30,
            });
          }
          return await retryGate;
        }
        return `译文 ${fragment.id}。`;
      },
    },
    [],
    {
      debounce: 5,
      maxWait: 20,
      finishDrainBudgetMs: 45,
      recoveryBaseMs: 20,
      recoveryMaxMs: 200,
    },
  );
  try {
    f.append("s1", "Standalone sentence that hits a transient limit.");
    await delay();
    // s1 is now in retrying state (retryAfterMs = 30ms < finishDrainBudgetMs = 45ms).
    const firstFinish = f.translator.finish();
    await delay();

    // Explicitly resume before finishDrainBudgetMs expires.
    f.translator.resume();
    await firstFinish;

    // Wait well past finishDrainBudgetMs: failRecoveringOnDeadline must NOT fire,
    // and s1's retry attempt must still run via scheduled recovery.
    await new Promise((r) => setTimeout(r, 70));
    assert.equal(
      f.errors.length,
      0,
      "resumed finish() must not time out recovering work",
    );
    assert.equal(
      s1Calls,
      2,
      "recovering item must continue its automatic retry after resume()",
    );

    releaseRetry("恢复成功的译文。");
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(f.rows().find((r) => r.id === "s1")?.chinese, "恢复成功的译文。");
    assert.equal(f.errors.length, 0);
  } finally {
    releaseRetry?.("恢复成功的译文。");
    f.translator.dispose();
  }
});

test("subsequent finish() drains cleanly after a cancelled finish() without stale finally() interference", async () => {
  let releaseS1;
  const s1Gate = new Promise((r) => {
    releaseS1 = r;
  });
  let releaseS2;
  const s2Gate = new Promise((r) => {
    releaseS2 = r;
  });
  const f = fixture(
    {
      concurrency: () => 2,
      translate: async (fragment) => {
        if (fragment.id === "s1") return await s1Gate;
        if (fragment.id === "s2") return await s2Gate;
        return `初译${fragment.id}`;
      },
      refine: async (window) => [
        {
          ids: window.fragments.map((r) => r.id),
          translation: `润色${window.fragments.map((r) => r.id).join("+")}`,
        },
      ],
    },
    [],
    { debounce: 15, maxWait: 40 },
  );
  try {
    f.append("s1", "Because the gradient vanishes");
    await delay();
    const firstFinish = f.translator.finish();

    // Cancel firstFinish via append() and immediately start a second finish()
    // (mirrors retryTranslation / updateSettings and rapid stop -> resume -> stop).
    f.append("s2", "training slows down.");
    const secondFinish = f.translator.finish();
    assert.notEqual(
      secondFinish,
      firstFinish,
      "second finish() after append() must start a fresh drain promise",
    );

    await firstFinish;
    let secondResolved = false;
    secondFinish.then(() => {
      secondResolved = true;
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(
      secondResolved,
      false,
      "cancelled firstFinish must not clear or prematurely resolve secondFinish",
    );

    releaseS1("初译s1");
    releaseS2("初译s2");
    await secondFinish;

    assert.equal(f.errors.length, 0);
    assert.equal(f.rows()[0].chinese, "润色s1+s2");
    assert.deepEqual(f.rows()[0].translation_group, ["s1", "s2"]);
    assert.deepEqual(f.counts.at(-1), [0, false]);
  } finally {
    releaseS1?.("初译s1");
    releaseS2?.("初译s2");
    f.translator.dispose();
  }
});

test("refinementWindow skips failedRefines IDs and stops slices at failed boundaries", () => {
  const rows = [
    {
      id: "s1",
      english: "First unfinished clause",
      chinese: "初译s1",
      offset_ms: 0,
      translation_group: [],
    },
    {
      id: "s2",
      english: "Second unfinished clause",
      chinese: "初译s2",
      offset_ms: 1000,
      translation_group: [],
    },
    {
      id: "s3",
      english: "Third unfinished clause",
      chinese: "初译s3",
      offset_ms: 2000,
      translation_group: [],
    },
    {
      id: "s4",
      english: "fourth clause finishes.",
      chinese: "初译s4",
      offset_ms: 3000,
      translation_group: [],
    },
  ];
  const dirty = new Set(["s1", "s3", "s4"]);
  const afterSkip = refinementWindow(rows, dirty, undefined, new Set(["s1"]));
  assert.deepEqual(
    afterSkip.fragments.map((r) => r.id),
    ["s3", "s4"],
  );

  // When an earlier dirty segment precedes a failed boundary, the slice must stop before the failed segment.
  const beforeFailed = refinementWindow(
    rows,
    new Set(["s1", "s3"]),
    undefined,
    new Set(["s2"]),
  );
  assert.deepEqual(
    beforeFailed.fragments.map((r) => r.id),
    ["s1"],
  );

  // When only failed segments remain dirty, refinementWindow returns undefined.
  assert.equal(
    refinementWindow(rows, new Set(["s1"]), undefined, new Set(["s1"])),
    undefined,
  );
});

test("Refinement failure on s1 isolates s1, still merges later s3+s4 before finish(), and retries s1 explicitly", async () => {
  let failS1 = true;
  const f = fixture(
    {
      refine: async (window) => {
        f.refines.push(window);
        const ids = window.fragments.map((frag) => frag.id);
        if (failS1 && ids.includes("s1")) {
          throw Object.assign(new Error("HTTP 502 Bad Gateway"), {
            status: 502,
          });
        }
        return [
          {
            ids,
            translation: "润色:" + ids.join("+"),
          },
        ];
      },
    },
    [],
    { debounce: 5, maxWait: 20 },
  );
  try {
    f.append("s1", "and first clause.");
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(f.errors.length, 1);
    assert.deepEqual(f.errors[0][1], ["s1"]);
    assert.equal(f.errors[0][2], "refine");
    assert.deepEqual(
      f.counts.at(-1),
      [0, false],
      "refining must become false once only failed segments remain",
    );

    // Subsequent standalone sentence + two unfinished fragments that must merge.
    f.append("s2", "This is a complete standalone sentence.");
    f.append("s3", "When we compute the");
    f.append("s4", "gradient of the loss.");
    await f.translator.finish();

    // s1 stays isolated with its draft; s3 and s4 are merged cleanly.
    assert.equal(f.rows().find((r) => r.id === "s1")?.chinese, "初译s1");
    assert.deepEqual(f.rows().find((r) => r.id === "s1")?.translation_group, []);
    assert.deepEqual(f.rows().find((r) => r.id === "s3")?.translation_group, [
      "s3",
      "s4",
    ]);
    assert.equal(f.rows().find((r) => r.id === "s3")?.chinese, "润色:s3+s4");
    assert.equal(f.rows().find((r) => r.id === "s4")?.chinese, "");
    assert.deepEqual(f.counts.at(-1), [0, false]);

    // Explicit manual retry clears s1 from failedRefines and refines it without touching s3+s4.
    failS1 = false;
    f.translator.retryRefinement("s1");
    await f.translator.finish();
    assert.equal(f.rows().find((r) => r.id === "s1")?.chinese, "润色:s1");
    assert.deepEqual(f.rows().find((r) => r.id === "s1")?.translation_group, [
      "s1",
    ]);
    assert.deepEqual(f.rows().find((r) => r.id === "s3")?.translation_group, [
      "s3",
      "s4",
    ]);
    assert.deepEqual(f.counts.at(-1), [0, false]);
  } finally {
    f.translator.dispose();
  }
});

test("Rejected draft failure on s1 reports draft error, isolates s1 from later s3+s4 merges, and supports retryRefinement", async () => {
  let failS1 = true;
  const f = fixture(
    {
      translate: async (fragment) => {
        if (fragment.id === "s1") {
          return { translation: "初译s1(校验未通过)", fidelityPassed: false };
        }
        return "初译" + fragment.id;
      },
      refine: async (window) => {
        f.refines.push(window);
        const ids = window.fragments.map((frag) => frag.id);
        if (failS1 && ids.includes("s1")) {
          throw Object.assign(new Error("HTTP 502 Bad Gateway"), {
            status: 502,
          });
        }
        return [{ ids, translation: "润色:" + ids.join("+") }];
      },
    },
    [],
    { debounce: 5, maxWait: 20 },
  );
  try {
    f.append("s1", "Do not exceed 0.25 mg.");
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(f.errors.length, 1);
    assert.deepEqual(f.errors[0][1], ["s1"]);
    assert.equal(f.errors[0][2], "draft");
    assert.equal(f.rows().find((r) => r.id === "s1")?.chinese, "");
    assert.deepEqual(f.counts.at(-1), [0, false]);

    f.append("s3", "When we compute the");
    f.append("s4", "gradient of the loss.");
    await f.translator.finish();
    assert.deepEqual(f.rows().find((r) => r.id === "s3")?.translation_group, [
      "s3",
      "s4",
    ]);
    assert.equal(f.rows().find((r) => r.id === "s3")?.chinese, "润色:s3+s4");

    failS1 = false;
    f.translator.retryRefinement("s1");
    await f.translator.finish();
    assert.equal(f.rows().find((r) => r.id === "s1")?.chinese, "润色:s1");
    assert.deepEqual(f.rows().find((r) => r.id === "s1")?.translation_group, [
      "s1",
    ]);
  } finally {
    f.translator.dispose();
  }
});

test("Stalled refinement isolates only the stalled window so subsequent dirty fragments still merge before finish()", async () => {
  const initial = [
    {
      id: "s1",
      english: "Stalled clause",
      chinese: "初译s1",
      offset_ms: 0,
      translation_group: [],
    },
    {
      id: "s2",
      english: "Settled middle sentence.",
      chinese: "已定稿s2。",
      offset_ms: 1000,
      translation_group: ["s2"],
    },
    {
      id: "s3",
      english: "Later unfinished clause",
      chinese: "初译s3",
      offset_ms: 2000,
      translation_group: [],
    },
    {
      id: "s4",
      english: "that finishes cleanly.",
      chinese: "初译s4",
      offset_ms: 3000,
      translation_group: [],
    },
  ];
  let s1Attempts = 0;
  const f = fixture(
    {
      refine: async (window) => {
        f.refines.push(window);
        const ids = window.fragments.map((frag) => frag.id);
        return [{ ids, translation: "润色:" + ids.join("+") }];
      },
      onRefined: async (window, groups) => {
        const ids = window.fragments.map((frag) => frag.id);
        if (ids.includes("s1")) {
          s1Attempts++;
          return false;
        }
        const current = f.rows();
        const next = applyRefinement(current, window.expected, groups);
        if (next === current) return false;
        f.setRows(next);
        return true;
      },
    },
    initial,
    { debounce: 5, maxWait: 20 },
  );
  try {
    f.translator.retryRefinements(["s1", "s3", "s4"]);
    await f.translator.finish();
    assert.equal(s1Attempts, 3);
    assert.equal(f.errors.length, 1);
    assert.deepEqual(f.errors[0][1], ["s1"]);
    assert.equal(f.errors[0][2], "refine");
    assert.deepEqual(f.rows().find((r) => r.id === "s3")?.translation_group, [
      "s3",
      "s4",
    ]);
    assert.equal(f.rows().find((r) => r.id === "s3")?.chinese, "润色:s3+s4");
    assert.deepEqual(f.counts.at(-1), [0, false]);
  } finally {
    f.translator.dispose();
  }
});

test("Retrying a failed multi-segment group via its translated anchor clears failed state for the full group without retrying unrelated failed groups", async () => {
  const initial = [
    {
      id: "a",
      english: "When we compute the",
      chinese: "旧润色:a+b",
      offset_ms: 0,
      translation_group: ["a", "b"],
    },
    {
      id: "b",
      english: "gradient of the loss.",
      chinese: "",
      offset_ms: 1000,
      translation_group: [],
    },
    {
      id: "c",
      english: "Then we update the",
      chinese: "旧润色:c+d",
      offset_ms: 2000,
      translation_group: ["c", "d"],
    },
    {
      id: "d",
      english: "weights with momentum.",
      chinese: "",
      offset_ms: 3000,
      translation_group: [],
    },
  ];
  let failA = true;
  let failC = true;
  const f = fixture(
    {
      refine: async (window) => {
        f.refines.push(window);
        const ids = window.fragments.map((frag) => frag.id);
        if (
          (failA && (ids.includes("a") || ids.includes("b"))) ||
          (failC && (ids.includes("c") || ids.includes("d")))
        ) {
          throw Object.assign(new Error("HTTP 502 Bad Gateway"), {
            status: 502,
          });
        }
        return [
          {
            ids,
            translation: "新润色:" + ids.join("+"),
          },
        ];
      },
    },
    initial,
    { debounce: 5, maxWait: 20 },
  );
  try {
    // Fail both grouped windows [a, b] and [c, d] via their translated anchors.
    f.translator.retryRefinement("a");
    await f.translator.finish();
    assert.equal(f.refines.length, 1);
    assert.deepEqual(
      f.refines[0].fragments.map((frag) => frag.id),
      ["a", "b"],
    );
    assert.deepEqual(f.counts.at(-1), [0, false]);

    f.translator.retryRefinement("c");
    await f.translator.finish();
    assert.equal(f.refines.length, 2);
    assert.deepEqual(
      f.refines[1].fragments.map((frag) => frag.id),
      ["c", "d"],
    );
    assert.deepEqual(f.counts.at(-1), [0, false]);

    // Retrying anchor "a" clears failed state for both "a" and "b", recovers [a, b],
    // settles onPending to (0, false), and does not retry unrelated failed group [c, d].
    failA = false;
    f.translator.retryRefinement("a");
    await f.translator.finish();
    assert.equal(f.refines.length, 3);
    assert.deepEqual(
      f.refines[2].fragments.map((frag) => frag.id),
      ["a", "b"],
    );
    assert.equal(f.rows().find((r) => r.id === "a")?.chinese, "新润色:a+b");
    assert.deepEqual(f.rows().find((r) => r.id === "a")?.translation_group, [
      "a",
      "b",
    ]);
    assert.equal(f.rows().find((r) => r.id === "b")?.chinese, "");
    assert.equal(f.rows().find((r) => r.id === "c")?.chinese, "旧润色:c+d");
    assert.deepEqual(f.rows().find((r) => r.id === "c")?.translation_group, [
      "c",
      "d",
    ]);
    assert.deepEqual(f.counts.at(-1), [0, false]);

    // Explicitly retrying the remaining failed group [c, d] via its anchor also recovers cleanly.
    failC = false;
    f.translator.retryRefinement("c");
    await f.translator.finish();
    assert.equal(f.refines.length, 4);
    assert.deepEqual(
      f.refines[3].fragments.map((frag) => frag.id),
      ["c", "d"],
    );
    assert.equal(f.rows().find((r) => r.id === "c")?.chinese, "新润色:c+d");
    assert.deepEqual(f.counts.at(-1), [0, false]);
  } finally {
    f.translator.dispose();
  }
});

test("Case 2A: pinned edited ungrouped continuation acts as hard slice boundary while staying readable in completedContext", async () => {
  const f = fixture(
    {
      translate: async (frag) => `初译:${frag.id}`,
      refine: async (window) => {
        f.refines.push(window);
        return window.fragments.map((frag) => ({
          ids: [frag.id],
          translation: `润色:${frag.id}`,
        }));
      },
    },
    [
      {
        id: "seg-1",
        english: "We should administer",
        chinese: "",
        offset_ms: 0,
        translation_group: [],
      },
      {
        id: "seg-2",
        english: "ten milligrams daily.",
        chinese: "每天十毫克。",
        offset_ms: 1000,
        translation_group: [],
      },
      {
        id: "seg-3",
        english: "Monitor blood pressure closely.",
        chinese: "密切监测血压。",
        offset_ms: 2000,
        translation_group: [],
      },
    ],
    { debounce: 5, maxWait: 20 },
  );
  try {
    // User manually edits ungrouped continuation seg-2 -> pinned in FastTranslator.
    f.setRows(
      f.rows().map((r) =>
        r.id === "seg-2" ? { ...r, chinese: "手动修正：每天十毫克。" } : r,
      ),
    );
    f.translator.invalidate(["seg-2"]);
    assert.equal(f.translator.isPinned("seg-2"), true);

    // Neighbor seg-1 finishes drafting as an unfinished clause and schedules refinement.
    f.translator.append({ id: "seg-1", text: "We should administer" });
    await f.translator.finish();

    // seg-1 must refine alone without absorbing or overwriting pinned seg-2.
    assert.equal(f.refines.length, 1);
    assert.deepEqual(
      f.refines[0].fragments.map((frag) => frag.id),
      ["seg-1"],
    );
    assert.equal(f.rows().find((r) => r.id === "seg-1")?.chinese, "润色:seg-1");
    assert.equal(
      f.rows().find((r) => r.id === "seg-2")?.chinese,
      "手动修正：每天十毫克。",
    );
    assert.deepEqual(
      f.rows().find((r) => r.id === "seg-2")?.translation_group,
      [],
    );

    // Pinned seg-2 remains readable in read-only completedContext for following segments.
    const ctx = completedContext(f.rows(), "seg-3");
    assert.ok(
      ctx.some(
        (item) =>
          item.english === "ten milligrams daily." &&
          item.chinese === "手动修正：每天十毫克。",
      ),
      "edited segment must remain in read-only completedContext",
    );
  } finally {
    f.translator.dispose();
  }
});

test("Case 2B: unfinished neighbor draft completion does not re-dirty or overwrite pinned grouped manual Chinese", async () => {
  const f = fixture(
    {
      translate: async (frag) => `初译:${frag.id}`,
      refine: async (window) => {
        f.refines.push(window);
        return window.fragments.map((frag) => ({
          ids: [frag.id],
          translation: `润色:${frag.id}`,
        }));
      },
    },
    [
      {
        id: "seg-b1",
        english: "Because the patient has",
        chinese: "",
        offset_ms: 0,
        translation_group: [],
      },
      {
        id: "seg-b2",
        english: "severe renal impairment",
        chinese: "手动分组译文：严重肾功能不全，需减量。",
        offset_ms: 1000,
        translation_group: ["seg-b2", "seg-b3"],
      },
      {
        id: "seg-b3",
        english: "we must reduce the dose.",
        chinese: "",
        offset_ms: 2000,
        translation_group: [],
      },
    ],
    { debounce: 5, maxWait: 20 },
  );
  try {
    // User manually edited grouped seg-b2 (invalidating the whole group).
    f.translator.invalidate(["seg-b2", "seg-b3"]);

    // Unfinished neighbor seg-b1 completes its draft.
    f.translator.append({ id: "seg-b1", text: "Because the patient has" });
    await f.translator.finish();

    // Only seg-b1 is refined; grouped seg-b2 + seg-b3 remain untouched.
    assert.equal(f.refines.length, 1);
    assert.deepEqual(
      f.refines[0].fragments.map((frag) => frag.id),
      ["seg-b1"],
    );
    assert.equal(
      f.rows().find((r) => r.id === "seg-b2")?.chinese,
      "手动分组译文：严重肾功能不全，需减量。",
    );
    assert.deepEqual(
      f.rows().find((r) => r.id === "seg-b2")?.translation_group,
      ["seg-b2", "seg-b3"],
    );
    assert.equal(f.rows().find((r) => r.id === "seg-b3")?.chinese, "");
  } finally {
    f.translator.dispose();
  }
});

test("Case 2C: flipping English during in-flight refinement fails snapshotMatches and discards stale Chinese", async () => {
  let releaseRefine;
  const refineGate = new Promise((resolve) => {
    releaseRefine = resolve;
  });
  let refineStarted;
  const startedPromise = new Promise((resolve) => {
    refineStarted = resolve;
  });
  let onRefinedCalls = 0;

  const f = fixture(
    {
      translate: async () => "应该给药。",
      refine: async (window) => {
        f.refines.push(window);
        refineStarted();
        await refineGate;
        return [{ ids: ["seg-c1"], translation: "过时的肯定译文：务必给药。" }];
      },
      onRefined: async (window, groups) => {
        onRefinedCalls++;
        const next = applyRefinement(f.rows(), window.expected, groups);
        if (next === f.rows()) return false;
        f.setRows(next);
        return true;
      },
    },
    [
      {
        id: "seg-c1",
        english: "Do administer the drug",
        chinese: "",
        offset_ms: 0,
        translation_group: [],
      },
    ],
    { debounce: 5, maxWait: 20 },
  );
  try {
    f.translator.append({ id: "seg-c1", text: "Do administer the drug" });
    await startedPromise;

    assert.equal(f.refines.length, 1);
    assert.equal(f.refines[0].expected[0].english, "Do administer the drug");

    // Flip English polarity while refinement is in flight (keeping Chinese unchanged)
    // and invalidate seg-c1 as the inline edit path does.
    const mutatedRows = f.rows().map((r) =>
      r.id === "seg-c1" ? { ...r, english: "Do not administer the drug." } : r,
    );
    f.setRows(mutatedRows);

    // Client snapshotMatches must reject English mismatch even when Chinese and group match.
    assert.equal(snapshotMatches(mutatedRows, f.refines[0].expected), false);
    assert.equal(
      applyRefinement(mutatedRows, f.refines[0].expected, [
        { ids: ["seg-c1"], translation: "过时的肯定译文：务必给药。" },
      ]),
      mutatedRows,
    );

    f.translator.invalidate(["seg-c1"]);

    // Release the in-flight refinement response.
    releaseRefine();
    await f.translator.finish();

    // Stale Chinese must not overwrite seg-c1.
    assert.equal(onRefinedCalls, 0);
    assert.equal(
      f.rows().find((r) => r.id === "seg-c1")?.english,
      "Do not administer the drug.",
    );
    assert.equal(
      f.rows().find((r) => r.id === "seg-c1")?.chinese,
      "应该给药。",
    );
  } finally {
    f.translator.dispose();
  }
});

test("unpin releases rolled-back optimistic edit pins and retryRefinements clears committed pins", async () => {
  const f = fixture(
    {
      translate: async (frag) => `初译:${frag.id}`,
      refine: async (window) => {
        f.refines.push(window);
        return [
          {
            ids: window.fragments.map((frag) => frag.id),
            translation: `合并润色:${window.fragments.map((frag) => frag.id).join("+")}`,
          },
        ];
      },
    },
    [
      {
        id: "seg-1",
        english: "If the dose is",
        chinese: "初译:seg-1",
        offset_ms: 0,
        translation_group: [],
      },
      {
        id: "seg-2",
        english: "exceeded stop immediately.",
        chinese: "初译:seg-2",
        offset_ms: 1000,
        translation_group: [],
      },
    ],
    { debounce: 5, maxWait: 20 },
  );
  try {
    // 1. Optimistic edit pins seg-2, then rolls back via unpin -> seg-2 is no longer pinned.
    f.translator.invalidate(["seg-2"]);
    assert.equal(f.translator.isPinned("seg-2"), true);
    f.translator.unpin(["seg-2"]);
    assert.equal(f.translator.isPinned("seg-2"), false);

    // With seg-2 unpinned, refining seg-1 can merge seg-1 + seg-2 normally.
    f.translator.retryRefinement("seg-1");
    await f.translator.finish();
    assert.equal(f.refines.length, 1);
    assert.deepEqual(
      f.refines[0].fragments.map((frag) => frag.id),
      ["seg-1", "seg-2"],
    );
    assert.equal(
      f.rows().find((r) => r.id === "seg-1")?.chinese,
      "合并润色:seg-1+seg-2",
    );

    // 2. Committed edit pins grouped [seg-1, seg-2]; explicit retryRefinement clears the pin.
    f.translator.invalidate(["seg-1", "seg-2"]);
    assert.equal(f.translator.isPinned("seg-1"), true);
    assert.equal(f.translator.isPinned("seg-2"), true);
    assert.equal(
      refinementWindow(
        f.rows(),
        new Set(["seg-1"]),
        undefined,
        undefined,
        new Set(["seg-1", "seg-2"]),
      ),
      undefined,
    );

    f.translator.retryRefinement("seg-1");
    await f.translator.finish();
    assert.equal(f.translator.isPinned("seg-1"), false);
    assert.equal(f.translator.isPinned("seg-2"), false);
    assert.equal(f.refines.length, 2);
    assert.deepEqual(
      f.refines[1].fragments.map((frag) => frag.id),
      ["seg-1", "seg-2"],
    );
  } finally {
    f.translator.dispose();
  }
});

test("snapshotMatches returns false when only english changes and applyRefinement skips stale groups", () => {
  const rows = [
    {
      id: "e1",
      english: "Quantum mechanics applies here.",
      chinese: "经典力学适用于此。",
      translation_group: [],
    },
  ];
  const expected = [
    {
      id: "e1",
      english: "Classical mechanics applies here.",
      chinese: "经典力学适用于此。",
      translation_group: [],
    },
  ];
  assert.equal(snapshotMatches(rows, expected), false);
  const next = applyRefinement(rows, expected, [
    { ids: ["e1"], translation: "过期精修译文。" },
  ]);
  assert.equal(next, rows);
  assert.equal(next[0].chinese, "经典力学适用于此。");
});

test("FastTranslator.polish preserves dirty and rejectedDrafts when invalidate fires while onRefined awaits persistence, and tracks refiningIds", async () => {
  let resolveOnRefined;
  let onRefinedStartedResolve;
  const onRefinedStarted = new Promise((resolve) => {
    onRefinedStartedResolve = resolve;
  });
  let refineCalls = 0;
  let observedRefiningIdsDuringRefine = [];
  const rows = [
    { id: "s1", english: "Because classical", chinese: "", translation_group: [] },
    { id: "s2", english: "theory breaks down.", chinese: "", translation_group: [] },
  ];
  const translator = new FastTranslator(
    {
      concurrency: () => 2,
      snapshot: () => rows,
      translate: async (frag) => {
        if (frag.id === "s2") {
          return { translation: "坏初译", fidelityPassed: false };
        }
        return "初译:s1";
      },
      refine: async (window) => {
        refineCalls += 1;
        if (refineCalls === 1) {
          observedRefiningIdsDuringRefine = [...translator.getRefiningIds()];
        }
        return window.fragments.map((frag) => ({
          ids: [frag.id],
          translation: `精修#${refineCalls}:${frag.id}`,
        }));
      },
      onDraft: (frag, translation) => {
        const target = rows.find((r) => r.id === frag.id);
        if (target) target.chinese = translation;
      },
      onRefined: async (window, groups) => {
        if (refineCalls === 1) {
          onRefinedStartedResolve();
          await new Promise((resolve) => {
            resolveOnRefined = resolve;
          });
          // Simulate persistence returning true just as invalidate fired on s1.
          return true;
        }
        const next = applyRefinement(rows, window.expected, groups);
        rows.splice(0, rows.length, ...next);
        return true;
      },
      onPending: () => {},
      onError: () => {},
    },
    { debounce: 5, maxWait: 20 },
  );

  try {
    translator.append({ id: "s1", text: "Because classical" });
    translator.append({ id: "s2", text: "theory breaks down." });

    await onRefinedStarted;
    assert.deepEqual(observedRefiningIdsDuringRefine, ["s1", "s2"]);
    assert.deepEqual([...translator.getRefiningIds()], ["s1", "s2"]);

    // Manual edit invalidates s1 while onRefined is awaiting persistence.
    rows[0] = { ...rows[0], english: "Because quantum" };
    translator.invalidate(["s1"]);
    assert.equal(translator.hasInvalidatedDuringRefine(["s1", "s2"]), true);

    resolveOnRefined();
    await translator.finish();

    // s2's dirty and rejectedDrafts were NOT cleared by the invalidated polish run,
    // so a second refinement pass ran specifically for s2 and applied its translation.
    assert.equal(refineCalls, 2);
    assert.equal(rows[0].english, "Because quantum");
    assert.equal(rows[0].chinese, "初译:s1");
    assert.equal(rows[1].chinese, "精修#2:s2");
    assert.deepEqual([...translator.getRefiningIds()], []);
  } finally {
    translator.dispose();
  }
});

test("snapshotMatches detects speaker changes and allows legacy snapshots without speaker", () => {
  const rows = [
    {
      id: "s1",
      english: "First clause",
      chinese: "第一分句",
      translation_group: [],
      speaker: "speaker_1",
    },
    {
      id: "s2",
      english: "second clause.",
      chinese: "第二分句。",
      translation_group: [],
      speaker: "speaker_1",
    },
  ];
  const win = refinementWindow(rows, new Set(["s1", "s2"]));
  assert.ok(win);
  assert.deepEqual(
    win.expected.map((e) => e.speaker),
    ["speaker_1", "speaker_1"],
  );
  assert.equal(snapshotMatches(rows, win.expected), true);

  // Reassigning speaker on s2 invalidates snapshotMatches and prevents cross-speaker applyRefinement.
  const reassigned = [rows[0], { ...rows[1], speaker: "speaker_2" }];
  assert.equal(snapshotMatches(reassigned, win.expected), false);
  const unchanged = applyRefinement(reassigned, win.expected, [
    { ids: ["s1", "s2"], translation: "合并译文。" },
  ]);
  assert.equal(unchanged, reassigned);

  // Clearing speaker (speaker_1 -> undefined) also fails snapshotMatches.
  const cleared = [rows[0], { ...rows[1], speaker: undefined }];
  assert.equal(snapshotMatches(cleared, win.expected), false);

  // Assigning speaker onto previously unassigned segment (null -> speaker_1) fails snapshotMatches.
  const unassigned = [
    { ...rows[0], speaker: undefined },
    { ...rows[1], speaker: undefined },
  ];
  const unassignedWin = refinementWindow(unassigned, new Set(["s1", "s2"]));
  assert.deepEqual(
    unassignedWin.expected.map((e) => e.speaker),
    [null, null],
  );
  assert.equal(snapshotMatches(rows, unassignedWin.expected), false);

  // Legacy expected objects omitting `speaker` remain compatible.
  const legacyExpected = win.expected.map(
    ({ id, english, chinese, translation_group }) => ({
      id,
      english,
      chinese,
      translation_group,
    }),
  );
  assert.equal(snapshotMatches(reassigned, legacyExpected), true);
});

test("FastTranslator.invalidateSpeakers cancels active refinement without pinning in pinnedEdited and re-schedules against new speaker boundaries", async () => {
  const rows = [
    {
      id: "s1",
      offset_ms: 1000,
      english: "Because classical",
      chinese: "",
      translation_group: [],
      speaker: "speaker_1",
    },
    {
      id: "s2",
      offset_ms: 2000,
      english: "theory breaks down.",
      chinese: "",
      translation_group: [],
      speaker: "speaker_1",
    },
  ];

  const refineWindows = [];
  const errors = [];
  let refineStartedResolve;
  const refineStarted = new Promise((r) => {
    refineStartedResolve = r;
  });
  let releaseFirstRefine;

  const translator = new FastTranslator(
    {
      concurrency: () => 2,
      snapshot: () => rows,
      translate: async (fragment) => `初译:${fragment.id}`,
      refine: async (window) => {
        refineWindows.push(window);
        if (refineWindows.length === 1) {
          refineStartedResolve();
          await new Promise((r) => {
            releaseFirstRefine = r;
          });
          // Stale LLM response that tried to merge s1 + s2 before s2 changed speaker.
          return [{ ids: ["s1", "s2"], translation: "不应落库的跨发言人译文。" }];
        }
        return window.fragments.map((f) => ({
          ids: [f.id],
          translation: `精修(${f.speaker ?? "none"}):${f.id}`,
        }));
      },
      onDraft: (fragment, translation) => {
        const idx = rows.findIndex((r) => r.id === fragment.id);
        if (idx >= 0) rows[idx] = { ...rows[idx], chinese: translation };
      },
      onRefined: async (window, groups) => {
        if (!snapshotMatches(rows, window.expected)) return false;
        const next = applyRefinement(rows, window.expected, groups);
        rows.splice(0, rows.length, ...next);
        return true;
      },
      onPending: () => {},
      onError: (msg, ids, stage) => {
        errors.push({ msg, ids, stage });
      },
    },
    { debounce: 5, maxWait: 20 },
  );

  try {
    translator.append({ id: "s1", text: "Because classical", speaker: "speaker_1" });
    translator.append({ id: "s2", text: "theory breaks down.", speaker: "speaker_1" });

    await refineStarted;
    assert.deepEqual(
      refineWindows[0].fragments.map((f) => f.id),
      ["s1", "s2"],
    );

    // User reassigns s2 to speaker_2 while first refinement is in flight.
    rows[1] = { ...rows[1], speaker: "speaker_2" };
    translator.invalidateSpeakers(["s2"]);

    // Must NOT pin s2 in pinnedEdited!
    assert.equal(translator.isPinned("s1"), false);
    assert.equal(translator.isPinned("s2"), false);

    releaseFirstRefine();
    await translator.finish();

    // Zero refinement errors, zero quarantines, and BOTH s1 and s2 refined cleanly within their separate speaker boundaries.
    assert.deepEqual(errors, []);
    assert.equal(rows[0].chinese, "精修(speaker_1):s1");
    assert.deepEqual(rows[0].translation_group, ["s1"]);
    assert.equal(rows[1].chinese, "精修(speaker_2):s2");
    assert.deepEqual(rows[1].translation_group, ["s2"]);
    // Verify no cross-speaker group was ever applied.
    assert.equal(rows[0].speaker, "speaker_1");
    assert.equal(rows[1].speaker, "speaker_2");
  } finally {
    translator.dispose();
  }
});

test("FastTranslator.polish discards stale speaker-race refinements without stalling even across >3 speaker changes", async () => {
  const rows = [
    {
      id: "s1",
      offset_ms: 1000,
      english: "Because classical",
      chinese: "",
      translation_group: [],
      speaker: "speaker_1",
    },
    {
      id: "s2",
      offset_ms: 2000,
      english: "theory breaks down.",
      chinese: "",
      translation_group: [],
      speaker: "speaker_1",
    },
  ];
  const errors = [];
  let refineCalls = 0;

  const translator = new FastTranslator(
    {
      concurrency: () => 2,
      snapshot: () => rows,
      translate: async (fragment) => `初译:${fragment.id}`,
      refine: async (window) => {
        refineCalls++;
        // Simulate 4 consecutive speaker changes during refinement without calling invalidateSpeakers.
        if (refineCalls <= 4) {
          rows[1] = { ...rows[1], speaker: `speaker_${refineCalls + 1}` };
        }
        return window.fragments.map((f) => ({
          ids: [f.id],
          translation: `精修#${refineCalls}:${f.id}`,
        }));
      },
      onDraft: (fragment, translation) => {
        const idx = rows.findIndex((r) => r.id === fragment.id);
        if (idx >= 0) rows[idx] = { ...rows[idx], chinese: translation };
      },
      onRefined: async (window, groups) => {
        if (!snapshotMatches(rows, window.expected)) return false;
        const next = applyRefinement(rows, window.expected, groups);
        rows.splice(0, rows.length, ...next);
        return true;
      },
      onPending: () => {},
      onError: (msg, ids, stage) => {
        errors.push({ msg, ids, stage });
      },
    },
    { debounce: 5, maxWait: 20 },
  );

  try {
    translator.append({ id: "s1", text: "Because classical", speaker: "speaker_1" });
    translator.append({ id: "s2", text: "theory breaks down.", speaker: "speaker_1" });
    await translator.finish();

    // Must not hit MAX_STALLED_REFINES (3) quarantine/error!
    assert.deepEqual(errors, []);
    assert.ok(rows[0].chinese.startsWith("精修#"));
    assert.ok(rows[1].chinese.startsWith("精修#"));
  } finally {
    translator.dispose();
  }
});

test("FastTranslator.polish clears rejectedDrafts on commit even when a merged non-anchor segment is retried mid-flight (Case A)", async () => {
  let resolveFirstCommit;
  let firstCommitStartedResolve;
  const firstCommitStarted = new Promise((resolve) => {
    firstCommitStartedResolve = resolve;
  });
  const rows = [
    {
      id: "syn_01",
      english: "When atmospheric pressure drops",
      chinese: "",
      translation_group: [],
    },
    {
      id: "syn_02",
      english: "the boiling point falls to 90 degrees Celsius.",
      chinese: "",
      translation_group: [],
    },
  ];
  const seenWindows = [];
  const errors = [];

  const translator = new FastTranslator(
    {
      concurrency: () => 2,
      snapshot: () => rows,
      translate: async (frag) => {
        if (frag.id === "syn_02") {
          return {
            translation: "沸点降至 90 摄氏度。",
            fidelityPassed: false,
          };
        }
        return "当大气压下降时";
      },
      refine: async (window) => {
        seenWindows.push(window);
        // Simulate server-side draft coverage validation (/api/translate/segments).
        validateGroups(window.fragments, window.drafts, true);
        return [
          {
            ids: window.fragments.map((f) => f.id),
            translation: `精修合并#${seenWindows.length}：当大气压下降时，沸点降至 90 摄氏度。`,
          },
        ];
      },
      onDraft: (frag, translation) => {
        const idx = rows.findIndex((r) => r.id === frag.id);
        if (idx >= 0) {
          rows[idx] = { ...rows[idx], chinese: translation };
        }
      },
      onRefined: async (window, groups) => {
        if (seenWindows.length === 1) {
          firstCommitStartedResolve();
          await new Promise((resolve) => {
            resolveFirstCommit = resolve;
          });
        }
        const next = applyRefinement(rows, window.expected, groups);
        rows.splice(0, rows.length, ...next);
        return true;
      },
      onPending: () => {},
      onError: (msg, ids, stage) => {
        errors.push({ msg, ids, stage });
      },
    },
    { debounce: 5, maxWait: 20 },
  );

  try {
    translator.append({
      id: "syn_01",
      text: "When atmospheric pressure drops",
    });
    translator.append({
      id: "syn_02",
      text: "the boiling point falls to 90 degrees Celsius.",
    });

    await firstCommitStarted;
    // Re-dirty only the non-anchor member mid-flight while the first merge is committing.
    translator.retryRefinement("syn_02");
    resolveFirstCommit();
    await translator.finish();

    assert.deepEqual(errors, []);
    assert.equal(seenWindows.length, 2);
    assert.deepEqual(
      seenWindows[1].fragments.map((f) => f.id),
      ["syn_01", "syn_02"],
    );
    assert.deepEqual(seenWindows[1].drafts, [
      {
        id: "syn_01",
        ids: ["syn_01", "syn_02"],
        translation: "精修合并#1：当大气压下降时，沸点降至 90 摄氏度。",
      },
    ]);
    assert.equal(
      rows[0].chinese,
      "精修合并#2：当大气压下降时，沸点降至 90 摄氏度。",
    );
    assert.deepEqual(rows[0].translation_group, ["syn_01", "syn_02"]);
    assert.equal(rows[1].chinese, "");
    assert.deepEqual(rows[1].translation_group, []);
  } finally {
    translator.dispose();
  }
});

test("FastTranslator.polish clears rejectedDrafts on commit when the merged group is retried mid-flight (Case B)", async () => {
  let resolveFirstCommit;
  let firstCommitStartedResolve;
  const firstCommitStarted = new Promise((resolve) => {
    firstCommitStartedResolve = resolve;
  });
  const rows = [
    {
      id: "syn_01",
      english: "When atmospheric pressure drops",
      chinese: "",
      translation_group: [],
    },
    {
      id: "syn_02",
      english: "the boiling point falls to 90 degrees Celsius.",
      chinese: "",
      translation_group: [],
    },
  ];
  const seenWindows = [];
  const errors = [];

  const translator = new FastTranslator(
    {
      concurrency: () => 2,
      snapshot: () => rows,
      translate: async (frag) => {
        if (frag.id === "syn_02") {
          return {
            translation: "沸点降至 90 摄氏度。",
            fidelityPassed: false,
          };
        }
        return "当大气压下降时";
      },
      refine: async (window) => {
        seenWindows.push(window);
        validateGroups(window.fragments, window.drafts, true);
        return [
          {
            ids: window.fragments.map((f) => f.id),
            translation: `精修合并#${seenWindows.length}：当大气压下降时，沸点降至 90 摄氏度。`,
          },
        ];
      },
      onDraft: (frag, translation) => {
        const idx = rows.findIndex((r) => r.id === frag.id);
        if (idx >= 0) {
          rows[idx] = { ...rows[idx], chinese: translation };
        }
      },
      onRefined: async (window, groups) => {
        if (seenWindows.length === 1) {
          firstCommitStartedResolve();
          await new Promise((resolve) => {
            resolveFirstCommit = resolve;
          });
        }
        const next = applyRefinement(rows, window.expected, groups);
        rows.splice(0, rows.length, ...next);
        return true;
      },
      onPending: () => {},
      onError: (msg, ids, stage) => {
        errors.push({ msg, ids, stage });
      },
    },
    { debounce: 5, maxWait: 20 },
  );

  try {
    translator.append({
      id: "syn_01",
      text: "When atmospheric pressure drops",
    });
    translator.append({
      id: "syn_02",
      text: "the boiling point falls to 90 degrees Celsius.",
    });

    await firstCommitStarted;
    // Re-dirty the entire merged group mid-flight while the first merge is committing.
    translator.retryRefinements(["syn_01", "syn_02"]);
    resolveFirstCommit();
    await translator.finish();

    assert.deepEqual(errors, []);
    assert.equal(seenWindows.length, 2);
    assert.deepEqual(
      seenWindows[1].fragments.map((f) => f.id),
      ["syn_01", "syn_02"],
    );
    assert.deepEqual(seenWindows[1].drafts, [
      {
        id: "syn_01",
        ids: ["syn_01", "syn_02"],
        translation: "精修合并#1：当大气压下降时，沸点降至 90 摄氏度。",
      },
    ]);
    assert.equal(
      rows[0].chinese,
      "精修合并#2：当大气压下降时，沸点降至 90 摄氏度。",
    );
    assert.deepEqual(rows[0].translation_group, ["syn_01", "syn_02"]);
    assert.equal(rows[1].chinese, "");
  } finally {
    translator.dispose();
  }
});

test("refinementWindow walks back to owning anchors and skips covered non-anchor rejectedDrafts while preserving unmerged rejectedDrafts", () => {
  const rows = [
    {
      id: "syn_01",
      english: "When atmospheric pressure drops",
      chinese: "当大气压下降时，沸点降至 90 摄氏度。",
      translation_group: ["syn_01", "syn_02"],
    },
    {
      id: "syn_02",
      english: "the boiling point falls to 90 degrees Celsius.",
      chinese: "",
      translation_group: [],
    },
    {
      id: "syn_03",
      english: "This unmerged clause still needs refinement.",
      chinese: "",
      translation_group: [],
    },
  ];
  const rejectedDrafts = new Map([
    ["syn_02", "沸点降至 90 摄氏度。"],
    ["syn_03", "这个未合并分句仍需精修。"],
  ]);

  // Dirtying only the covered non-anchor row must resolve its owning anchor syn_01
  // and emit only the anchor draft without duplicating syn_02.
  const singleMemberWin = refinementWindow(
    rows,
    new Set(["syn_02"]),
    rejectedDrafts,
  );
  assert.ok(singleMemberWin);
  assert.deepEqual(
    singleMemberWin.fragments.map((f) => f.id),
    ["syn_01", "syn_02"],
  );
  assert.deepEqual(singleMemberWin.drafts, [
    {
      id: "syn_01",
      ids: ["syn_01", "syn_02"],
      translation: "当大气压下降时，沸点降至 90 摄氏度。",
    },
  ]);
  validateGroups(singleMemberWin.fragments, singleMemberWin.drafts, true);

  // Dirtying the whole group must also omit the stale covered non-anchor rejected draft.
  const groupWin = refinementWindow(
    rows,
    new Set(["syn_01", "syn_02"]),
    rejectedDrafts,
  );
  assert.ok(groupWin);
  assert.deepEqual(
    groupWin.fragments.map((f) => f.id),
    ["syn_01", "syn_02"],
  );
  assert.deepEqual(groupWin.drafts, [
    {
      id: "syn_01",
      ids: ["syn_01", "syn_02"],
      translation: "当大气压下降时，沸点降至 90 摄氏度。",
    },
  ]);
  validateGroups(groupWin.fragments, groupWin.drafts, true);

  // An unmerged segment following a translated group with empty chinese and a valid
  // rejectedDrafts entry must still resolve as its own anchor and emit its draft.
  const unmergedWin = refinementWindow(
    rows,
    new Set(["syn_03"]),
    rejectedDrafts,
  );
  assert.ok(unmergedWin);
  assert.deepEqual(
    unmergedWin.fragments.map((f) => f.id),
    ["syn_03"],
  );
  assert.deepEqual(unmergedWin.drafts, [
    {
      id: "syn_03",
      ids: ["syn_03"],
      translation: "这个未合并分句仍需精修。",
    },
  ]);
  validateGroups(unmergedWin.fragments, unmergedWin.drafts, true);
});

test("FastTranslator.polish preserves rejectedDrafts when onRefined throws so draft failure reporting and retry still work", async () => {
  const rows = [
    {
      id: "syn_01",
      english: "When atmospheric pressure drops",
      chinese: "",
      translation_group: [],
    },
    {
      id: "syn_02",
      english: "the boiling point falls to 90 degrees Celsius.",
      chinese: "",
      translation_group: [],
    },
  ];
  let commitAttempts = 0;
  const errors = [];

  const translator = new FastTranslator(
    {
      concurrency: () => 2,
      snapshot: () => rows,
      translate: async (frag) => {
        if (frag.id === "syn_02") {
          return {
            translation: "沸点降至 90 摄氏度。",
            fidelityPassed: false,
          };
        }
        return "当大气压下降时";
      },
      refine: async (window) => [
        {
          ids: window.fragments.map((f) => f.id),
          translation: "当大气压下降时，沸点降至 90 摄氏度。",
        },
      ],
      onDraft: (frag, translation) => {
        const idx = rows.findIndex((r) => r.id === frag.id);
        if (idx >= 0) {
          rows[idx] = { ...rows[idx], chinese: translation };
        }
      },
      onRefined: async (window, groups) => {
        commitAttempts += 1;
        if (commitAttempts === 1) {
          throw new Error("模拟持久化失败");
        }
        const next = applyRefinement(rows, window.expected, groups);
        rows.splice(0, rows.length, ...next);
        return true;
      },
      onPending: () => {},
      onError: (msg, ids, stage) => {
        errors.push({ msg, ids, stage });
      },
    },
    { debounce: 5, maxWait: 20 },
  );

  try {
    translator.append({
      id: "syn_01",
      text: "When atmospheric pressure drops",
    });
    translator.append({
      id: "syn_02",
      text: "the boiling point falls to 90 degrees Celsius.",
    });

    await translator.finish();
    assert.deepEqual(errors, [
      { msg: "模拟持久化失败", ids: ["syn_02"], stage: "draft" },
      { msg: "模拟持久化失败", ids: ["syn_01"], stage: "refine" },
    ]);

    translator.retryRefinement("syn_02");
    await translator.finish();
    assert.equal(commitAttempts, 2);
    assert.equal(rows[0].chinese, "当大气压下降时");
    assert.equal(rows[1].chinese, "当大气压下降时，沸点降至 90 摄氏度。");
    assert.deepEqual(rows[1].translation_group, ["syn_02"]);
  } finally {
    translator.dispose();
  }
});

test("refinementWindow treats whitespace-only chinese as empty and ignores covered non-anchor rejectedDrafts in slice budget", () => {
  const rows = [
    {
      id: "ws_01",
      english: "When atmospheric pressure drops",
      chinese: "当大气压下降时，沸点降至 90 摄氏度。",
      translation_group: ["ws_01", "ws_02", "ws_03"],
    },
    {
      id: "ws_02",
      english: "in high-altitude regions",
      chinese: "   ",
      translation_group: [],
    },
    {
      id: "ws_03",
      english: "the boiling point falls to 90 degrees Celsius.",
      chinese: "\t\n ",
      translation_group: [],
    },
    {
      id: "ws_04",
      english: "This unmerged clause has whitespace chinese and a rejected draft.",
      chinese: "  ",
      translation_group: [],
    },
  ];
  const rejectedDrafts = new Map([
    // Oversized stale rejected draft on a covered non-anchor member must not
    // blow the 32,000-character chinese budget in collectRefinementSlice.
    ["ws_03", "译".repeat(33000)],
    ["ws_04", "这个未合并分句仍有有效草稿。"],
  ]);

  // Dirtying ws_03 (whitespace-only chinese) must walk past whitespace-only ws_02
  // to owning anchor ws_01, ignore ws_03's oversized rejectedDrafts in the budget,
  // and emit only ws_01's anchor draft.
  const coveredWin = refinementWindow(rows, new Set(["ws_03"]), rejectedDrafts);
  assert.ok(coveredWin);
  assert.deepEqual(
    coveredWin.fragments.map((f) => f.id),
    ["ws_01", "ws_02", "ws_03"],
  );
  assert.deepEqual(coveredWin.drafts, [
    {
      id: "ws_01",
      ids: ["ws_01", "ws_02", "ws_03"],
      translation: "当大气压下降时，沸点降至 90 摄氏度。",
    },
  ]);
  validateGroups(coveredWin.fragments, coveredWin.drafts, true);

  // Dirtying unmerged ws_04 (whitespace-only chinese + rejectedDraft) must fall
  // back to the rejectedDraft translation rather than emitting whitespace.
  const unmergedWin = refinementWindow(
    rows,
    new Set(["ws_04"]),
    rejectedDrafts,
  );
  assert.ok(unmergedWin);
  assert.deepEqual(
    unmergedWin.fragments.map((f) => f.id),
    ["ws_04"],
  );
  assert.deepEqual(unmergedWin.drafts, [
    {
      id: "ws_04",
      ids: ["ws_04"],
      translation: "这个未合并分句仍有有效草稿。",
    },
  ]);
  validateGroups(unmergedWin.fragments, unmergedWin.drafts, true);
});

test("FastTranslator neighbor dirtying includes active rejectedDrafts on backward completion (Case A)", async () => {
  const rows = [
    {
      id: "s1",
      english: "Do not exceed 0.25 mg",
      chinese: "",
      translation_group: [],
    },
    {
      id: "s2",
      english: "when administering the dose.",
      chinese: "",
      translation_group: [],
    },
  ];
  const onDraftIds = [];
  const refineWindows = [];
  let releaseS2Draft;
  const s2DraftGate = new Promise((resolve) => {
    releaseS2Draft = resolve;
  });
  let s1RefineStartedResolve;
  const s1RefineStarted = new Promise((resolve) => {
    s1RefineStartedResolve = resolve;
  });
  let releaseS1Refine;
  const s1RefineGate = new Promise((resolve) => {
    releaseS1Refine = resolve;
  });
  let s2DraftAppliedResolve;
  const s2DraftApplied = new Promise((resolve) => {
    s2DraftAppliedResolve = resolve;
  });

  const translator = new FastTranslator(
    {
      concurrency: () => 2,
      snapshot: () => rows,
      translate: async (frag) => {
        if (frag.id === "s1") {
          return {
            translation: "不要超过 2.5 毫克",
            fidelityPassed: false,
          };
        }
        await s2DraftGate;
        return "给药时。";
      },
      refine: async (window) => {
        const ids = window.fragments.map((f) => f.id);
        refineWindows.push(ids);
        if (refineWindows.length === 1) {
          s1RefineStartedResolve();
          await s1RefineGate;
          return [{ ids: ["s1"], translation: "不要超过 0.25 毫克" }];
        }
        return [
          {
            ids: ["s1", "s2"],
            translation: "给药时不要超过 0.25 毫克。",
          },
        ];
      },
      onDraft: (frag, translation) => {
        onDraftIds.push(frag.id);
        const idx = rows.findIndex((r) => r.id === frag.id);
        if (idx >= 0) {
          rows[idx] = { ...rows[idx], chinese: translation };
        }
        if (frag.id === "s2") s2DraftAppliedResolve();
      },
      onRefined: (window, groups) => {
        const next = applyRefinement(rows, window.expected, groups);
        rows.splice(0, rows.length, ...next);
        return true;
      },
      onPending: () => {},
      onError: (msg) => {
        throw new Error(`unexpected error: ${msg}`);
      },
    },
    { debounce: 5, maxWait: 10 },
  );

  try {
    translator.append({ id: "s1", text: "Do not exceed 0.25 mg" });
    translator.append({ id: "s2", text: "when administering the dose." });

    await s1RefineStarted;
    releaseS2Draft();
    await s2DraftApplied;
    await delay();
    releaseS1Refine();

    await translator.finish();

    assert.deepEqual(
      onDraftIds,
      ["s2"],
      "withheld rejected draft for s1 must never be exposed to onDraft",
    );
    assert.deepEqual(refineWindows, [["s1"], ["s1", "s2"]]);
    const displayed = displaySegments(rows);
    assert.equal(displayed.length, 1);
    assert.deepEqual(displayed[0].translation_group, ["s1", "s2"]);
    assert.equal(displayed[0].chinese, "给药时不要超过 0.25 毫克。");
  } finally {
    translator.dispose();
  }
});

test("FastTranslator neighbor dirtying includes active rejectedDrafts on forward completion (Case B)", async () => {
  const rows = [
    {
      id: "s1",
      english: "Do not exceed 0.25 mg",
      chinese: "",
      translation_group: [],
    },
    {
      id: "s2",
      english: "when administering the dose.",
      chinese: "",
      translation_group: [],
    },
  ];
  const onDraftIds = [];
  const refineWindows = [];
  let releaseS1Draft;
  const s1DraftGate = new Promise((resolve) => {
    releaseS1Draft = resolve;
  });
  let s2RefineStartedResolve;
  const s2RefineStarted = new Promise((resolve) => {
    s2RefineStartedResolve = resolve;
  });
  let releaseS2Refine;
  const s2RefineGate = new Promise((resolve) => {
    releaseS2Refine = resolve;
  });
  let s1DraftAppliedResolve;
  const s1DraftApplied = new Promise((resolve) => {
    s1DraftAppliedResolve = resolve;
  });

  const translator = new FastTranslator(
    {
      concurrency: () => 2,
      snapshot: () => rows,
      translate: async (frag) => {
        if (frag.id === "s1") {
          await s1DraftGate;
          return "不要超过 0.25 毫克";
        }
        return {
          translation: "给药时（坏草稿）。",
          fidelityPassed: false,
        };
      },
      refine: async (window) => {
        const ids = window.fragments.map((f) => f.id);
        refineWindows.push(ids);
        if (refineWindows.length === 1) {
          s2RefineStartedResolve();
          await s2RefineGate;
          return [{ ids: ["s2"], translation: "在给药时。" }];
        }
        return [
          {
            ids: ["s1", "s2"],
            translation: "给药时不要超过 0.25 毫克。",
          },
        ];
      },
      onDraft: (frag, translation) => {
        onDraftIds.push(frag.id);
        const idx = rows.findIndex((r) => r.id === frag.id);
        if (idx >= 0) {
          rows[idx] = { ...rows[idx], chinese: translation };
        }
        if (frag.id === "s1") s1DraftAppliedResolve();
      },
      onRefined: (window, groups) => {
        const next = applyRefinement(rows, window.expected, groups);
        rows.splice(0, rows.length, ...next);
        return true;
      },
      onPending: () => {},
      onError: (msg) => {
        throw new Error(`unexpected error: ${msg}`);
      },
    },
    { debounce: 5, maxWait: 10 },
  );

  try {
    translator.append({ id: "s1", text: "Do not exceed 0.25 mg" });
    translator.append({ id: "s2", text: "when administering the dose." });

    await s2RefineStarted;
    releaseS1Draft();
    await s1DraftApplied;
    await delay();
    releaseS2Refine();

    await translator.finish();

    assert.deepEqual(
      onDraftIds,
      ["s1"],
      "withheld rejected draft for s2 must never be exposed to onDraft",
    );
    assert.deepEqual(refineWindows, [["s2"], ["s1", "s2"]]);
    const displayed = displaySegments(rows);
    assert.equal(displayed.length, 1);
    assert.deepEqual(displayed[0].translation_group, ["s1", "s2"]);
    assert.equal(displayed[0].chinese, "给药时不要超过 0.25 毫克。");
  } finally {
    translator.dispose();
  }
});

test("FastTranslator neighbor dirtying merges both-rejected neighbors with zero onDraft calls", async () => {
  const rows = [
    {
      id: "s1",
      english: "Do not exceed 0.25 mg",
      chinese: "",
      translation_group: [],
    },
    {
      id: "s2",
      english: "when administering the dose.",
      chinese: "",
      translation_group: [],
    },
  ];
  const onDraftIds = [];
  const refineWindows = [];
  let releaseS2Draft;
  const s2DraftGate = new Promise((resolve) => {
    releaseS2Draft = resolve;
  });
  let s1RefineStartedResolve;
  const s1RefineStarted = new Promise((resolve) => {
    s1RefineStartedResolve = resolve;
  });
  let releaseS1Refine;
  const s1RefineGate = new Promise((resolve) => {
    releaseS1Refine = resolve;
  });
  let s2DraftSettledResolve;
  const s2DraftSettled = new Promise((resolve) => {
    s2DraftSettledResolve = resolve;
  });

  const translator = new FastTranslator(
    {
      concurrency: () => 2,
      snapshot: () => rows,
      translate: async (frag) => {
        if (frag.id === "s1") {
          return {
            translation: "不要超过 2.5 毫克",
            fidelityPassed: false,
          };
        }
        await s2DraftGate;
        return {
          translation: "给药时（坏草稿）。",
          fidelityPassed: false,
        };
      },
      refine: async (window) => {
        const ids = window.fragments.map((f) => f.id);
        refineWindows.push(ids);
        if (refineWindows.length === 1) {
          s1RefineStartedResolve();
          await s1RefineGate;
          return [{ ids: ["s1"], translation: "不要超过 0.25 毫克" }];
        }
        return [
          {
            ids: ["s1", "s2"],
            translation: "给药时不要超过 0.25 毫克。",
          },
        ];
      },
      onDraft: (frag, translation) => {
        onDraftIds.push(frag.id);
        const idx = rows.findIndex((r) => r.id === frag.id);
        if (idx >= 0) {
          rows[idx] = { ...rows[idx], chinese: translation };
        }
      },
      onRefined: (window, groups) => {
        const next = applyRefinement(rows, window.expected, groups);
        rows.splice(0, rows.length, ...next);
        return true;
      },
      onPending: (count) => {
        if (count === 0 && refineWindows.length === 1) {
          s2DraftSettledResolve();
        }
      },
      onError: (msg) => {
        throw new Error(`unexpected error: ${msg}`);
      },
    },
    { debounce: 5, maxWait: 10 },
  );

  try {
    translator.append({ id: "s1", text: "Do not exceed 0.25 mg" });
    translator.append({ id: "s2", text: "when administering the dose." });

    await s1RefineStarted;
    releaseS2Draft();
    await s2DraftSettled;
    releaseS1Refine();

    await translator.finish();

    assert.deepEqual(
      onDraftIds,
      [],
      "neither withheld rejected draft may be exposed to onDraft",
    );
    assert.deepEqual(refineWindows, [["s1"], ["s1", "s2"]]);
    const displayed = displaySegments(rows);
    assert.equal(displayed.length, 1);
    assert.deepEqual(displayed[0].translation_group, ["s1", "s2"]);
    assert.equal(displayed[0].chinese, "给药时不要超过 0.25 毫克。");
  } finally {
    translator.dispose();
  }
});

test("FastTranslator neighbor dirtying ignores failed neighbors and falls back to [row.id] on whitespace chinese with stale translation_group", async () => {
  // 1. Whitespace-only chinese with stale translation_group must fall back to [row.id]
  //    so unrelated settled rows are never dirtied.
  const rows = [
    {
      id: "s1",
      english: "Do not exceed 0.25 mg",
      chinese: "   ",
      translation_group: [],
    },
    {
      id: "s2",
      english: "when administering the dose.",
      chinese: "",
      translation_group: [],
    },
    {
      id: "settled",
      english: "This closing sentence is already settled.",
      chinese: "这句结束语已经整理完成。",
      translation_group: ["settled"],
    },
  ];
  const refineWindows = [];
  let releaseS2Draft;
  const s2DraftGate = new Promise((resolve) => {
    releaseS2Draft = resolve;
  });
  let s1RefineStartedResolve;
  const s1RefineStarted = new Promise((resolve) => {
    s1RefineStartedResolve = resolve;
  });
  let releaseS1Refine;
  const s1RefineGate = new Promise((resolve) => {
    releaseS1Refine = resolve;
  });
  let s2DraftAppliedResolve;
  const s2DraftApplied = new Promise((resolve) => {
    s2DraftAppliedResolve = resolve;
  });

  const translator = new FastTranslator(
    {
      concurrency: () => 2,
      snapshot: () => rows,
      translate: async (frag) => {
        if (frag.id === "s1") {
          return {
            translation: "不要超过 2.5 毫克",
            fidelityPassed: false,
          };
        }
        await s2DraftGate;
        return "给药时。";
      },
      refine: async (window) => {
        const ids = window.fragments.map((f) => f.id);
        refineWindows.push(ids);
        if (refineWindows.length === 1) {
          s1RefineStartedResolve();
          await s1RefineGate;
          return [{ ids: ["s1"], translation: "不要超过 0.25 毫克" }];
        }
        return [
          {
            ids: ["s1", "s2"],
            translation: "给药时不要超过 0.25 毫克。",
          },
        ];
      },
      onDraft: (frag, translation) => {
        const idx = rows.findIndex((r) => r.id === frag.id);
        if (idx >= 0) {
          rows[idx] = { ...rows[idx], chinese: translation };
        }
        if (frag.id === "s2") s2DraftAppliedResolve();
      },
      onRefined: (window, groups) => {
        const next = applyRefinement(rows, window.expected, groups);
        rows.splice(0, rows.length, ...next);
        return true;
      },
      onPending: () => {},
      onError: (msg) => {
        throw new Error(`unexpected error: ${msg}`);
      },
    },
    { debounce: 5, maxWait: 10 },
  );

  try {
    translator.append({ id: "s1", text: "Do not exceed 0.25 mg" });
    translator.append({ id: "s2", text: "when administering the dose." });

    await s1RefineStarted;
    // Inject stale translation_group on whitespace-only s1 while s2 completes,
    // then restore before s1's refinement commits so snapshotMatches passes.
    rows[0] = { ...rows[0], translation_group: ["s1", "settled"] };
    releaseS2Draft();
    await s2DraftApplied;
    await delay();
    rows[0] = { ...rows[0], translation_group: [] };
    releaseS1Refine();

    await translator.finish();

    assert.deepEqual(
      refineWindows,
      [["s1"], ["s1", "s2"]],
      "stale translation_group on whitespace-only rejected draft must not dirty unrelated settled row",
    );
  } finally {
    translator.dispose();
  }

  // 2. Failed neighbor with neither visible chinese nor rejectedDraft must not be dirtied.
  const failedRows = [
    {
      id: "f1",
      english: "Do not exceed 0.25 mg",
      chinese: "",
      translation_group: [],
    },
    {
      id: "f2",
      english: "when administering the dose.",
      chinese: "",
      translation_group: [],
    },
  ];
  const failedRefineWindows = [];
  const failedErrors = [];
  const failedTranslator = new FastTranslator(
    {
      concurrency: () => 1,
      snapshot: () => failedRows,
      translate: async (frag) => {
        if (frag.id === "f1") {
          const err = new Error("bad request");
          err.status = 400;
          throw err;
        }
        return "给药时。";
      },
      refine: async (window) => {
        failedRefineWindows.push(window.fragments.map((f) => f.id));
        return window.fragments.map((f) => ({
          ids: [f.id],
          translation: "在给药时。",
        }));
      },
      onDraft: (frag, translation) => {
        const idx = failedRows.findIndex((r) => r.id === frag.id);
        if (idx >= 0) {
          failedRows[idx] = { ...failedRows[idx], chinese: translation };
        }
      },
      onRefined: (window, groups) => {
        const next = applyRefinement(failedRows, window.expected, groups);
        failedRows.splice(0, failedRows.length, ...next);
        return true;
      },
      onPending: () => {},
      onError: (msg, ids, stage) => {
        failedErrors.push({ msg, ids, stage });
      },
    },
    { debounce: 5, maxWait: 10 },
  );

  try {
    failedTranslator.append({ id: "f1", text: "Do not exceed 0.25 mg" });
    failedTranslator.append({ id: "f2", text: "when administering the dose." });
    await failedTranslator.finish();

    assert.equal(failedErrors.length, 1);
    assert.deepEqual(failedErrors[0].ids, ["f1"]);
    assert.deepEqual(failedRefineWindows, [["f2"]]);
  } finally {
    failedTranslator.dispose();
  }
});


