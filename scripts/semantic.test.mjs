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
    { id: "e2", english: "Covered follower of empty anchor", chinese: "", translation_group: [] },
    {
      id: "w1",
      english: "Whitespace anchor",
      chinese: "   ",
      translation_group: ["w1", "w2"],
    },
    { id: "w2", english: "Covered follower of whitespace anchor", chinese: "", translation_group: [] },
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
      ["e2", false],
      ["w1", true],
      ["w2", false],
    ],
  );

  const hookSource = await readFile(
    new URL("../hooks/use-classroom.ts", import.meta.url),
    "utf8",
  );
  assert.match(hookSource, /applyReloadTranslationErrors\(data\.segments\)/);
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

test("Numeric fidelity accepts Chinese place-value, decimal, percentage, fraction, and mixed-scale translations", () => {
  const validCases = [
    {
      english: "There are 200 students in this class.",
      chinese: "这门课有两百名学生。",
    },
    {
      english: "We observed 1,200 samples.",
      chinese: "我们观察了一千二百个样本。",
    },
    {
      english: "The error rate is 0.5 percent.",
      chinese: "错误率是百分之零点五。",
    },
    {
      english: "We observed 1,200 samples in total.",
      chinese: "我们总共观察了一千二个样本。",
    },
    {
      english: "There are 1,005 items and 12,345 records.",
      chinese: "这里有一千零五个条目和一万两千三百四十五条记录。",
    },
    {
      english: "We collected 12,000 samples in 2024.",
      chinese: "我们在二零二四年收集了1.2万个样本。",
    },
    {
      english: "The dataset has 2 million examples and 250,000,000 tokens.",
      chinese: "这个数据集有两百万个样本和两亿五千万个词元。",
    },
    {
      english: "Pi is approximately 3.14, and accuracy reached 100 percent.",
      chinese: "圆周率大约是三点一四，准确率达到了百分之百。",
    },
    {
      english: "The probability is 0.25.",
      chinese: "概率是四分之一。",
    },
    {
      english: "We need 12,000 points.",
      chinese: "我们需要一点二万个点。",
    },
  ];

  for (let i = 0; i < validCases.length; i++) {
    const { english, chinese } = validCases[i];
    const f = [{ id: `v${i}`, text: english }];
    const g = [{ ids: [`v${i}`], translation: chinese }];
    assert.deepEqual(
      checkTranslationFidelity(f, g),
      [],
      `expected valid numeric translation to pass: "${english}" -> "${chinese}"`,
    );
    assert.doesNotThrow(() => validateTranslationFidelity(f, g));
  }
});

test("Numeric fidelity avoids false-positive batch failures on ambiguous idiomatic Chinese numeric phrasings", () => {
  const idiomaticCases = [
    {
      english: "The probability is 0.5.",
      chinese: "概率是一半。",
    },
    {
      english: "About 30% of respondents agreed.",
      chinese: "大约三成受访者同意。",
    },
    {
      english: "We need 1.5 hours for this experiment.",
      chinese: "这个实验需要一个半小时。",
    },
    {
      english: "The market size is 2 trillion.",
      chinese: "市场规模达到两兆。",
    },
  ];

  for (let i = 0; i < idiomaticCases.length; i++) {
    const { english, chinese } = idiomaticCases[i];
    const f = [{ id: `a${i}`, text: english }];
    const g = [{ ids: [`a${i}`], translation: chinese }];
    assert.deepEqual(
      checkTranslationFidelity(f, g),
      [],
      `expected ambiguous Chinese numeric phrasing not to fail batch: "${english}" -> "${chinese}"`,
    );
  }
});

test("Numeric fidelity rejects wrong numeric values including substring matches", () => {
  const wrongCases = [
    {
      english: "Take 2 samples.",
      chinese: "取20个样本。",
    },
    {
      english: "Take 12 samples.",
      chinese: "取312个样本。",
    },
    {
      english: "There are 200 students in this class.",
      chinese: "这门课有两千名学生。",
    },
    {
      english: "The error rate is 0.5 percent.",
      chinese: "错误率是百分之五。",
    },
    {
      english: "The error rate is 100 percent.",
      chinese: "错误率是百分之零点五。",
    },
    {
      english: "Take 2 samples.",
      chinese: "取2万个样本。",
    },
    {
      english: "2 million samples",
      chinese: "2 个样本",
    },
    {
      english: "The dataset has 2 million samples.",
      chinese: "这个数据集有20万个样本。",
    },
    {
      english: "The model has 3 billion parameters.",
      chinese: "该模型有3个参数。",
    },
    {
      english: "We ran 5 thousand iterations.",
      chinese: "我们运行了5次迭代。",
    },
    {
      english: "The distance is 2000 km.",
      chinese: "距离为2千米。",
    },
    {
      english: "The distance is 1000 km.",
      chinese: "距离为2千米。",
    },
    {
      english: "The power is 5000 kW.",
      chinese: "功率为5千瓦。",
    },
    {
      english: "The power is 5 MW.",
      chinese: "功率为50兆瓦。",
    },
    {
      english: "Take 12 samples with input x12.",
      chinese: "使用输入 x12 取 20 个样本。",
    },
  ];

  for (let i = 0; i < wrongCases.length; i++) {
    const { english, chinese } = wrongCases[i];
    const f = [{ id: `w${i}`, text: english }];
    const g = [{ ids: [`w${i}`], translation: chinese }];
    const issues = checkTranslationFidelity(f, g);
    assert.ok(
      issues.some((issue) => issue.code === "missing_numeric_token"),
      `expected wrong numeric translation to be rejected: "${english}" -> "${chinese}"`,
    );
    assert.throws(() => validateTranslationFidelity(f, g));
  }
});

test("Numeric fidelity distinguishes metric units and identifiers from standalone numbers", () => {
  const validUnitAndIdCases = [
    {
      english: "The distance is 2 km.",
      chinese: "距离为2千米。",
    },
    {
      english: "The distance is 2 km.",
      chinese: "距离为两千米。",
    },
    {
      english: "The distance is 2,000 meters.",
      chinese: "距离为两千米。",
    },
    {
      english: "The power is 5 kW.",
      chinese: "功率为5千瓦。",
    },
    {
      english: "The power is 5 kW.",
      chinese: "功率为五千瓦。",
    },
    {
      english: "The distance is 2km and power is 5kW.",
      chinese: "距离为2千米，功率为5千瓦。",
    },
    {
      english: "The mass is 2.5 kg and pressure is 1013 hPa.",
      chinese: "质量为2.5千克，气压为1013百帕。",
    },
    {
      english: "The frequency is 2 GHz and output is 5 MW.",
      chinese: "频率为2千兆赫，输出为5兆瓦。",
    },
    {
      english: "Use input x12.",
      chinese: "使用输入 x12。",
    },
    {
      english: "Pass var_12, node2, SHA256, v1.2, and 0x12ff to the function.",
      chinese: "将 var_12、node2、SHA256、v1.2 和 0x12ff 传入函数。",
    },
    {
      english: "Take 12 samples with input x12.",
      chinese: "使用输入 x12 取 12 个样本。",
    },
    {
      english: "The dataset has 2 million samples.",
      chinese: "这个数据集有200万个样本。",
    },
    {
      english: "The dataset has 2 million samples.",
      chinese: "这个数据集有2 million个样本。",
    },
    {
      english: "The model has 1.5 billion parameters.",
      chinese: "该模型有15亿个参数。",
    },
  ];

  for (let i = 0; i < validUnitAndIdCases.length; i++) {
    const { english, chinese } = validUnitAndIdCases[i];
    const f = [{ id: `u${i}`, text: english }];
    const g = [{ ids: [`u${i}`], translation: chinese }];
    assert.deepEqual(
      checkTranslationFidelity(f, g),
      [],
      `expected unit/identifier translation to pass: "${english}" -> "${chinese}"`,
    );
    assert.doesNotThrow(() => validateTranslationFidelity(f, g));
  }
});

test("Negation polarity check catches dropped negation and accepts valid negated Chinese phrasings", () => {
  const dropped = checkTranslationFidelity(
    [{ id: "u1", text: "Do not exceed 0.25 mg." }],
    [{ ids: ["u1"], translation: "超过 0.25 毫克。" }],
  );
  assert.ok(
    dropped.some((i) => i.code === "negation_polarity_loss"),
    "should report negation_polarity_loss when negation is dropped",
  );
  assert.throws(() =>
    validateTranslationFidelity(
      [{ id: "u1", text: "Do not exceed 0.25 mg." }],
      [{ ids: ["u1"], translation: "超过 0.25 毫克。" }],
    ),
  );

  const validNegations = [
    "不要超过 0.25 毫克。",
    "请勿超过 0.25 毫克。",
    "切勿超过 0.25 毫克。",
    "不得超过 0.25 毫克。",
    "别超过 0.25 毫克。",
    "禁止超过 0.25 毫克。",
    "避免超过 0.25 毫克。",
  ];
  for (const chinese of validNegations) {
    assert.deepEqual(
      checkTranslationFidelity(
        [{ id: "u1", text: "Do not exceed 0.25 mg." }],
        [{ ids: ["u1"], translation: chinese }],
      ),
      [],
      `expected valid negated phrasing to pass: "${chinese}"`,
    );
  }
});

test("Measurement unit check flags unit mismatches and accepts equivalent Chinese/symbol units", () => {
  const wrongUnitCases = [
    {
      english: "Do not exceed 0.25 mg.",
      chinese: "不要超过 0.25 克。",
    },
    {
      english: "Add 5 mL of buffer.",
      chinese: "加入 5 升缓冲液。",
    },
    {
      english: "Latency is 20 ms.",
      chinese: "延迟是 20 秒。",
    },
    {
      english: "The signal oscillates at 60 Hz.",
      chinese: "信号以 60 千赫振荡。",
    },
    {
      english: "The speed is 3e8 m/s.",
      chinese: "速度是 3e8 千米每小时。",
    },
    {
      english: "Accuracy reached 95%.",
      chinese: "准确率达到了 95。",
    },
  ];
  for (let i = 0; i < wrongUnitCases.length; i++) {
    const { english, chinese } = wrongUnitCases[i];
    const issues = checkTranslationFidelity(
      [{ id: `um${i}`, text: english }],
      [{ ids: [`um${i}`], translation: chinese }],
    );
    assert.ok(
      issues.some((issue) => issue.code === "unit_mismatch"),
      `expected unit_mismatch for "${english}" -> "${chinese}"`,
    );
  }

  const validUnitCases = [
    { english: "Do not exceed 0.25 mg.", chinese: "不要超过 0.25 毫克。" },
    { english: "Do not exceed 0.25 mg.", chinese: "不要超过 0.25 mg。" },
    { english: "Add 5 mL of buffer.", chinese: "加入 5 毫升缓冲液。" },
    { english: "Latency is 20 ms.", chinese: "延迟是 20 毫秒。" },
    { english: "The signal oscillates at 60 Hz.", chinese: "信号以 60 赫兹振荡。" },
    { english: "The speed is 3e8 m/s.", chinese: "速度是 3×10^8 米每秒。" },
    { english: "The speed is 3e8 m/s.", chinese: "速度是 3亿 米/秒。" },
    { english: "Accuracy reached 95%.", chinese: "准确率达到了 95%。" },
  ];
  for (let i = 0; i < validUnitCases.length; i++) {
    const { english, chinese } = validUnitCases[i];
    assert.deepEqual(
      checkTranslationFidelity(
        [{ id: `uv${i}`, text: english }],
        [{ ids: [`uv${i}`], translation: chinese }],
      ),
      [],
      `expected valid unit translation to pass: "${english}" -> "${chinese}"`,
    );
  }
});

test("Numeric extraction handles signed values, leading decimals, scientific notation, and scoped Chinese ambiguity", () => {
  // u2: signed negative number
  assert.ok(
    checkTranslationFidelity(
      [{ id: "u2", text: "The temperature is -5 degrees." }],
      [{ ids: ["u2"], translation: "温度是 5 度。" }],
    ).some((i) => i.code === "missing_numeric_token"),
  );
  for (const validNeg of ["温度是 -5 度。", "温度是负5度。", "温度是零下5度。", "温度是零下五度。"]) {
    assert.deepEqual(
      checkTranslationFidelity(
        [{ id: "u2", text: "The temperature is -5 degrees." }],
        [{ ids: ["u2"], translation: validNeg }],
      ),
      [],
      `expected valid negative translation to pass: "${validNeg}"`,
    );
  }
  // Ranges like 5-10 must not treat 10 as -10
  assert.deepEqual(
    checkTranslationFidelity(
      [{ id: "r1", text: "Wait 5-10 minutes." }],
      [{ ids: ["r1"], translation: "等待 5 到 10 分钟。" }],
    ),
    [],
  );

  // u3: leading decimal .25
  assert.ok(
    checkTranslationFidelity(
      [{ id: "u3", text: "Use .25 mg per dose." }],
      [{ ids: ["u3"], translation: "每次使用 250 毫克。" }],
    ).some((i) => i.code === "missing_numeric_token"),
  );
  assert.deepEqual(
    checkTranslationFidelity(
      [{ id: "u3", text: "Use .25 mg per dose." }],
      [{ ids: ["u3"], translation: "每次使用 0.25 毫克。" }],
    ),
    [],
  );

  // u4 & u5: scientific notation 1e-4 -> 0.0001 passes, 3e8 -> 999 fails
  assert.deepEqual(
    checkTranslationFidelity(
      [{ id: "u4", text: "Set the tolerance to 1e-4." }],
      [{ ids: ["u4"], translation: "将容差设为 0.0001。" }],
    ),
    [],
  );
  assert.ok(
    checkTranslationFidelity(
      [{ id: "u5", text: "Light travels at 3e8 m/s." }],
      [{ ids: ["u5"], translation: "光速为 999 米/秒。" }],
    ).some((i) => i.code === "missing_numeric_token"),
  );

  // u6: scoped ambiguous Chinese numeric phrasing does not suppress unrelated numeric errors
  const u6Issues = checkTranslationFidelity(
    [{ id: "u6", text: "That is half, do not exceed 0.25 mg." }],
    [{ ids: ["u6"], translation: "那是一半，不要超过 25 毫克。" }],
  );
  assert.ok(
    u6Issues.some((i) => i.code === "missing_numeric_token"),
    "一半 must not suppress missing_numeric_token for 0.25 -> 25",
  );
  assert.deepEqual(
    checkTranslationFidelity(
      [{ id: "u6", text: "That is half, do not exceed 0.25 mg." }],
      [{ ids: ["u6"], translation: "那是一半，不要超过 0.25 毫克。" }],
    ),
    [],
  );
});

test("Fidelity check validates value/unit pairs together, respects equivalent quantities, and excludes positive words like 非常 from negation", () => {
  // 1. Swapped units between values must fail with unit_mismatch
  const swappedIssues = checkTranslationFidelity(
    [{ id: "sw1", text: "Take 5 mg in 10 mL." }],
    [{ ids: ["sw1"], translation: "用 5 毫升加入 10 毫克。" }],
  );
  assert.ok(
    swappedIssues.some((i) => i.code === "unit_mismatch"),
    "swapped units (5 mg / 10 mL -> 5 毫升 / 10 毫克) must fail unit_mismatch",
  );
  assert.throws(() =>
    validateTranslationFidelity(
      [{ id: "sw1", text: "Take 5 mg in 10 mL." }],
      [{ ids: ["sw1"], translation: "用 5 毫升加入 10 毫克。" }],
    ),
  );
  // Correctly paired units (even reordered or SI-converted) must pass
  for (const validPaired of [
    "用 10 毫升加入 5 毫克。",
    "用 0.01 升加入 5000 微克。",
  ]) {
    assert.deepEqual(
      checkTranslationFidelity(
        [{ id: "sw1", text: "Take 5 mg in 10 mL." }],
        [{ ids: ["sw1"], translation: validPaired }],
      ),
      [],
      `expected correctly paired translation to pass: "${validPaired}"`,
    );
  }

  // 2. Numeric validation must accept equivalent converted quantities without missing_numeric_token
  const equivalentQuantityCases = [
    { english: "Use 1 kg.", chinese: "使用1000克。" },
    { english: "Use 500 mg.", chinese: "使用 0.5 克。" },
    { english: "Use 1 L of water.", chinese: "使用 1000 毫升水。" },
    { english: "Wait 1.5 hours.", chinese: "等待 90 分钟。" },
  ];
  for (let i = 0; i < equivalentQuantityCases.length; i++) {
    const { english, chinese } = equivalentQuantityCases[i];
    assert.deepEqual(
      checkTranslationFidelity(
        [{ id: `eq${i}`, text: english }],
        [{ ids: [`eq${i}`], translation: chinese }],
      ),
      [],
      `expected equivalent quantity conversion to pass: "${english}" -> "${chinese}"`,
    );
  }
  // Wrong converted quantity must still fail
  const wrongConversion = checkTranslationFidelity(
    [{ id: "eq-bad", text: "Use 1 kg." }],
    [{ ids: ["eq-bad"], translation: "使用100克。" }],
  );
  assert.ok(wrongConversion.some((i) => i.code === "unit_mismatch"));
  assert.ok(wrongConversion.some((i) => i.code === "missing_numeric_token"));
  // Equivalent conversion for a unit-bearing number must not mask a missing unrelated unitless number
  const mixedMissing = checkTranslationFidelity(
    [{ id: "eq-mix", text: "Use 1 kg and 1 sample." }],
    [{ ids: ["eq-mix"], translation: "使用 1000 克和 2 个样本。" }],
  );
  assert.ok(
    mixedMissing.some((i) => i.code === "missing_numeric_token"),
    "1 kg -> 1000 克 must not suppress missing_numeric_token for unitless 1",
  );

  // 3. Positive / non-negation words containing 非/别/未/无 (e.g. 非常, 特别, 未来, 无比) must not satisfy negation
  for (const falseNegation of [
    "加入5毫克，非常重要。",
    "加入5毫克，特别重要。",
    "加入5毫克，未来再检查。",
    "加入5毫克，无比重要。",
  ]) {
    const issues = checkTranslationFidelity(
      [{ id: "neg-pos", text: "Do not add 5 mg." }],
      [{ ids: ["neg-pos"], translation: falseNegation }],
    );
    assert.ok(
      issues.some((i) => i.code === "negation_polarity_loss"),
      `expected negation_polarity_loss for positive-word phrasing: "${falseNegation}"`,
    );
  }
  // Real negation alongside positive words still passes
  for (const validNeg of [
    "不要加入5毫克，非常重要。",
    "别加入5毫克。",
  ]) {
    assert.deepEqual(
      checkTranslationFidelity(
        [{ id: "neg-ok", text: "Do not add 5 mg." }],
        [{ ids: ["neg-ok"], translation: validNeg }],
      ),
      [],
      `expected genuine negation to pass: "${validNeg}"`,
    );
  }
  assert.deepEqual(
    checkTranslationFidelity(
      [{ id: "neg-academic", text: "This problem is not linear." }],
      [{ ids: ["neg-academic"], translation: "这个问题是非线性的。" }],
    ),
    [],
  );
});

test("Fidelity check preserves uppercase negation cues and catches single-letter unit and prefix mismatches", () => {
  // 1. Uppercase negation words (NOT, NEVER, NO) must not be stripped as acronyms
  const upperNot = checkTranslationFidelity(
    [{ id: "un1", text: "Do NOT exceed 0.25 mg." }],
    [{ ids: ["un1"], translation: "请超过0.25毫克。" }],
  );
  assert.ok(
    upperNot.some((i) => i.code === "negation_polarity_loss"),
    "uppercase NOT must trigger negation_polarity_loss when dropped",
  );
  assert.deepEqual(
    checkTranslationFidelity(
      [{ id: "un1", text: "Do NOT exceed 0.25 mg." }],
      [{ ids: ["un1"], translation: "请勿超过0.25毫克。" }],
    ),
    [],
  );
  assert.ok(
    checkTranslationFidelity(
      [{ id: "un2", text: "NEVER add 5 mg." }],
      [{ ids: ["un2"], translation: "加入5毫克。" }],
    ).some((i) => i.code === "negation_polarity_loss"),
  );

  // 2. Single-letter units (s, m, h) and frequency prefix boundaries (MHz vs GHz)
  const boundaryMismatches = [
    { english: "Wait 5 s.", chinese: "等待5毫秒。" },
    { english: "Wait 5s.", chinese: "等待5毫秒。" },
    { english: "Move 5 m.", chinese: "移动5毫米。" },
    { english: "Move 5m.", chinese: "移动5毫米。" },
    { english: "Use 50 MHz.", chinese: "使用50千兆赫。" },
    { english: "Use 50 MHz.", chinese: "使用50千兆赫兹。" },
    { english: "Wait 2 h.", chinese: "等待2分钟。" },
  ];
  for (let i = 0; i < boundaryMismatches.length; i++) {
    const { english, chinese } = boundaryMismatches[i];
    const issues = checkTranslationFidelity(
      [{ id: `bm${i}`, text: english }],
      [{ ids: [`bm${i}`], translation: chinese }],
    );
    assert.ok(
      issues.some((issue) => issue.code === "unit_mismatch"),
      `expected unit_mismatch for "${english}" -> "${chinese}"`,
    );
  }

  // Valid translations and non-unit word boundaries (decades, currency shorthand) pass
  const boundaryValid = [
    { english: "Wait 5 s.", chinese: "等待5秒。" },
    { english: "Move 5 m.", chinese: "移动5米。" },
    { english: "Use 50 MHz.", chinese: "使用50兆赫。" },
    { english: "Wait 2 h.", chinese: "等待2小时。" },
    { english: "Wait 2 h.", chinese: "等待120分钟。" },
    { english: "In the 1990s there were 5 studies.", chinese: "在1990年代有5项研究。" },
    { english: "The budget is $5m.", chinese: "预算是 $5m。" },
  ];
  for (let i = 0; i < boundaryValid.length; i++) {
    const { english, chinese } = boundaryValid[i];
    assert.deepEqual(
      checkTranslationFidelity(
        [{ id: `bv${i}`, text: english }],
        [{ ids: [`bv${i}`], translation: chinese }],
      ),
      [],
      `expected valid boundary case to pass: "${english}" -> "${chinese}"`,
    );
  }
});

test("joinEnglishFragments handles contractions, leading hyphens, percent signs, and quote parity", () => {
  // Split contractions (ASCII and curly apostrophes)
  assert.equal(joinEnglishFragments(["don", "'t"]), "don't");
  assert.equal(joinEnglishFragments(["we", "'re"]), "we're");
  assert.equal(joinEnglishFragments(["I", "'ve"]), "I've");
  assert.equal(joinEnglishFragments(["it", "'ll"]), "it'll");
  assert.equal(joinEnglishFragments(["they", "'d"]), "they'd");
  assert.equal(joinEnglishFragments(["I", "'m"]), "I'm");
  assert.equal(joinEnglishFragments(["Newton", "'s"]), "Newton's");
  assert.equal(joinEnglishFragments(["do", "n't"]), "don't");
  assert.equal(joinEnglishFragments(["don", "’t", "know"]), "don’t know");
  assert.equal(joinEnglishFragments(["we", "’re", "ready"]), "we’re ready");
  assert.equal(joinEnglishFragments(["do", "n’t", "stop"]), "don’t stop");

  // Leading hyphenated suffixes vs standalone spaced dashes and signed numbers
  assert.equal(
    joinEnglishFragments(["real", "-time", "processing"]),
    "real-time processing",
  );
  assert.equal(joinEnglishFragments(["3", "-D", "space"]), "3-D space");
  assert.equal(joinEnglishFragments(["left", "- right"]), "left - right");
  assert.equal(joinEnglishFragments(["real", "", "-time", ""]), "real-time");
  assert.equal(
    joinEnglishFragments(["The temperature is", "-5 degrees."]),
    "The temperature is -5 degrees.",
  );
  assert.equal(
    joinEnglishFragments(["The delta is", "-0.5", "units."]),
    "The delta is -0.5 units.",
  );
  assert.equal(
    joinEnglishFragments(["The delta is", "-.5", "units."]),
    "The delta is -.5 units.",
  );
  assert.equal(
    joinEnglishFragments(["The delta is", "-0", ".5", "units."]),
    "The delta is -0.5 units.",
  );
  assert.equal(
    joinEnglishFragments(["The temperature is", "+5 degrees."]),
    "The temperature is +5 degrees.",
  );

  // Leading decimal fractions preserve space after words while split numbers stay joined
  assert.equal(joinEnglishFragments(["Use", ".25 mg."]), "Use .25 mg.");
  assert.equal(joinEnglishFragments(["0", ".25"]), "0.25");
  assert.equal(joinEnglishFragments(["Take", ".5", "grams."]), "Take .5 grams.");
  assert.equal(joinEnglishFragments(["(", ".25", "mg)"]), "(.25 mg)");
  assert.equal(joinEnglishFragments(["-", ".25"]), "-.25");
  assert.equal(joinEnglishFragments(['"', ".25", '"']), '".25"');
  assert.equal(joinEnglishFragments(["We say hello", "."]), "We say hello.");
  assert.equal(joinEnglishFragments(["Wait", "..."]), "Wait...");
  assert.equal(joinEnglishFragments(["v1", ".2", ".3"]), "v1.2.3");

  // displaySegments rendering regression for signed numbers, leading decimals, and hyphenated suffixes
  const signedVisible = displaySegments([
    {
      id: "s1",
      english: "The temperature is",
      chinese: "温度是 -5 度。",
      offset_ms: 1000,
      translation_group: ["s1", "s2"],
    },
    { id: "s2", english: "-5 degrees.", chinese: "", offset_ms: 2000 },
    {
      id: "s3",
      english: "The delta is",
      chinese: "差值是 -0.5 个单位。",
      offset_ms: 3000,
      translation_group: ["s3", "s4", "s5"],
    },
    { id: "s4", english: "-0", chinese: "", offset_ms: 4000 },
    { id: "s5", english: ".5 units.", chinese: "", offset_ms: 5000 },
    {
      id: "s6",
      english: "3",
      chinese: "实时 3-D 空间。",
      offset_ms: 6000,
      translation_group: ["s6", "s7", "s8", "s9"],
    },
    { id: "s7", english: "-D", chinese: "", offset_ms: 7000 },
    { id: "s8", english: "real", chinese: "", offset_ms: 8000 },
    { id: "s9", english: "-time space.", chinese: "", offset_ms: 9000 },
    {
      id: "s10",
      english: "Use",
      chinese: "使用 0.25 毫克。",
      offset_ms: 10000,
      translation_group: ["s10", "s11"],
    },
    { id: "s11", english: ".25 mg.", chinese: "", offset_ms: 11000 },
  ]);
  assert.equal(signedVisible.length, 4);
  assert.equal(signedVisible[0].english, "The temperature is -5 degrees.");
  assert.equal(signedVisible[1].english, "The delta is -0.5 units.");
  assert.equal(signedVisible[2].english, "3-D real-time space.");
  assert.equal(signedVisible[3].english, "Use .25 mg.");

  // Percent signs
  assert.equal(
    joinEnglishFragments(["50", "%", "improvement"]),
    "50% improvement",
  );

  // ASCII quote parity
  assert.equal(
    joinEnglishFragments([
      'He called it "gradient descent"',
      "which minimizes loss.",
    ]),
    'He called it "gradient descent" which minimizes loss.',
  );
  assert.equal(
    joinEnglishFragments([
      'He called it "',
      "gradient descent",
      '"',
      "which minimizes loss.",
    ]),
    'He called it "gradient descent" which minimizes loss.',
  );
  assert.equal(
    joinEnglishFragments([
      'He called it "gradient descent',
      '",',
      "which minimizes loss.",
    ]),
    'He called it "gradient descent", which minimizes loss.',
  );
  assert.equal(
    joinEnglishFragments(['Compare "a"', "and", '"b"', "here."]),
    'Compare "a" and "b" here.',
  );
  assert.equal(
    joinEnglishFragments(['He said "', "hello", "world"]),
    'He said "hello world',
  );

  // Curly quotes
  assert.equal(
    joinEnglishFragments([
      "He called it “",
      "gradient descent",
      "”",
      "and ‘",
      "SGD",
      "’",
      "today.",
    ]),
    "He called it “gradient descent” and ‘SGD’ today.",
  );

  // Trailing decimals join cleanly while preserving spaces after list markers, reference nouns, and sentence-final periods
  assert.equal(joinEnglishFragments(["0.", "25"]), "0.25");
  assert.equal(
    joinEnglishFragments(["Do not exceed 0.", "25 mg."]),
    "Do not exceed 0.25 mg.",
  );
  assert.equal(
    joinEnglishFragments(["The value is -0.", "5 units."]),
    "The value is -0.5 units.",
  );
  assert.equal(
    joinEnglishFragments(["Use .", "25 mg."]),
    "Use .25 mg.",
  );
  assert.equal(joinEnglishFragments([".", "25"]), ".25");
  assert.equal(
    joinEnglishFragments(["1.", "25 students"]),
    "1. 25 students",
  );
  assert.equal(
    joinEnglishFragments(["See section 2.", "30 minutes later"]),
    "See section 2. 30 minutes later",
  );
  assert.equal(
    joinEnglishFragments(["See Eq. 2.", "30 minutes"]),
    "See Eq. 2. 30 minutes",
  );
  assert.equal(
    joinEnglishFragments(["See Fig. 1.", "2 items"]),
    "See Fig. 1. 2 items",
  );
  assert.equal(
    joinEnglishFragments(["Read chapter 2.", "10 pages left."]),
    "Read chapter 2. 10 pages left.",
  );
  assert.equal(
    joinEnglishFragments(["Finish step 1.", "20 seconds later."]),
    "Finish step 1. 20 seconds later.",
  );
  assert.equal(
    joinEnglishFragments(["First sentence.", "25 students"]),
    "First sentence. 25 students",
  );

  // Trailing thousands commas join 1-3 digit (or prior ,ddd) prefixes with exactly 3 digits
  assert.equal(joinEnglishFragments(["1,", "000"]), "1,000");
  assert.equal(
    joinEnglishFragments(["We observed 1,", "000 samples."]),
    "We observed 1,000 samples.",
  );
  assert.equal(joinEnglishFragments(["1,", "000,", "000"]), "1,000,000");
  assert.equal(joinEnglishFragments(["$12,", "345.67"]), "$12,345.67");
  assert.equal(joinEnglishFragments(["0,", "000"]), "0, 000");
  assert.equal(
    joinEnglishFragments(["In 2024,", "100 students"]),
    "In 2024, 100 students",
  );
  assert.equal(
    joinEnglishFragments(["Pick 1,", "2, or 3"]),
    "Pick 1, 2, or 3",
  );
});

test("checkTranslationFidelity joins split decimals and thousands before numeric extraction", () => {
  const splitDecimalFragments = [
    { id: "u7", text: "The threshold is 0" },
    { id: "u8", text: ".5" },
  ];
  assert.deepEqual(
    checkTranslationFidelity(splitDecimalFragments, [
      { ids: ["u7", "u8"], translation: "阈值是 0.5。" },
    ]),
    [],
  );
  assert.ok(
    checkTranslationFidelity(splitDecimalFragments, [
      { ids: ["u7", "u8"], translation: "阈值是 0.8。" },
    ]).some((issue) => issue.code === "missing_numeric_token"),
  );

  const splitTrailingDecimalFragments = [
    { id: "td1", text: "Do not exceed 0." },
    { id: "td2", text: "25 mg." },
  ];
  assert.deepEqual(
    checkTranslationFidelity(splitTrailingDecimalFragments, [
      { ids: ["td1", "td2"], translation: "不要超过 0.25 毫克。" },
    ]),
    [],
  );
  assert.ok(
    checkTranslationFidelity(splitTrailingDecimalFragments, [
      { ids: ["td1", "td2"], translation: "不要超过 2.5 毫克。" },
    ]).some((issue) => issue.code === "missing_numeric_token"),
  );

  const splitThousandsFragments = [
    { id: "t1", text: "We observed 1" },
    { id: "t2", text: ",000 samples." },
  ];
  assert.deepEqual(
    checkTranslationFidelity(splitThousandsFragments, [
      { ids: ["t1", "t2"], translation: "我们观察了 1,000 个样本。" },
    ]),
    [],
  );

  const splitTrailingThousandsFragments = [
    { id: "tt1", text: "We observed 1," },
    { id: "tt2", text: "000 samples." },
  ];
  assert.deepEqual(
    checkTranslationFidelity(splitTrailingThousandsFragments, [
      { ids: ["tt1", "tt2"], translation: "我们观察了 1,000 个样本。" },
    ]),
    [],
  );
  assert.ok(
    checkTranslationFidelity(splitTrailingThousandsFragments, [
      { ids: ["tt1", "tt2"], translation: "我们观察了 100 个样本。" },
    ]).some((issue) => issue.code === "missing_numeric_token"),
  );

  // Signed integers and decimals remain separated from preceding words in fidelity source joining
  const signedIntFragments = [
    { id: "sn1", text: "The temperature is" },
    { id: "sn2", text: "-5 degrees." },
  ];
  const joinedSignedInt = joinEnglishFragments(
    signedIntFragments.map((f) => f.text),
  );
  assert.equal(joinedSignedInt, "The temperature is -5 degrees.");
  assert.match(joinedSignedInt, /(?<![a-zA-Z0-9_.)\]])-5\b/);
  assert.deepEqual(
    checkTranslationFidelity(signedIntFragments, [
      { ids: ["sn1", "sn2"], translation: "温度是 -5 度。" },
    ]),
    [],
  );
  assert.ok(
    checkTranslationFidelity(signedIntFragments, [
      { ids: ["sn1", "sn2"], translation: "温度是 3 度。" },
    ]).some((issue) => issue.code === "missing_numeric_token"),
  );

  const signedDecimalFragments = [
    { id: "sd1", text: "The delta is" },
    { id: "sd2", text: "-0" },
    { id: "sd3", text: ".5 degrees." },
  ];
  const joinedSignedDecimal = joinEnglishFragments(
    signedDecimalFragments.map((f) => f.text),
  );
  assert.equal(joinedSignedDecimal, "The delta is -0.5 degrees.");
  assert.match(joinedSignedDecimal, /(?<![a-zA-Z0-9_.)\]])-0\.5\b/);
  assert.deepEqual(
    checkTranslationFidelity(signedDecimalFragments, [
      { ids: ["sd1", "sd2", "sd3"], translation: "差值是 -0.5 度。" },
    ]),
    [],
  );
  assert.ok(
    checkTranslationFidelity(signedDecimalFragments, [
      { ids: ["sd1", "sd2", "sd3"], translation: "差值是 -0.8 度。" },
    ]).some((issue) => issue.code === "missing_numeric_token"),
  );
});

test("Fidelity check handles source scientific notation (× 10^n), uppercase acronyms, spoken negatives, and 禁用/停用/无线 negation rules", () => {
  // 1. Source scientific notation with × 10^n and × 10^-n (and superscripts)
  const validScientificCases = [
    {
      english: "The speed of light is 3 × 10^8 m/s.",
      chinese: "光速是 3 × 10^8 米每秒。",
    },
    {
      english: "The speed of light is 3 × 10^8 m/s.",
      chinese: "光速是 3e8 米/秒。",
    },
    {
      english: "The speed of light is 3 × 10⁸ m/s.",
      chinese: "光速是 3亿 米每秒。",
    },
    {
      english: "Administer 5 × 10^-3 mg of the compound.",
      chinese: "给予 5 × 10^-3 毫克该化合物。",
    },
    {
      english: "Administer 5 × 10^-3 mg of the compound.",
      chinese: "给予 0.005 毫克该化合物。",
    },
    {
      english: "Administer 5 × 10^-3 mg of the compound.",
      chinese: "给予 5 微克该化合物。",
    },
  ];
  for (let i = 0; i < validScientificCases.length; i++) {
    const { english, chinese } = validScientificCases[i];
    assert.deepEqual(
      checkTranslationFidelity(
        [{ id: `sci${i}`, text: english }],
        [{ ids: [`sci${i}`], translation: chinese }],
      ),
      [],
      `expected scientific notation to pass: "${english}" -> "${chinese}"`,
    );
  }
  const badScientific = checkTranslationFidelity(
    [{ id: "sci-bad", text: "The speed of light is 3 × 10^8 m/s." }],
    [{ ids: ["sci-bad"], translation: "光速是 3 × 10^6 米每秒。" }],
  );
  assert.ok(
    badScientific.some((i) => i.code === "missing_numeric_token"),
    "wrong exponent in scientific notation must fail missing_numeric_token",
  );
  assert.ok(
    badScientific.some((i) => i.code === "unit_mismatch"),
    "wrong scientific value+unit must fail unit_mismatch",
  );

  // 2. Uppercase acronyms (US, ML, H, MG, MS, UG) must not trigger false unit_mismatch
  const acronymCases = [
    {
      english: "We surveyed 10 US universities.",
      chinese: "我们调查了 10 所美国大学。",
    },
    {
      english: "The course covers 3 ML architectures.",
      chinese: "这门课涵盖 3 种机器学习架构。",
    },
    {
      english: "Methane contains 4 H atoms.",
      chinese: "甲烷含有 4 个氢原子。",
    },
    {
      english: "Compare 5 MG models and 20 MS papers from 5 UG labs.",
      chinese: "比较来自 5 个本科实验室的 5 个 MG 模型和 20 篇硕士论文。",
    },
    {
      english: "Wait 10 Microseconds and add 3 Milliliters over 4 Hours.",
      chinese: "等待 10 微秒并在 4 小时内加入 3 毫升。",
    },
  ];
  for (let i = 0; i < acronymCases.length; i++) {
    const { english, chinese } = acronymCases[i];
    assert.deepEqual(
      checkTranslationFidelity(
        [{ id: `acr${i}`, text: english }],
        [{ ids: [`acr${i}`], translation: chinese }],
      ),
      [],
      `expected acronym or full unit name to pass: "${english}" -> "${chinese}"`,
    );
  }
  // Real lowercase SI symbols still enforce strict unit checks
  assert.ok(
    checkTranslationFidelity(
      [{ id: "si-us", text: "Latency is 10 us." }],
      [{ ids: ["si-us"], translation: "延迟是 10 毫秒。" }],
    ).some((i) => i.code === "unit_mismatch"),
  );
  assert.ok(
    checkTranslationFidelity(
      [{ id: "si-ml", text: "Add 3 mL of buffer." }],
      [{ ids: ["si-ml"], translation: "加入 3 升缓冲液。" }],
    ).some((i) => i.code === "unit_mismatch"),
  );

  // 3. Spoken English negative prefixes (minus, negative), including scientific notation
  const validSpokenNegatives = [
    { english: "The temperature is minus 5 degrees.", chinese: "温度是 -5 度。" },
    { english: "The temperature is minus 5 degrees.", chinese: "温度是零下五度。" },
    { english: "The offset is negative 0.25.", chinese: "偏移量是 -0.25。" },
    { english: "The offset is negative 0.25.", chinese: "偏移量是负0.25。" },
    { english: "The offset is negative 3 × 10^8 m.", chinese: "偏移量是 -3 × 10^8 米。" },
    { english: "The offset is negative 3 × 10^8 m.", chinese: "偏移量是负 3 × 10^8 米。" },
    { english: "The offset is minus 3 × 10^8 m.", chinese: "偏移量是 -3 × 10^8 米。" },
    { english: "The offset is minus 3 × 10⁸ m.", chinese: "偏移量是 -3e8 米。" },
    { english: "Choose a non-negative 5.", chinese: "选择一个非负的 5。" },
    { english: "Choose a non-negative 3 × 10^8 m.", chinese: "选择一个非负的 3 × 10^8 米。" },
    { english: "Compute 10 minus 5.", chinese: "计算 10 减 5。" },
    { english: "Compute 10 minus 3 × 10^8 m.", chinese: "计算 10 减 3 × 10^8 米。" },
    { english: "Compute 2 × 10^8 minus 5.", chinese: "计算 2 × 10^8 减 5。" },
  ];
  for (let i = 0; i < validSpokenNegatives.length; i++) {
    const { english, chinese } = validSpokenNegatives[i];
    assert.deepEqual(
      checkTranslationFidelity(
        [{ id: `spn${i}`, text: english }],
        [{ ids: [`spn${i}`], translation: chinese }],
      ),
      [],
      `expected spoken negative case to pass: "${english}" -> "${chinese}"`,
    );
  }
  assert.ok(
    checkTranslationFidelity(
      [{ id: "spn-bad1", text: "The temperature is minus 5 degrees." }],
      [{ ids: ["spn-bad1"], translation: "温度是 5 度。" }],
    ).some((i) => i.code === "missing_numeric_token"),
    "dropping polarity on spoken minus 5 must fail",
  );
  assert.ok(
    checkTranslationFidelity(
      [{ id: "spn-bad2", text: "The offset is negative 0.25." }],
      [{ ids: ["spn-bad2"], translation: "偏移量是 0.25。" }],
    ).some((i) => i.code === "missing_numeric_token"),
    "dropping polarity on spoken negative 0.25 must fail",
  );
  for (const [id, english] of [
    ["spn-sci-bad1", "The offset is negative 3 × 10^8 m."],
    ["spn-sci-bad2", "The offset is minus 3 × 10^8 m."],
  ]) {
    const issues = checkTranslationFidelity(
      [{ id, text: english }],
      [{ ids: [id], translation: "偏移量是 3 × 10^8 米。" }],
    );
    assert.ok(
      issues.some((i) => i.code === "missing_numeric_token"),
      `dropping polarity on "${english}" must fail missing_numeric_token`,
    );
    assert.ok(
      issues.some((i) => i.code === "unit_mismatch"),
      `dropping polarity on "${english}" must fail unit_mismatch`,
    );
  }

  // 4. 禁用 and 停用 satisfy negation; 无线/無線 must not mask dropped negation
  for (const chinese of ["禁用缓存功能。", "停用缓存功能。"]) {
    assert.deepEqual(
      checkTranslationFidelity(
        [{ id: "neg-disable", text: "Do not enable the cache feature." }],
        [{ ids: ["neg-disable"], translation: chinese }],
      ),
      [],
      `expected "${chinese}" to satisfy negation`,
    );
  }
  for (const invertedWireless of ["连接到无线网络。", "連接到無線網路。"]) {
    const issues = checkTranslationFidelity(
      [{ id: "neg-wireless", text: "Do not connect to the wireless network." }],
      [{ ids: ["neg-wireless"], translation: invertedWireless }],
    );
    assert.ok(
      issues.some((i) => i.code === "negation_polarity_loss"),
      `expected negation_polarity_loss for "${invertedWireless}"`,
    );
  }
  assert.deepEqual(
    checkTranslationFidelity(
      [{ id: "neg-wireless-ok", text: "Do not connect to the wireless network." }],
      [{ ids: ["neg-wireless-ok"], translation: "不要连接到无线网络。" }],
    ),
    [],
  );
});

test("Fidelity check accepts prefix-per Chinese compound units and SI m·s^-1 / m·s⁻¹ while rejecting wrong compound units", () => {
  const validCompoundCases = [
    {
      english: "The speed is 10 m/s.",
      chinese: "速度为每秒10米。",
    },
    {
      english: "The speed is 300 meters per second.",
      chinese: "速度是每秒300米。",
    },
    {
      english: "The train travels at 100 km/h.",
      chinese: "列车以每小时100公里行驶。",
    },
    {
      english: "Do not exceed 5 mg/kg.",
      chinese: "不要超过每公斤5毫克。",
    },
    {
      english: "The concentration is 2 mg/mL.",
      chinese: "浓度为每毫升2毫克。",
    },
    {
      english: "Throughput reaches 100 MB/s.",
      chinese: "吞吐量达到每秒100兆字节。",
    },
    {
      english: "The velocity is 10 m·s^-1.",
      chinese: "速度是 10 m·s^-1。",
    },
    {
      english: "The velocity is 10 m·s^-1.",
      chinese: "速度是 10 m·s⁻¹。",
    },
    {
      english: "The speed is 10 m·s^-1.",
      chinese: "速度为每秒10米。",
    },
    {
      english: "The speed is 10 m·s^-1.",
      chinese: "速度为10米每秒。",
    },
    {
      english: "The speed is 10 m·s^-1.",
      chinese: "速度为10 m/s。",
    },
    {
      english: "The speed is 10 m·s^-1.",
      chinese: "速度为每小时36公里。",
    },
    {
      english: "The speed is 3 × 10^8 m·s^-1.",
      chinese: "速度为每秒3乘以10的8次方米。",
    },
    {
      english: "Bandwidth is 10 Gbps and 500 KB/s.",
      chinese: "带宽为每秒10吉比特和每秒500千字节。",
    },
    {
      english: "The speed is 300 meters per second.",
      chinese: "速度是每秒三百米。",
    },
    {
      english: "The speed of light is 3 × 10^8 m/s.",
      chinese: "光速是每秒3乘以10的8次方米。",
    },
    // Non-compound 每 phrases must still work normally without over-matching
    {
      english: "Use 5 mg per dose.",
      chinese: "每次5毫克。",
    },
    {
      english: "Take it 2 times a day.",
      chinese: "每天2次。",
    },
  ];

  for (let i = 0; i < validCompoundCases.length; i++) {
    const { english, chinese } = validCompoundCases[i];
    assert.deepEqual(
      checkTranslationFidelity(
        [{ id: `cmp${i}`, text: english }],
        [{ ids: [`cmp${i}`], translation: chinese }],
      ),
      [],
      `expected compound unit translation to pass: "${english}" -> "${chinese}"`,
    );
  }

  // Wrong compound unit conversions or non-compound substitutes must still fail with unit_mismatch
  const wrongCompoundCases = [
    {
      english: "Do not exceed 5 mg/kg.",
      chinese: "不要超过每公斤5克。",
    },
    {
      english: "Do not exceed 5 mg/kg.",
      chinese: "不要超过每次5毫克。",
    },
    {
      english: "The concentration is 2 mg/mL.",
      chinese: "浓度为每升2毫克。",
    },
    {
      english: "Throughput reaches 100 MB/s.",
      chinese: "吞吐量达到每秒100兆比特。",
    },
    {
      english: "The speed is 10 m·s^-1.",
      chinese: "速度为每小时10公里。",
    },
    {
      english: "The speed is 10 m/s.",
      chinese: "速度为每秒10米²。",
    },
    {
      english: "The speed is 10 m/s.",
      chinese: "速度为每秒10米³。",
    },
    {
      english: "The speed is 10 m/s.",
      chinese: "速度为每秒10米^2。",
    },
    {
      english: "The speed is 10 m/s.",
      chinese: "速度为每秒10米^3。",
    },
    {
      english: "The speed is 10 m/s.",
      chinese: "速度为每秒10 m²。",
    },
    {
      english: "The speed is 10 m/s.",
      chinese: "速度为每秒10 m2。",
    },
    {
      english: "The speed is 10 m/s.",
      chinese: "速度为每秒10米平方。",
    },
    {
      english: "The speed is 10 m/s.",
      chinese: "速度为每秒10米立方。",
    },
    {
      english: "The speed is 10 m/s.",
      chinese: "速度为每秒10米二次方。",
    },
    {
      english: "The speed is 10 m/s.",
      chinese: "速度为每秒10米的平方。",
    },
    {
      english: "The speed is 10 m/s.",
      chinese: "速度为每秒10平方米。",
    },
    {
      english: "The speed is 10 m/s.",
      chinese: "速度为每秒10立方米。",
    },
    {
      english: "The speed is 10 m/s.",
      chinese: "速度为每秒10米·千克。",
    },
    {
      english: "The train travels at 100 km/h.",
      chinese: "列车以每小时100公里²行驶。",
    },
  ];
  for (let i = 0; i < wrongCompoundCases.length; i++) {
    const { english, chinese } = wrongCompoundCases[i];
    const issues = checkTranslationFidelity(
      [{ id: `cmp-bad${i}`, text: english }],
      [{ ids: [`cmp-bad${i}`], translation: chinese }],
    );
    assert.ok(
      issues.some((issue) => issue.code === "unit_mismatch"),
      `expected unit_mismatch for "${english}" -> "${chinese}"`,
    );
  }

  // A unit exponent in the translation (m·s^-1) must not mask a missing standalone -1
  const maskedOffsetIssues = checkTranslationFidelity(
    [{ id: "cmp-mask", text: "The speed is 10 m/s and the offset is -1." }],
    [{ ids: ["cmp-mask"], translation: "速度是 10 m·s^-1。" }],
  );
  assert.ok(
    maskedOffsetIssues.some((issue) => issue.code === "missing_numeric_token"),
    "unit exponent in translation must not satisfy a dropped standalone -1",
  );
});

test("Fidelity check handles algebraic subtraction and spoken Chinese powers of 10 while guarding unary negatives and wrong exponents", () => {
  const validMathCases = [
    {
      english: "We iterate up to n minus 1.",
      chinese: "我们迭代到 n 减 1。",
    },
    {
      english: "We iterate up to n minus 1.",
      chinese: "我们迭代到 n-1。",
    },
    {
      english: "The degree is k minus 1.",
      chinese: "次数是 k 减 1。",
    },
    {
      english: "Compute x minus 5.",
      chinese: "计算 x 减 5。",
    },
    {
      english: "Compute x minus 5.",
      chinese: "计算 x-5。",
    },
    {
      english: "We have a minus 5 percent return.",
      chinese: "回报率为负5%。",
    },
    {
      english: "We have a minus 5 percent return.",
      chinese: "回报率为-5%。",
    },
    {
      english: "A minus 5 percent return is expected.",
      chinese: "预期回报率为负5%。",
    },
    {
      english: "Evaluate (a + b) minus 1.",
      chinese: "计算 (a + b) 减 1。",
    },
    {
      english: "Avogadro number is 6.02 × 10^23.",
      chinese: "阿伏伽德罗常数是6.02乘以10的23次方。",
    },
    {
      english: "The electron charge is 1.6e-19.",
      chinese: "电子电荷是1.6乘以10的负19次方。",
    },
    {
      english: "Avogadro number is 6.02 × 10^23.",
      chinese: "阿伏伽德罗常数是6.02乘10的二十三次幂。",
    },
    {
      english: "The electron charge is 1.6e-19.",
      chinese: "电子电荷是1.6乘以十的负十九次方。",
    },
    {
      english: "The speed of light is 3 × 10^8 m/s.",
      chinese: "光速是3乘以10的8次方米每秒。",
    },
  ];
  for (let i = 0; i < validMathCases.length; i++) {
    const { english, chinese } = validMathCases[i];
    assert.deepEqual(
      checkTranslationFidelity(
        [{ id: `math${i}`, text: english }],
        [{ ids: [`math${i}`], translation: chinese }],
      ),
      [],
      `expected math translation to pass: "${english}" -> "${chinese}"`,
    );
  }

  // Negative guards: unary minus 5 -> 5 (including after article "a") and wrong exponents must fail
  const articleMinusWrongSign = checkTranslationFidelity(
    [{ id: "math-art-bad", text: "We have a minus 5 percent return." }],
    [{ ids: ["math-art-bad"], translation: "回报率为5%。" }],
  );
  assert.ok(
    articleMinusWrongSign.some((issue) => issue.code === "missing_numeric_token"),
    'expected missing_numeric_token for "We have a minus 5 percent return." -> "回报率为5%。"',
  );
  assert.ok(
    articleMinusWrongSign.some((issue) => issue.code === "unit_mismatch"),
    'expected unit_mismatch for "We have a minus 5 percent return." -> "回报率为5%。"',
  );

  const invalidMathCases = [
    {
      english: "The temperature is minus 5 degrees.",
      chinese: "温度是5度。",
    },
    {
      english: "Minus 5 is below zero.",
      chinese: "5小于零。",
    },
    {
      english: "The offset is negative 0.25.",
      chinese: "偏移量是0.25。",
    },
    {
      english: "Compute x minus 5.",
      chinese: "计算 x 减 -5。",
    },
    {
      english: "Avogadro number is 6.02 × 10^23.",
      chinese: "阿伏伽德罗常数是6.02乘以10的22次方。",
    },
    {
      english: "The electron charge is 1.6e-19.",
      chinese: "电子电荷是1.6乘以10的19次方。",
    },
  ];
  for (let i = 0; i < invalidMathCases.length; i++) {
    const { english, chinese } = invalidMathCases[i];
    const issues = checkTranslationFidelity(
      [{ id: `math-bad${i}`, text: english }],
      [{ ids: [`math-bad${i}`], translation: chinese }],
    );
    assert.ok(
      issues.some((issue) => issue.code === "missing_numeric_token"),
      `expected missing_numeric_token for "${english}" -> "${chinese}"`,
    );
  }
});

test("joinEnglishFragments recombines post-apostrophe split contractions and catches inverted negation while preserving spaces after closing quotes", () => {
  assert.equal(
    joinEnglishFragments(["Don'", "t exceed 0.25 mg."]),
    "Don't exceed 0.25 mg.",
  );
  assert.equal(
    joinEnglishFragments(["Don’", "t exceed 0.25 mg."]),
    "Don’t exceed 0.25 mg.",
  );
  assert.equal(joinEnglishFragments(["we'", "re ready"]), "we're ready");
  assert.equal(joinEnglishFragments(["I'", "ve seen it"]), "I've seen it");
  assert.equal(joinEnglishFragments(["it'", "ll work"]), "it'll work");
  assert.equal(joinEnglishFragments(["they'", "d agree"]), "they'd agree");
  assert.equal(joinEnglishFragments(["I'", "m here"]), "I'm here");
  assert.equal(joinEnglishFragments(["Newton'", "s law"]), "Newton's law");

  // Keep spaces after closing single quotes in normal prose
  assert.equal(
    joinEnglishFragments(["He said 'hi'", "then left."]),
    "He said 'hi' then left.",
  );
  assert.equal(
    joinEnglishFragments(["He said 'ok'", "so we continued."]),
    "He said 'ok' so we continued.",
  );

  // Split contraction must still trigger negation_polarity_loss on inverted Chinese
  const splitNegFragments = [
    { id: "sc1", text: "Don'" },
    { id: "sc2", text: "t exceed 0.25 mg." },
  ];
  const invertedIssues = checkTranslationFidelity(splitNegFragments, [
    { ids: ["sc1", "sc2"], translation: "可以超过0.25毫克。" },
  ]);
  assert.ok(
    invertedIssues.some((i) => i.code === "negation_polarity_loss"),
    "split contraction Don' + t must detect negation_polarity_loss when inverted",
  );
  assert.deepEqual(
    checkTranslationFidelity(splitNegFragments, [
      { ids: ["sc1", "sc2"], translation: "不要超过0.25毫克。" },
    ]),
    [],
  );
});

test("Fidelity check handles 一半/半数 percentages, 一半小时 vs 1.5 hours, and preserves 一个半小时 and 两半", () => {
  const validHalfCases = [
    {
      english: "50% of students passed the exam.",
      chinese: "一半的学生通过了考试。",
    },
    {
      english: "50% of students passed the exam.",
      chinese: "半数学生通过了考试。",
    },
    {
      english: "We need 0.5 hours to finish the lab.",
      chinese: "我们需要一半小时完成实验。",
    },
    {
      english: "We need 0.5 hours to finish the lab.",
      chinese: "我们需要半小时完成实验。",
    },
    {
      english: "We need 0.5 hours to finish the lab.",
      chinese: "我们需要半个小时完成实验。",
    },
    {
      english: "We need 1.5 hours for this experiment.",
      chinese: "这个实验需要一个半小时。",
    },
    {
      english: "We need 2.5 hours for this experiment.",
      chinese: "这个实验需要两半小时。",
    },
    {
      english: "The score is 2.5.",
      chinese: "分数是两半。",
    },
    {
      english: "The project took 2.5 years.",
      chinese: "这个项目用了两年半。",
    },
  ];

  for (let i = 0; i < validHalfCases.length; i++) {
    const { english, chinese } = validHalfCases[i];
    assert.deepEqual(
      checkTranslationFidelity(
        [{ id: `half-ok-${i}`, text: english }],
        [{ ids: [`half-ok-${i}`], translation: chinese }],
      ),
      [],
      `expected half phrasing to pass: "${english}" -> "${chinese}"`,
    );
  }

  // 一半小时 is 0.5 h, NOT 1.5 h
  const misparsedHalfHour = checkTranslationFidelity(
    [{ id: "half-bad-1", text: "We need 1.5 hours for this experiment." }],
    [{ ids: ["half-bad-1"], translation: "这个实验需要一半小时。" }],
  );
  assert.ok(
    misparsedHalfHour.some((i) => i.code === "missing_numeric_token"),
    "一半小时 must fail missing_numeric_token for 1.5 hours",
  );
  assert.ok(
    misparsedHalfHour.some((i) => i.code === "unit_mismatch"),
    "一半小时 must fail unit_mismatch for 1.5 hours",
  );

  // 半数 without a unit must not satisfy 0.5 hours
  const halfCountForHours = checkTranslationFidelity(
    [{ id: "half-bad-2", text: "We need 0.5 hours." }],
    [{ ids: ["half-bad-2"], translation: "我们需要半数样本。" }],
  );
  assert.ok(
    halfCountForHours.some((i) => i.code === "unit_mismatch"),
    "半数 without a time unit must fail unit_mismatch for 0.5 hours",
  );
});

test("Fidelity check handles bare powers of 10 (10^n and 10ⁿ) while guarding 210^3, 10^2.5, plain 10, and mantissa scientific notation", () => {
  const validBarePowerCases = [
    {
      english: "The pulse lasts 10^-3 s.",
      chinese: "脉冲持续 10^-3 秒。",
    },
    {
      english: "The pulse lasts 10^-3 s.",
      chinese: "脉冲持续 1 毫秒。",
    },
    {
      english: "The pulse lasts 10⁻³ s.",
      chinese: "脉冲持续 0.001 秒。",
    },
    {
      english: "The sample size is 10^4.",
      chinese: "样本量是 10^4。",
    },
    {
      english: "The sample size is 10^4.",
      chinese: "样本量是 10000。",
    },
    {
      english: "The sample size is 10⁴.",
      chinese: "样本量是 1万。",
    },
    {
      english: "The offset is -10^3 m.",
      chinese: "偏移量是 -10^3 米。",
    },
    {
      english: "The offset is -10^3 m.",
      chinese: "偏移量是 -1 千米。",
    },
    {
      english: "The offset is negative 10^-3 s.",
      chinese: "偏移量是 -1 毫秒。",
    },
    {
      english: "The offset is -10^4.",
      chinese: "偏移量是负10^4。",
    },
    {
      english: "The sample size is 10^4.",
      chinese: "样本量是十的四次方。",
    },
    {
      english: "The sample size is 10⁴.",
      chinese: "样本量是10的4次幂。",
    },
    {
      english: "The pulse lasts 10^-3 s.",
      chinese: "脉冲持续十的负三次方秒。",
    },
    {
      english: "The pulse lasts 10^-3 s.",
      chinese: "脉冲持续10的负3次幂秒。",
    },
    {
      english: "The pulse lasts 10⁻³ s.",
      chinese: "脉冲持续10的-3次方秒。",
    },
    {
      english: "The offset is -10^3 m.",
      chinese: "偏移量是负十的三次方米。",
    },
    {
      english: "The offset is -10^4.",
      chinese: "偏移量是-10的4次方。",
    },
    {
      english: "Take 10 samples.",
      chinese: "取 10 个样本。",
    },
    {
      english: "The speed of light is 3 × 10^8 m/s.",
      chinese: "光速是 3 × 10^8 米每秒。",
    },
    {
      english: "Evaluate 210^3 and 10^2.5.",
      chinese: "计算 210^3 和 10^2.5。",
    },
  ];

  for (let i = 0; i < validBarePowerCases.length; i++) {
    const { english, chinese } = validBarePowerCases[i];
    assert.deepEqual(
      checkTranslationFidelity(
        [{ id: `pow-ok-${i}`, text: english }],
        [{ ids: [`pow-ok-${i}`], translation: chinese }],
      ),
      [],
      `expected bare power case to pass: "${english}" -> "${chinese}"`,
    );
  }

  // 10^4 must not match plain 10
  const plainTenForPower = checkTranslationFidelity(
    [{ id: "pow-bad-1", text: "The sample size is 10^4." }],
    [{ ids: ["pow-bad-1"], translation: "样本量是 10。" }],
  );
  assert.ok(
    plainTenForPower.some((i) => i.code === "missing_numeric_token"),
    "plain 10 must fail missing_numeric_token for 10^4",
  );

  // 10^-3 s must not match 10 s or -3 s
  const splitBarePower = checkTranslationFidelity(
    [{ id: "pow-bad-2", text: "The pulse lasts 10^-3 s." }],
    [{ ids: ["pow-bad-2"], translation: "脉冲持续 10 秒，误差 -3 秒。" }],
  );
  assert.ok(
    splitBarePower.some((i) => i.code === "missing_numeric_token"),
    "10 and -3 must fail missing_numeric_token for 10^-3 s",
  );
  assert.ok(
    splitBarePower.some((i) => i.code === "unit_mismatch"),
    "10 s and -3 s must fail unit_mismatch for 10^-3 s",
  );

  // Dropping sign on -10^3 m must fail
  const wrongSignBarePower = checkTranslationFidelity(
    [{ id: "pow-bad-3", text: "The offset is -10^3 m." }],
    [{ ids: ["pow-bad-3"], translation: "偏移量是 10^3 米。" }],
  );
  assert.ok(
    wrongSignBarePower.some((i) => i.code === "missing_numeric_token"),
    "dropping negative sign on -10^3 m must fail missing_numeric_token",
  );
  assert.ok(
    wrongSignBarePower.some((i) => i.code === "unit_mismatch"),
    "dropping negative sign on -10^3 m must fail unit_mismatch",
  );

  // Guard: 210^3 must not satisfy 10^3, 10^2.5 must not satisfy 10^2, and 二十的四次方 / 210的4次方 / wrong Chinese sign must fail
  assert.ok(
    checkTranslationFidelity(
      [{ id: "pow-guard-1", text: "The count is 10^3." }],
      [{ ids: ["pow-guard-1"], translation: "数量是 210^3。" }],
    ).some((i) => i.code === "missing_numeric_token"),
    "210^3 must not match bare 10^3",
  );
  assert.ok(
    checkTranslationFidelity(
      [{ id: "pow-guard-2", text: "The count is 10^2." }],
      [{ ids: ["pow-guard-2"], translation: "数量是 10^2.5。" }],
    ).some((i) => i.code === "missing_numeric_token"),
    "10^2.5 must not match bare 10^2",
  );
  assert.ok(
    checkTranslationFidelity(
      [{ id: "pow-guard-3", text: "The sample size is 10^4." }],
      [{ ids: ["pow-guard-3"], translation: "样本量是二十的四次方。" }],
    ).some((i) => i.code === "missing_numeric_token"),
    "二十的四次方 must not match 10^4",
  );
  assert.ok(
    checkTranslationFidelity(
      [{ id: "pow-guard-4", text: "The sample size is 10^4." }],
      [{ ids: ["pow-guard-4"], translation: "样本量是210的4次方。" }],
    ).some((i) => i.code === "missing_numeric_token"),
    "210的4次方 must not match 10^4",
  );
  const wrongSignSpokenPower = checkTranslationFidelity(
    [{ id: "pow-guard-5", text: "The pulse lasts 10^-3 s." }],
    [{ ids: ["pow-guard-5"], translation: "脉冲持续十的三次方秒。" }],
  );
  assert.ok(
    wrongSignSpokenPower.some((i) => i.code === "missing_numeric_token"),
    "十的三次方秒 must fail missing_numeric_token for 10^-3 s",
  );
  assert.ok(
    wrongSignSpokenPower.some((i) => i.code === "unit_mismatch"),
    "十的三次方秒 must fail unit_mismatch for 10^-3 s",
  );
});

test("Fidelity check preserves overflowing and underflowing powers of 10 symbolically", () => {
  const validSymbolicPowerCases = [
    {
      english: "The count is 10^400.",
      chinese: "数量是 10^400。",
    },
    {
      english: "The count is 10^400.",
      chinese: "数量是 10⁴⁰⁰。",
    },
    {
      english: "The count is 10^400.",
      chinese: "数量是十的四百次方。",
    },
    {
      english: "The count is 10^400.",
      chinese: "数量是10的400次幂。",
    },
    {
      english: "The count is 10^400.",
      chinese: "数量是 1e400。",
    },
    {
      english: "The probability is 10^-400.",
      chinese: "概率是 10^-400。",
    },
    {
      english: "The probability is 10^-400.",
      chinese: "概率是 10⁻⁴⁰⁰。",
    },
    {
      english: "The probability is 10^-400.",
      chinese: "概率是十的负四百次方。",
    },
    {
      english: "The probability is 10^-400.",
      chinese: "概率是10的负400次幂。",
    },
    {
      english: "The probability is 10^-400.",
      chinese: "概率是 1e-400。",
    },
    {
      english: "The value is 3 × 10^400.",
      chinese: "值是 3乘以10的400次方。",
    },
    {
      english: "The pulse lasts 10^-400 s.",
      chinese: "脉冲持续 10^-400 秒。",
    },
    {
      english: "The pulse lasts 10^-400 s.",
      chinese: "脉冲持续 10^-397 毫秒。",
    },
  ];

  for (let i = 0; i < validSymbolicPowerCases.length; i++) {
    const { english, chinese } = validSymbolicPowerCases[i];
    assert.deepEqual(
      checkTranslationFidelity(
        [{ id: `sym-ok-${i}`, text: english }],
        [{ ids: [`sym-ok-${i}`], translation: chinese }],
      ),
      [],
      `expected symbolic power translation to pass: "${english}" -> "${chinese}"`,
    );
  }

  const invalidSymbolicPowerCases = [
    {
      english: "The count is 10^400.",
      chinese: "这个数很大。",
      reason: "omitted overflowing 10^400 must fail missing_numeric_token",
    },
    {
      english: "The probability is 10^-400.",
      chinese: "概率是 0。",
      reason: "underflowing 10^-400 must not be accepted as 0",
    },
    {
      english: "The probability is 10^-400.",
      chinese: "概率为零。",
      reason: "underflowing 10^-400 must not be accepted as 零",
    },
    {
      english: "The count is 10^400.",
      chinese: "数量是 10^401。",
      reason: "mismatched symbolic exponent 10^401 must fail for 10^400",
    },
    {
      english: "The probability is 10^-400.",
      chinese: "概率是 10^-399。",
      reason: "mismatched symbolic exponent 10^-399 must fail for 10^-400",
    },
    {
      english: "The offset is -10^400.",
      chinese: "偏移量是 10^400。",
      reason: "dropped negative sign on -10^400 must fail",
    },
    {
      english: "The value is 3 × 10^400.",
      chinese: "这个值极大。",
      reason: "omitted overflowing 3 × 10^400 must fail",
    },
  ];

  for (let i = 0; i < invalidSymbolicPowerCases.length; i++) {
    const { english, chinese, reason } = invalidSymbolicPowerCases[i];
    const issues = checkTranslationFidelity(
      [{ id: `sym-bad-${i}`, text: english }],
      [{ ids: [`sym-bad-${i}`], translation: chinese }],
    );
    assert.ok(
      issues.some((issue) => issue.code === "missing_numeric_token"),
      reason,
    );
  }

  const underflowWithUnitZero = checkTranslationFidelity(
    [{ id: "sym-unit-bad", text: "The pulse lasts 10^-400 s." }],
    [{ ids: ["sym-unit-bad"], translation: "脉冲持续 0 秒。" }],
  );
  assert.ok(
    underflowWithUnitZero.some((i) => i.code === "missing_numeric_token"),
    "0 秒 must fail missing_numeric_token for 10^-400 s",
  );
  assert.ok(
    underflowWithUnitZero.some((i) => i.code === "unit_mismatch"),
    "0 秒 must fail unit_mismatch for 10^-400 s",
  );
});

test("Fidelity check propagates units across Chinese percentage and measurement ranges while guarding repeated prefixes and mixed units", () => {
  const validRangeCases = [
    {
      english: "The share went from 10% to 20%.",
      chinese: "占比从百分之十到二十",
    },
    {
      english: "The share went from 10% to 20%.",
      chinese: "占比从百分之十到二十。",
    },
    {
      english: "The share went from 10% to 20%.",
      chinese: "占比在百分之十到二十之间。",
    },
    {
      english: "10% to 20% of students passed.",
      chinese: "百分之十到二十的学生通过了。",
    },
    {
      english: "Between 10% and 20% of cells responded.",
      chinese: "百分之十到二十的细胞有反应。",
    },
    {
      english: "Between 10% and 20% of cells responded.",
      chinese: "百分之10到20的细胞有反应。",
    },
    {
      english: "Between 10% and 20% of cells responded.",
      chinese: "百分之十到百分之二十的细胞有反应。",
    },
    {
      english: "Administer 10 mg to 20 mg of the drug.",
      chinese: "给予十到二十毫克该药物。",
    },
    {
      english: "Administer 10 mg to 20 mg of the drug.",
      chinese: "给予十到20毫克该药物。",
    },
    {
      english: "Administer 10 mg to 20 mg of the drug.",
      chinese: "给予十至二十毫克该药物。",
    },
    {
      english: "The distance is 1 km to 2 km.",
      chinese: "距离是一到两千米。",
    },
    {
      english: "Wait 5 to 10 minutes.",
      chinese: "等待5-10分钟。",
    },
  ];

  for (let i = 0; i < validRangeCases.length; i++) {
    const { english, chinese } = validRangeCases[i];
    assert.deepEqual(
      checkTranslationFidelity(
        [{ id: `range-ok-${i}`, text: english }],
        [{ ids: [`range-ok-${i}`], translation: chinese }],
      ),
      [],
      `expected Chinese range case to pass: "${english}" -> "${chinese}"`,
    );
  }

  // Non-percent unit, scaled count, currency, temperature/energy suffix, or fraction/time separator on upper bound of 百分之 range must not be treated as %
  const nonPercentUpper = checkTranslationFidelity(
    [{ id: "range-bad-1", text: "Between 10% and 20% of cells responded." }],
    [{ ids: ["range-bad-1"], translation: "百分之十到20毫克的细胞有反应。" }],
  );
  assert.ok(
    nonPercentUpper.some((i) => i.code === "unit_mismatch"),
    "百分之十到20毫克 must not attach % to 20毫克",
  );

  for (const [id, chinese, expectMissingNum] of [
    ["range-scaled-1", "百分之十到20万人通过了。", true],
    ["range-scaled-2", "百分之十到20万元。", true],
    ["range-scaled-3", "百分之十到二十万人通过了。", true],
    ["range-currency-1", "百分之十到20元。", false],
    ["range-currency-2", "百分之十到20美元。", false],
    ["range-count-1", "百分之十到20人通过了。", false],
    ["range-currency-cn", "百分之十到二十元。", false],
  ]) {
    const issues = checkTranslationFidelity(
      [{ id, text: "10% to 20% of students passed." }],
      [{ ids: [id], translation: chinese }],
    );
    assert.ok(
      issues.some((i) => i.code === "unit_mismatch"),
      `${chinese} must fail unit_mismatch for 10% to 20%`,
    );
    if (expectMissingNum) {
      assert.ok(
        issues.some((i) => i.code === "missing_numeric_token"),
        `${chinese} must fail missing_numeric_token for 10% to 20%`,
      );
    }
  }

  for (const [id, chinese] of [
    ["range-temp-degc", "占比从百分之十到20°C。"],
    ["range-temp-symbol", "占比从百分之十到20℃。"],
    ["range-temp-cn", "占比从百分之十到20摄氏度。"],
    ["range-temp-cn-num", "占比从百分之十到二十摄氏度。"],
    ["range-energy-kwh", "占比从百分之十到20kWh。"],
    ["range-energy-cn", "占比从百分之十到20千瓦时。"],
    ["range-fraction", "占比从百分之十到20/30。"],
    ["range-fraction-fw", "占比从百分之十到20／30。"],
    ["range-time-fw", "占比从百分之十到20：30。"],
    ["range-time-ascii", "占比从百分之十到20:30。"],
  ]) {
    const issues = checkTranslationFidelity(
      [{ id, text: "The share went from 10% to 20%." }],
      [{ ids: [id], translation: chinese }],
    );
    assert.ok(
      issues.some((i) => i.code === "unit_mismatch"),
      `${chinese} must fail unit_mismatch for "The share went from 10% to 20%."`,
    );
  }

  // Wrong unit on Chinese measurement range must still fail
  const wrongRangeUnit = checkTranslationFidelity(
    [{ id: "range-bad-2", text: "Administer 10 mg to 20 mg of the drug." }],
    [{ ids: ["range-bad-2"], translation: "给予十到二十微克该药物。" }],
  );
  assert.ok(
    wrongRangeUnit.some((i) => i.code === "unit_mismatch"),
    "十到二十微克 must fail unit_mismatch for 10 mg to 20 mg",
  );
});

test("Fidelity check handles exponent units (acceleration, area, volume), guards trailing exponents, and masks standalone exponent unit tokens symmetrically", () => {
  const validExponentCases = [
    // 5 core valid translations from regression set
    {
      english: "Gravity accelerates objects at 9.8 m/s².",
      chinese: "重力使物体以 9.8 米每二次方秒加速。",
    },
    {
      english: "The room has an area of 25 m².",
      chinese: "这个房间的面积是 25 平方米。",
    },
    {
      english: "The sample volume is 10 cm³.",
      chinese: "样品体积是 10 立方厘米。",
    },
    {
      english: "Velocity is measured in m·s^-1.",
      chinese: "速度的单位是 m·s^-1。",
    },
    {
      english: "Velocity is measured in m·s^-1.",
      chinese: "速度的单位是米每秒。",
    },
    // Additional valid forms and SI equivalences
    {
      english: "Gravity accelerates objects at 9.8 m/s^2.",
      chinese: "重力加速度是 9.8 米每二次方秒。",
    },
    {
      english: "Gravity accelerates objects at 9.8 m·s^-2.",
      chinese: "重力加速度是 9.8 米每二次方秒。",
    },
    {
      english: "Gravity accelerates objects at 9.8 m·s⁻².",
      chinese: "重力加速度是 9.8 m/s²。",
    },
    {
      english: "Acceleration is 9.8 meters per second squared.",
      chinese: "加速度是 9.8 米每平方秒。",
    },
    {
      english: "The area is 25 m^2.",
      chinese: "面积是 25 m²。",
    },
    {
      english: "The park covers 2 km².",
      chinese: "公园面积为 2 平方公里。",
    },
    {
      english: "The park covers 2 km².",
      chinese: "公园面积为 2000000 平方米。",
    },
    {
      english: "The chip area is 50 mm².",
      chinese: "芯片面积为 50 平方毫米。",
    },
    {
      english: "The patch is 1 cm².",
      chinese: "贴片面积为 100 平方毫米。",
    },
    {
      english: "The volume is 10 cm³.",
      chinese: "体积是 10 毫升。",
    },
    {
      english: "The volume is 10 cm^3.",
      chinese: "体积是 10 毫升。",
    },
    {
      english: "The tank holds 2 m³ of water.",
      chinese: "水箱能装 2000 升水。",
    },
    {
      english: "The droplet volume is 5 mm³.",
      chinese: "液滴体积是 5 微升。",
    },
    {
      english: "The velocity is 10 m·s^-1.",
      chinese: "速度是 10 米每秒。",
    },
    {
      english: "The velocity is 10m·s^-1.",
      chinese: "速度是 10 m·s⁻¹。",
    },
    {
      english: "The area is 25m^2.",
      chinese: "面积是 25 平方米。",
    },
    {
      english: "Acceleration is measured in m/s^2 and volume in cm^3.",
      chinese: "加速度的单位是米每二次方秒，体积的单位是立方厘米。",
    },
    {
      english: "Velocity is measured in m·s⁻¹ and acceleration in m·s⁻².",
      chinese: "速度的单位是米每秒，加速度的单位是米每二次方秒。",
    },
    {
      english: "The acceleration is 9.8 m/s².",
      chinese: "加速度是9.8米每秒平方。",
    },
    {
      english: "The acceleration is 9.8 m/s².",
      chinese: "加速度是9.8米每秒的平方。",
    },
    {
      english: "The acceleration is 9.8 m/s².",
      chinese: "加速度是9.8米每秒二次方。",
    },
    {
      english: "The acceleration is 9.8 m/s².",
      chinese: "加速度是9.8米/秒平方。",
    },
    {
      english: "The acceleration is 9.8 m/s² and the count is 2.",
      chinese: "加速度是9.8米每二次方秒，数量是2。",
    },
    {
      english: "The area is 25 m^2 and the count is 2.",
      chinese: "面积是25米²，数量是2。",
    },
    {
      english: "Calculate m^2 plus 5.",
      chinese: "计算m^2加5。",
    },
    {
      english: "Calculate m^2 plus 5.",
      chinese: "计算m²加5。",
    },
    {
      english: "Calculate m^3 plus 5.",
      chinese: "计算m³加5。",
    },
    {
      english: "The scaling is 25 m^2.5.",
      chinese: "标度是 25 m^2.5。",
    },
  ];

  for (let i = 0; i < validExponentCases.length; i++) {
    const { english, chinese } = validExponentCases[i];
    assert.deepEqual(
      checkTranslationFidelity(
        [{ id: `exp-ok-${i}`, text: english }],
        [{ ids: [`exp-ok-${i}`], translation: chinese }],
      ),
      [],
      `expected valid exponent unit translation to pass: "${english}" -> "${chinese}"`,
    );
  }

  // Corrupted exponent pairs (dropped, added, or altered exponents) must fail with unit_mismatch
  const corruptedExponentCases = [
    {
      english: "Gravity accelerates objects at 9.8 m/s².",
      chinese: "重力使物体以 9.8 米每秒加速。",
    },
    {
      english: "The room has an area of 25 m².",
      chinese: "这个房间的面积是 25 米。",
    },
    {
      english: "The cable length is 25 m.",
      chinese: "电缆长度是 25 m²。",
    },
    {
      english: "The speed is 10 m/s.",
      chinese: "速度是 10 m/s²。",
    },
    {
      english: "The sample volume is 10 cm³.",
      chinese: "样品体积是 10 厘米。",
    },
    {
      english: "The sample volume is 10 cm³.",
      chinese: "样品体积是 10 平方厘米。",
    },
    {
      english: "The cable length is 25 m.",
      chinese: "电缆长度是 25 m⁴。",
    },
    {
      english: "The pulse lasts 10 s.",
      chinese: "脉冲持续 10 s²。",
    },
    {
      english: "The speed is 10 m/s.",
      chinese: "速度是 10 m/s³。",
    },
    {
      english: "The area is 25 m².",
      chinese: "面积是 25 m^2.5。",
    },
    {
      english: "The area is 25 m².",
      chinese: "面积是 25 m^2/3。",
    },
    {
      english: "The acceleration is 9.8 m/s².",
      chinese: "加速度是 9.8 米每秒立方。",
    },
  ];

  for (let i = 0; i < corruptedExponentCases.length; i++) {
    const { english, chinese } = corruptedExponentCases[i];
    const issues = checkTranslationFidelity(
      [{ id: `exp-bad-${i}`, text: english }],
      [{ ids: [`exp-bad-${i}`], translation: chinese }],
    );
    assert.ok(
      issues.some((issue) => issue.code === "unit_mismatch"),
      `expected unit_mismatch for "${english}" -> "${chinese}"`,
    );
  }

  // Unlisted source powers (e.g. m⁴, s²) must not degrade to base units
  assert.deepEqual(
    checkTranslationFidelity(
      [{ id: "exp-unlisted-1", text: "The moment scales as 10 m⁴." }],
      [{ ids: ["exp-unlisted-1"], translation: "惯性矩按 10 米的四次方缩放。" }],
    ),
    [],
    "unlisted m⁴ must not degrade to base unit m and cause false unit_mismatch",
  );
  assert.deepEqual(
    checkTranslationFidelity(
      [{ id: "exp-unlisted-2", text: "The variance is 4 s²." }],
      [{ ids: ["exp-unlisted-2"], translation: "方差是 4 秒的平方。" }],
    ),
    [],
    "unlisted s² must not degrade to base unit s and cause false unit_mismatch",
  );

  // Exponent unit tokens in translation (SI and Chinese spellings) must not mask a dropped standalone number,
  // algebraic exponents must not be masked as units, and fractional powers must not match integer-exponent prefixes
  const missingNumericCases = [
    {
      english: "The area is 25 m^2 and the count is 2.",
      chinese: "面积是 25 m^2。",
      reason: "m^2 in translation must not satisfy a dropped standalone 2",
    },
    {
      english: "The area is 25 m^2 and the count is 2.",
      chinese: "面积是25米²。",
      reason: "米² in translation must not satisfy a dropped standalone 2",
    },
    {
      english: "The area is 25 m^2 and the count is 2.",
      chinese: "面积是 25 m²。",
      reason: "m² in translation must not satisfy a dropped standalone 2",
    },
    {
      english: "The acceleration is 9.8 m/s² and the count is 2.",
      chinese: "加速度是9.8米每二次方秒。",
      reason: "米每二次方秒 in translation must not satisfy a dropped standalone 2",
    },
    {
      english: "The acceleration is 9.8 m/s² and the count is 2.",
      chinese: "加速度是9.8米每秒²。",
      reason: "米每秒² in translation must not satisfy a dropped standalone 2",
    },
    {
      english: "The acceleration is 9.8 m/s² and the count is 2.",
      chinese: "加速度是9.8米每2次方秒。",
      reason: "米每2次方秒 in translation must not satisfy a dropped standalone 2",
    },
    {
      english: "The acceleration is 9.8 m/s² and the count is 2.",
      chinese: "加速度是九点八米每二次方秒。",
      reason: "Chinese numeral + 米每二次方秒 must not satisfy a dropped standalone 2",
    },
    {
      english: "Acceleration is measured in m/s^2 and the count is 2.",
      chinese: "加速度的单位是米每二次方秒。",
      reason: "standalone 米每二次方秒 must not satisfy a dropped standalone 2",
    },
    {
      english: "Calculate m^2 plus 5.",
      chinese: "计算m加5。",
      reason: "standalone algebraic m^2 must preserve its exponent expectation",
    },
    {
      english: "Calculate m^3 plus 5.",
      chinese: "计算m加5。",
      reason: "standalone algebraic m^3 must preserve its exponent expectation",
    },
    {
      english: "The scaling is 25 m^2.5.",
      chinese: "标度是 25 m²。",
      reason: "25 m^2.5 must not be accepted as 25 m²",
    },
  ];

  for (let i = 0; i < missingNumericCases.length; i++) {
    const { english, chinese, reason } = missingNumericCases[i];
    const issues = checkTranslationFidelity(
      [{ id: `exp-mask-${i}`, text: english }],
      [{ ids: [`exp-mask-${i}`], translation: chinese }],
    );
    assert.ok(
      issues.some((issue) => issue.code === "missing_numeric_token"),
      `${reason}: "${english}" -> "${chinese}"`,
    );
  }
});

test("Fidelity check handles compound ratio units, denominator/negative exponents, en-dash ranges, and source/Chinese range propagation", () => {
  // 1. Valid STEM compound ratio units, SI conversions, prefix-per phrasings, and unlisted ratio guards
  const validCompoundCases = [
    {
      english: "The concentration is 5 mg/L.",
      chinese: "浓度是 5 毫克每升。",
    },
    {
      english: "The concentration is 5 mg/L.",
      chinese: "浓度是每升 5 毫克。",
    },
    {
      english: "The concentration is 5 mg/L.",
      chinese: "浓度是 5 微克每毫升。",
    },
    {
      english: "The concentration is 5 mg/L.",
      chinese: "浓度是每毫升 5 微克。",
    },
    {
      english: "The concentration is 1000 mg/L.",
      chinese: "浓度是 1 毫克每毫升。",
    },
    {
      english: "The concentration is 500 μg/mL.",
      chinese: "浓度是 0.5 毫克/毫升。",
    },
    {
      english: "The flow rate is 10 mL/min.",
      chinese: "流速是每分钟 10 毫升。",
    },
    {
      english: "The speed is 50 cm/s.",
      chinese: "速度是 0.5 米每秒。",
    },
    {
      english: "The speed is 50 cm/s.",
      chinese: "速度是每秒 50 厘米。",
    },
    {
      english: "The speed is 20 mm/s.",
      chinese: "速度是 2 厘米每秒。",
    },
    {
      english: "The speed is 20 mm/s.",
      chinese: "速度是每秒 20 毫米。",
    },
    {
      english: "The density is 1000 kg/m^3.",
      chinese: "密度是 1000 千克每立方米。",
    },
    {
      english: "The density is 1000 kg/m³.",
      chinese: "密度是每立方米 1000 公斤。",
    },
    {
      english: "The density is 1000 kg·m^-3.",
      chinese: "密度是 1000 千克/米³。",
    },
    {
      english: "The dose is 50 mg/m^2.",
      chinese: "剂量是 50 毫克每平方米。",
    },
    {
      english: "The dose is 50 mg/m².",
      chinese: "剂量是每平方米 50 毫克。",
    },
    {
      english: "The blood glucose is 90 mg/dL.",
      chinese: "血糖是 90 毫克每分升。",
    },
    {
      english: "The blood glucose is 90 mg/dL.",
      chinese: "血糖是 90 mg／dL。",
    },
    {
      english: "The irradiance is 100 W/m^2.",
      chinese: "辐照度是 100 瓦每平方米。",
    },
    {
      english: "The density is 1.2 g/cm^3.",
      chinese: "密度是 1.2 克每立方厘米。",
    },
    {
      english: "The carrier concentration is 10^15 cm^-3.",
      chinese: "载流子浓度是 10^15 每立方厘米。",
    },
    {
      english: "The carrier concentration is 10^15 cm⁻³.",
      chinese: "载流子浓度是 10^15 每立方厘米。",
    },
    {
      english: "Density is measured in kg/m^3 and dose in mg/m^2.",
      chinese: "密度以千克每立方米计量，剂量以毫克每平方米计量。",
    },
  ];

  for (let i = 0; i < validCompoundCases.length; i++) {
    const { english, chinese } = validCompoundCases[i];
    assert.deepEqual(
      checkTranslationFidelity(
        [{ id: `cmp-ok-${i}`, text: english }],
        [{ ids: [`cmp-ok-${i}`], translation: chinese }],
      ),
      [],
      `expected valid compound/exponent translation for "${english}" -> "${chinese}"`,
    );
  }

  // 2. Dropped denominators and 10x–1000x compound ratio unit errors must be flagged
  const badCompoundCases = [
    {
      english: "The concentration is 5 mg/L.",
      chinese: "浓度是 5 毫克。",
    },
    {
      english: "The concentration is 5 mg/L.",
      chinese: "浓度是 5 毫克每毫升。",
    },
    {
      english: "The concentration is 5 μg/mL.",
      chinese: "浓度是 5 微克。",
    },
    {
      english: "The concentration is 5 μg/mL.",
      chinese: "浓度是 5 毫克每毫升。",
    },
    {
      english: "The flow rate is 10 mL/min.",
      chinese: "流速是 10 毫升。",
    },
    {
      english: "The speed is 50 cm/s.",
      chinese: "速度是 50 厘米。",
    },
    {
      english: "The speed is 50 cm/s.",
      chinese: "速度是 50 米每秒。",
    },
    {
      english: "The speed is 20 mm/s.",
      chinese: "速度是 20 厘米每秒。",
    },
    {
      english: "The density is 1000 kg/m^3.",
      chinese: "密度是 1000 千克。",
    },
    {
      english: "The dose is 50 mg/m^2.",
      chinese: "剂量是 50 毫克。",
    },
  ];

  for (let i = 0; i < badCompoundCases.length; i++) {
    const { english, chinese } = badCompoundCases[i];
    const issues = checkTranslationFidelity(
      [{ id: `cmp-bad-${i}`, text: english }],
      [{ ids: [`cmp-bad-${i}`], translation: chinese }],
    );
    assert.ok(
      issues.some((issue) => issue.code === "unit_mismatch"),
      `expected unit_mismatch for "${english}" -> "${chinese}"`,
    );
  }

  // 3. Denominator/negative exponents in translation must not mask dropped standalone numbers,
  // and algebraic / fractional exponents must remain guarded
  const exponentMaskGuardCases = [
    {
      english: "The density is 1000 kg/m^3 and the factor is 3.",
      chinese: "密度是 1000 kg/m^3。",
      reason: "kg/m^3 must not mask dropped standalone 3",
    },
    {
      english: "The dose is 50 mg/m^2 and the count is 2.",
      chinese: "剂量是 50 mg/m^2。",
      reason: "mg/m^2 must not mask dropped standalone 2",
    },
    {
      english: "The carrier concentration is 10^15 cm^-3 and the charge is -3.",
      chinese: "载流子浓度是 10^15 cm^-3。",
      reason: "cm^-3 must not mask dropped standalone -3",
    },
    {
      english: "The density is 1000 kg/m^3 and the factor is 3.",
      chinese: "密度是 1000 千克/米³。",
      reason: "千克/米³ must not mask dropped standalone 3",
    },
    {
      english: "Evaluate x/m^2 + 1.",
      chinese: "计算 x 除以 m 加 1。",
      reason: "algebraic x/m^2 must preserve its exponent 2",
    },
    {
      english: "The density scales as 10 kg/m^3.5.",
      chinese: "密度按 10 kg/m³ 缩放。",
      reason: "fractional exponent kg/m^3.5 must not match kg/m^3",
    },
  ];

  for (let i = 0; i < exponentMaskGuardCases.length; i++) {
    const { english, chinese, reason } = exponentMaskGuardCases[i];
    const issues = checkTranslationFidelity(
      [{ id: `cmp-exp-mask-${i}`, text: english }],
      [{ ids: [`cmp-exp-mask-${i}`], translation: chinese }],
    );
    assert.ok(
      issues.some((issue) => issue.code === "missing_numeric_token"),
      `${reason}: "${english}" -> "${chinese}"`,
    );
  }

  // 4. Valid en-dash ranges, English source-range unit propagation, and Chinese scale-range propagation
  const validRangeCases = [
    {
      english: "The accuracy is 10–20%.",
      chinese: "准确率是 10–20%。",
    },
    {
      english: "Take 0.25-0.5 mg daily.",
      chinese: "每天服用 250 到 500 微克。",
    },
    {
      english: "Take 0.25–0.5 mg daily.",
      chinese: "每天服用 250–500 微克。",
    },
    {
      english: "The score improved from 10 to 20%.",
      chinese: "分数从 10% 提高到 20%。",
    },
    {
      english: "The score is from 10 to 20%.",
      chinese: "分数在百分之十到二十之间。",
    },
    {
      english: "The velocity is between 10 and 20 cm/s.",
      chinese: "速度在 0.1 到 0.2 米每秒之间。",
    },
    {
      english: "The distance is 10 to 20 km.",
      chinese: "距离是 1 到 2 万米。",
    },
    {
      english: "The distance is 10 to 20 km.",
      chinese: "距离是 1–2 万米。",
    },
    {
      english: "The distance is 10 to 20 km.",
      chinese: "距离是一到两万米。",
    },
    {
      english: "The population is 10,000 to 20,000 people.",
      chinese: "人口是 1 到 2 万人。",
    },
    {
      english: "The altitude is 500 to 10,000 meters.",
      chinese: "海拔是 500 到 1 万米。",
    },
    {
      english: "The distance is 10,000 to 20,000 meters.",
      chinese: "距离是 1万到2万米。",
    },
    {
      english: "The distance is 1 to 2 km.",
      chinese: "距离是 1 到 2 千米。",
    },
    {
      english: "We have 5 samples and 10 mg of reagent.",
      chinese: "我们有 5 个样本和 10 毫克试剂。",
    },
    {
      english: "The temperature range is -20,000 to -10,000 meters.",
      chinese: "温度范围是 -2 到 -1 万米。",
    },
    {
      english: "The range is -20,000 to -10,000 meters.",
      chinese: "范围是负 2 到负 1 万米。",
    },
    {
      english: "The range is -20,000 to -10,000 meters.",
      chinese: "范围是负二到负一万米。",
    },
    {
      english: "The range is -10 to 20,000 meters.",
      chinese: "范围是 -10 到 2 万米。",
    },
    {
      english: "The distance is 1,000 to 2,000 meters.",
      chinese: "距离是 1 千到 2 千米。",
    },
    {
      english: "The distance is 1,000 to 2,000 meters.",
      chinese: "距离是一千到两千米。",
    },
    {
      english: "Assign group 1 to 50 mg.",
      chinese: "将第 1 组分配为 50 毫克。",
    },
    {
      english: "Set channel 1 to 5 kHz.",
      chinese: "将通道 1 设置为 5 千赫兹。",
    },
  ];

  for (let i = 0; i < validRangeCases.length; i++) {
    const { english, chinese } = validRangeCases[i];
    assert.deepEqual(
      checkTranslationFidelity(
        [{ id: `rng-ok-${i}`, text: english }],
        [{ ids: [`rng-ok-${i}`], translation: chinese }],
      ),
      [],
      `expected valid range translation for "${english}" -> "${chinese}"`,
    );
  }

  // 5. Mismatched range units and scale errors must be flagged
  const badRangeUnitCases = [
    {
      english: "Take 0.25-0.5 mg daily.",
      chinese: "每天服用 0.25 克到 0.5 毫克。",
    },
    {
      english: "The score improved from 10 to 20%.",
      chinese: "分数是 10 米到 20%。",
    },
    {
      english: "The distance is 1 to 2 km.",
      chinese: "距离是 1 到 2 万米。",
    },
    {
      english: "The range is -100,000 to 20,000 meters.",
      chinese: "范围是 -10 到 2 万米。",
    },
    {
      english: "The dose is 90 mg.",
      chinese: "剂量是 90 mg／dL。",
    },
  ];

  for (let i = 0; i < badRangeUnitCases.length; i++) {
    const { english, chinese } = badRangeUnitCases[i];
    const issues = checkTranslationFidelity(
      [{ id: `rng-bad-unit-${i}`, text: english }],
      [{ ids: [`rng-bad-unit-${i}`], translation: chinese }],
    );
    assert.ok(
      issues.some((issue) => issue.code === "unit_mismatch"),
      `expected unit_mismatch for "${english}" -> "${chinese}"`,
    );
  }

  // Propagated scale in Chinese range must not mask a dropped standalone unscaled number
  const droppedUnscaled = checkTranslationFidelity(
    [
      {
        id: "rng-drop-1",
        text: "The count is 1 and the distance is 10,000 to 20,000 meters.",
      },
    ],
    [{ ids: ["rng-drop-1"], translation: "距离是 1 到 2 万米。" }],
  );
  assert.ok(
    droppedUnscaled.some((issue) => issue.code === "missing_numeric_token"),
    "1 in 1 到 2 万米 must not mask a dropped standalone 1",
  );
});

test("Fidelity check parses source fractions as rationals, accepts percent equivalents, and rejects inverted fractions", () => {
  // 1. Valid source fraction translations (decimal, idiomatic half, Chinese fraction, literal fraction, percent)
  const validFractionCases = [
    { english: "Take 1/2 of the sample.", chinese: "取样本的一半。" },
    { english: "Take 1/2 of the sample.", chinese: "取样本的 0.5。" },
    { english: "Take 1/2 of the sample.", chinese: "取样本的 50%。" },
    { english: "Take 1/2 of the sample.", chinese: "取样本的二分之一。" },
    { english: "The ratio is 3/4.", chinese: "比例是 0.75。" },
    { english: "The ratio is 3/4.", chinese: "比例是四分之三。" },
    { english: "The ratio is 3/4.", chinese: "比例是 3/4。" },
    { english: "The ratio is 3/4.", chinese: "比例是 75%。" },
    { english: "Only 1/4 survived.", chinese: "只有 25% 存活。" },
    { english: "Only 1/4 survived.", chinese: "只有 25％ 存活。" },
    { english: "Only 1/4 survived.", chinese: "只有百分之二十五存活。" },
    { english: "Only 1/4 survived.", chinese: "只有四分之一存活。" },
    { english: "The slope is -3/4.", chinese: "斜率是负四分之三。" },
    { english: "The slope is -3/4.", chinese: "斜率是 -0.75。" },
    { english: "Wait 1/2 hour.", chinese: "等待半小时。" },
    { english: "Wait 1/2 hour.", chinese: "等待 30 分钟。" },
    { english: "Wait 1/2 hour.", chinese: "等待 1/2 小时。" },
    { english: "The dose is 1/4 mg.", chinese: "剂量是 1/4 毫克。" },
    { english: "The dose is 1/4 mg.", chinese: "剂量是 0.25 毫克。" },
    // Combined fraction + range unit propagation (with #186)
    { english: "Take 1/4-1/2 mg daily.", chinese: "每天服用 250 到 500 微克。" },
    { english: "Take 1/4–1/2 mg daily.", chinese: "每天服用 1/4–1/2 毫克。" },
    { english: "Wait from 1/2 to 1 hour.", chinese: "等待 30 到 60 分钟。" },
    { english: "Wait from 1/2 to 1 hour.", chinese: "等待 1/2 到 1 小时。" },
    { english: "The ratio is 1/4-1/2.", chinese: "比例是 25% 到 50%。" },
    // Non-fraction guards: dates, compound units, and division by zero
    { english: "The exam is on 12/27/2026.", chinese: "考试在 2026 年 12 月 27 日举行。" },
    { english: "The speed is 10 m/s.", chinese: "速度是每秒 10 米。" },
    { english: "Avoid computing 1/0.", chinese: "避免计算 1 除以 0。" },
  ];

  for (let i = 0; i < validFractionCases.length; i++) {
    const { english, chinese } = validFractionCases[i];
    assert.deepEqual(
      checkTranslationFidelity(
        [{ id: `frac-ok-${i}`, text: english }],
        [{ ids: [`frac-ok-${i}`], translation: chinese }],
      ),
      [],
      `expected valid fraction case to pass: "${english}" -> "${chinese}"`,
    );
  }

  // 2. Inverted fractions and bare un-percentaged equivalents must fail missing_numeric_token
  const invalidFractionCases = [
    {
      english: "The ratio is 3/4.",
      chinese: "比例是三分之四。",
      reason: "inverted Chinese fraction 三分之四 (4/3) must not satisfy 3/4",
    },
    {
      english: "The ratio is 3/4.",
      chinese: "比例是 4/3。",
      reason: "inverted Arabic fraction 4/3 must not satisfy 3/4",
    },
    {
      english: "Only 1/4 survived.",
      chinese: "只有 25 存活。",
      reason: "bare 25 without % must not satisfy 1/4",
    },
    {
      english: "Take 1/2 of the sample.",
      chinese: "取样本的 50。",
      reason: "bare 50 without % must not satisfy 1/2",
    },
  ];

  for (let i = 0; i < invalidFractionCases.length; i++) {
    const { english, chinese, reason } = invalidFractionCases[i];
    const issues = checkTranslationFidelity(
      [{ id: `frac-bad-${i}`, text: english }],
      [{ ids: [`frac-bad-${i}`], translation: chinese }],
    );
    assert.ok(
      issues.some((issue) => issue.code === "missing_numeric_token"),
      `${reason}: "${english}" -> "${chinese}"`,
    );
  }

  // 3. Unit-bearing literal fraction with wrong unit or inverted value must fail unit_mismatch
  const wrongUnitFractionCases = [
    {
      english: "Wait 1/2 hour.",
      chinese: "等待 1/2 分钟。",
      reason: "1/2 hour translated as 1/2 分钟 must fail unit_mismatch",
    },
    {
      english: "The dose is 1/4 mg.",
      chinese: "剂量是 1/4 克。",
      reason: "1/4 mg translated as 1/4 克 must fail unit_mismatch",
    },
    {
      english: "The dose is 3/4 mg.",
      chinese: "剂量是 4/3 毫克。",
      reason: "inverted 4/3 毫克 must fail unit_mismatch for 3/4 mg",
    },
    {
      english: "Take 1/4-1/2 mg daily.",
      chinese: "每天服用 1/4 克到 1/2 毫克。",
      reason: "wrong lower unit in fraction range must fail unit_mismatch",
    },
  ];

  for (let i = 0; i < wrongUnitFractionCases.length; i++) {
    const { english, chinese, reason } = wrongUnitFractionCases[i];
    const issues = checkTranslationFidelity(
      [{ id: `frac-unit-bad-${i}`, text: english }],
      [{ ids: [`frac-unit-bad-${i}`], translation: chinese }],
    );
    assert.ok(
      issues.some((issue) => issue.code === "unit_mismatch"),
      `${reason}: "${english}" -> "${chinese}"`,
    );
  }
});

test("Fidelity check refines STEM negation compounds, 毋, chemical NO, not only...but also, and zero-for-no-noun rules", () => {
  // 1. STEM lexical compounds must not mask dropped predicate negations (7+ false negatives)
  const droppedNegationStemCases = [
    {
      english: "Do not use nonlinear regression.",
      chinese: "使用非线性回归。",
    },
    {
      english: "Do not drop non-negative weights.",
      chinese: "丢弃非负权重。",
    },
    {
      english: "Do not divide by a non-zero constant.",
      chinese: "除以非零常数。",
    },
    {
      english: "Do not mix different solvents.",
      chinese: "混合不同的溶剂。",
    },
    {
      english: "Do not continuously update the weights.",
      chinese: "不断更新权重。",
    },
    {
      english: "Do not continuously update the weights.",
      chinese: "不斷更新權重。",
    },
    {
      english: "Do not enable lossless compression.",
      chinese: "启用无损压缩。",
    },
    {
      english: "Do not enable lossless compression.",
      chinese: "啟用無損壓縮。",
    },
    {
      english: "This does not prove the hypothesis.",
      chinese: "这无疑证明了该假设。",
    },
    {
      english: "This does not prove the hypothesis.",
      chinese: "這無疑證明了該假設。",
    },
    {
      english: "Do not ignore unknown variables.",
      chinese: "忽略未知变量。",
    },
  ];

  for (let i = 0; i < droppedNegationStemCases.length; i++) {
    const { english, chinese } = droppedNegationStemCases[i];
    const issues = checkTranslationFidelity(
      [{ id: `stem-neg-bad-${i}`, text: english }],
      [{ ids: [`stem-neg-bad-${i}`], translation: chinese }],
    );
    assert.ok(
      issues.some((issue) => issue.code === "negation_polarity_loss"),
      `expected negation_polarity_loss for "${english}" -> "${chinese}"`,
    );
  }

  // 2. Valid negated-adjective STEM translations and the 4 negation false-positive fixes must pass
  const validNegationRefinementCases = [
    // Negated adjectives translated into STEM modifiers
    { english: "This problem is not linear.", chinese: "这个问题是非线性的。" },
    { english: "The value is not negative.", chinese: "该值是非负的。" },
    { english: "The determinant is not zero.", chinese: "行列式非零。" },
    { english: "The cause is not yet known.", chinese: "原因未知。" },
    { english: "These two distributions are not the same.", chinese: "这两个分布不同。" },
    { english: "I do not agree with this assumption.", chinese: "我不同意这个假设。" },
    // 毋 negation marker
    { english: "Do not exceed 5 mg.", chinese: "请毋超过 5 毫克。" },
    { english: "There is no doubt about this result.", chinese: "这一结果毋庸置疑。" },
    // Chemical NO (nitric oxide)
    {
      english: "Nitric oxide (NO) is a signaling molecule.",
      chinese: "一氧化氮是一种信号分子。",
    },
    {
      english: "NO reacts with O2 to form NO2.",
      chinese: "一氧化氮与氧气反应生成二氧化氮。",
    },
    {
      english: "The concentration of NO increases during inflammation.",
      chinese: "炎症期间一氧化氮的浓度会升高。",
    },
    {
      english: "The catalyst reduces NO emissions.",
      chinese: "该催化剂可减少一氧化氮排放。",
    },
    {
      english: "NO binding to heme activates guanylate cyclase.",
      chinese: "一氧化氮与血红素结合会激活鸟苷酸环化酶。",
    },
    {
      english: "Endothelial NO production increases during exercise.",
      chinese: "运动期间内皮一氧化氮生成增加。",
    },
    // not only ... but (also)
    {
      english: "This algorithm is not only fast, but also accurate.",
      chinese: "这个算法既快又准确。",
    },
    {
      english: "It not only reduces latency, but improves throughput.",
      chinese: "它既降低了延迟，又提高了吞吐量。",
    },
    // no <noun> -> 为零 / 為零 / 为0 / 為0
    { english: "There is no latency.", chinese: "延迟为零。" },
    { english: "There is no latency.", chinese: "延遲為零。" },
    { english: "There is no latency.", chinese: "延迟为0。" },
    { english: "There is no latency.", chinese: "延遲為0。" },
  ];

  for (let i = 0; i < validNegationRefinementCases.length; i++) {
    const { english, chinese } = validNegationRefinementCases[i];
    assert.deepEqual(
      checkTranslationFidelity(
        [{ id: `neg-ref-ok-${i}`, text: english }],
        [{ ids: [`neg-ref-ok-${i}`], translation: chinese }],
      ),
      [],
      `expected valid negation case to pass: "${english}" -> "${chinese}"`,
    );
  }

  // 3. Guards: not zero -> 为零, emphatic non-chemical NO, and real negation inside not only...but also must fail
  const negationGuardCases = [
    {
      english: "The latency is not zero.",
      chinese: "延迟为零。",
      reason: "not zero must not be satisfied by 为零",
    },
    {
      english: "The value is not 0.",
      chinese: "值为0。",
      reason: "not 0 must not be satisfied by 为0",
    },
    {
      english: "Do not set the latency to zero.",
      chinese: "将延迟设为0。",
      reason: "Do not ... zero (without no <noun>) must not be satisfied by 为0",
    },
    {
      english: "There is NO solution.",
      chinese: "存在解。",
      reason: "emphatic non-chemical NO must trigger negation_polarity_loss",
    },
    {
      english: "There is NO binding under these conditions.",
      chinese: "在这些条件下结合。",
      reason: "emphatic uppercase NO before binding must trigger negation_polarity_loss",
    },
    {
      english: "There is NO production in winter.",
      chinese: "冬季进行生产。",
      reason: "emphatic uppercase NO before production must trigger negation_polarity_loss",
    },
    {
      english: "There is NO formation of gas.",
      chinese: "有气体生成。",
      reason: "emphatic uppercase NO before formation must trigger negation_polarity_loss",
    },
    {
      english: "There is NO binding in this nitric oxide pathway.",
      chinese: "该一氧化氮通路中存在结合。",
      reason: "emphatic 'There is NO binding' even in a chemistry sentence must trigger negation_polarity_loss",
    },
    {
      english: "This engine produces NO emissions in the exhaust.",
      chinese: "该发动机在尾气中产生排放。",
      reason: "emphatic 'produces NO emissions' must trigger negation_polarity_loss",
    },
    {
      english: "Nitric oxide has NO effect on this pathway.",
      chinese: "一氧化氮对该通路有影响。",
      reason: "emphatic NO in a chemistry sentence must still trigger negation_polarity_loss",
    },
    {
      english: "It is not only fast, but also never fails.",
      chinese: "它既快，又会成功。",
      reason: "real negation 'never' inside not only...but also must still trigger negation_polarity_loss",
    },
  ];

  for (let i = 0; i < negationGuardCases.length; i++) {
    const { english, chinese, reason } = negationGuardCases[i];
    const issues = checkTranslationFidelity(
      [{ id: `neg-guard-${i}`, text: english }],
      [{ ids: [`neg-guard-${i}`], translation: chinese }],
    );
    assert.ok(
      issues.some((issue) => issue.code === "negation_polarity_loss"),
      `${reason}: "${english}" -> "${chinese}"`,
    );
  }
});

test("Fidelity check supports spoken and mixed English per forms in compound units while preserving boundary guards", () => {
  const validSpokenAndMixedCases = [
    // syn-sc-01 .. syn-sc-05 core spoken and mixed per forms
    {
      english: "The concentration is 5 milligrams per milliliter.",
      chinese: "浓度为5毫克每毫升。",
    },
    {
      english: "The concentration is 5 milligrams per milliliter.",
      chinese: "浓度为每毫升5毫克。",
    },
    {
      english: "The concentration is 0.5 mg per mL.",
      chinese: "浓度是0.5毫克每毫升。",
    },
    {
      english: "The concentration is 0.5 mg per mL.",
      chinese: "浓度是每毫升0.5毫克。",
    },
    {
      english: "The concentration is 5 mg per milliliter.",
      chinese: "浓度是5毫克每毫升。",
    },
    {
      english: "The concentration is 5 milligrams per mL.",
      chinese: "浓度是每毫升5毫克。",
    },
    {
      english: "Do not exceed 2 milligrams per kilogram.",
      chinese: "不要超过每公斤2毫克。",
    },
    {
      english: "Do not exceed 2 milligrams per kilogram.",
      chinese: "不要超过2毫克每千克。",
    },
    {
      english: "Do not exceed 2 mg per kg.",
      chinese: "不要超过每公斤2毫克。",
    },
    {
      english: "Do not exceed 2 mg per kilogram.",
      chinese: "不要超过2毫克每千克。",
    },
    {
      english: "Do not exceed 2 milligrams per kg.",
      chinese: "不要超过每千克2毫克。",
    },
    {
      english: "The concentration is 10 mg per liter.",
      chinese: "浓度是10毫克每升。",
    },
    {
      english: "The concentration is 10 mg per L.",
      chinese: "浓度是每升10毫克。",
    },
    {
      english: "The concentration is 1000 mg per liter.",
      chinese: "浓度是1毫克每毫升。",
    },
    {
      english: "The concentration is 500 ug per mL.",
      chinese: "浓度是0.5毫克每毫升。",
    },
    {
      english: "The concentration is 500 μg per milliliter.",
      chinese: "浓度是500微克每毫升。",
    },
    {
      english: "The concentration is 500 mcg per mL.",
      chinese: "浓度是每毫升500微克。",
    },
    {
      english: "The concentration is 500 micrograms per mL.",
      chinese: "浓度是500微克每毫升。",
    },
    {
      english: "The flow rate is 5 mL per minute.",
      chinese: "流速是每分钟5毫升。",
    },
    {
      english: "The flow rate is 5 mL per min.",
      chinese: "流速是5毫升每分钟。",
    },
    {
      english: "The flow rate is 5 milliliters per min.",
      chinese: "流速是每分钟5毫升。",
    },
    // Adjacent compound specs with mixed per forms
    {
      english: "The speed is 50 cm per second.",
      chinese: "速度是每秒50厘米。",
    },
    {
      english: "The speed is 50 cm per s.",
      chinese: "速度是0.5米每秒。",
    },
    {
      english: "The speed is 50 centimeters per sec.",
      chinese: "速度是50厘米每秒。",
    },
    {
      english: "The speed is 20 mm per second.",
      chinese: "速度是每秒20毫米。",
    },
    {
      english: "The speed is 20 mm per s.",
      chinese: "速度是2厘米每秒。",
    },
    {
      english: "The density is 1000 kg per cubic meter.",
      chinese: "密度是1000千克每立方米。",
    },
    {
      english: "The density is 1000 kg per m^3.",
      chinese: "密度是每立方米1000公斤。",
    },
    {
      english: "The density is 1000 kilograms per m³.",
      chinese: "密度是1000千克每立方米。",
    },
    {
      english: "The density is 1000 kg per meter cubed.",
      chinese: "密度是1000千克每立方米。",
    },
    {
      english: "The dose is 50 mg per square meter.",
      chinese: "剂量是50毫克每平方米。",
    },
    {
      english: "The dose is 50 mg per m^2.",
      chinese: "剂量是每平方米50毫克。",
    },
    {
      english: "The dose is 50 milligrams per m².",
      chinese: "剂量是50毫克每平方米。",
    },
    {
      english: "The dose is 50 mg per meter squared.",
      chinese: "剂量是50毫克每平方米。",
    },
    // Non-unit per phrase must still fall through to simple mg
    {
      english: "Use 5 mg per dose.",
      chinese: "每次5毫克。",
    },
  ];

  for (let i = 0; i < validSpokenAndMixedCases.length; i++) {
    const { english, chinese } = validSpokenAndMixedCases[i];
    assert.deepEqual(
      checkTranslationFidelity(
        [{ id: `spoken-cmp-ok-${i}`, text: english }],
        [{ ids: [`spoken-cmp-ok-${i}`], translation: chinese }],
      ),
      [],
      `expected spoken/mixed compound unit translation to pass: "${english}" -> "${chinese}"`,
    );
  }

  const invalidSpokenAndMixedCases = [
    {
      english: "The concentration is 5 milligrams per milliliter.",
      chinese: "浓度为5毫克。",
      reason: "dropped denominator on spoken mg/mL must fail",
    },
    {
      english: "The concentration is 0.5 mg per mL.",
      chinese: "浓度是每升0.5毫克。",
      reason: "wrong denominator on mixed mg/mL must fail",
    },
    {
      english: "Do not exceed 2 milligrams per kilogram.",
      chinese: "不要超过每公斤2克。",
      reason: "1000x mass error on spoken mg/kg must fail",
    },
    {
      english: "Do not exceed 2 mg per kg.",
      chinese: "不要超过每次2毫克。",
      reason: "non-compound substitute on mixed mg/kg must fail",
    },
    {
      english: "The concentration is 10 mg per liter.",
      chinese: "浓度是10毫克每毫升。",
      reason: "1000x concentration error on mixed mg/L must fail",
    },
    {
      english: "The concentration is 500 ug per mL.",
      chinese: "浓度是500毫克每毫升。",
      reason: "1000x concentration error on mixed ug/mL must fail",
    },
    {
      english: "The flow rate is 5 mL per minute.",
      chinese: "流速是5毫升。",
      reason: "dropped denominator on mixed mL/min must fail",
    },
    {
      english: "The speed is 50 cm per second.",
      chinese: "速度是50米每秒。",
      reason: "100x speed error on mixed cm/s must fail",
    },
    {
      english: "The density is 1000 kg per m^3.",
      chinese: "密度是1000千克。",
      reason: "dropped denominator on mixed kg/m^3 must fail",
    },
    {
      english: "The dose is 50 mg per m^2.",
      chinese: "剂量是50毫克。",
      reason: "dropped denominator on mixed mg/m^2 must fail",
    },
    // Boundary and case-sensitivity guards
    {
      english: "The rate is 5 mg per mL/s.",
      chinese: "速率是5毫克每毫升。",
      reason: "mg per mL/s must not match mg/mL due to trailing slash lookahead",
    },
    {
      english: "The factor is 5 mg per mL^2.",
      chinese: "系数是5毫克每毫升。",
      reason: "mg per mL^2 must not match mg/mL due to trailing exponent guard",
    },
    {
      english: "The concentration is 5 mg per ML.",
      chinese: "浓度是5毫克每毫升。",
      reason: "case-sensitive ML must not match mg/mL",
    },
  ];

  for (let i = 0; i < invalidSpokenAndMixedCases.length; i++) {
    const { english, chinese, reason } = invalidSpokenAndMixedCases[i];
    const issues = checkTranslationFidelity(
      [{ id: `spoken-cmp-bad-${i}`, text: english }],
      [{ ids: [`spoken-cmp-bad-${i}`], translation: chinese }],
    );
    assert.ok(
      issues.some((issue) => issue.code === "unit_mismatch"),
      `${reason}: "${english}" -> "${chinese}"`,
    );
  }
});



