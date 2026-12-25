import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function asModule(code) {
  return "data:text/javascript;base64," + Buffer.from(code).toString("base64");
}

async function compileTs(relativePath) {
  const source = await readFile(path.join(root, relativePath), "utf8");
  return ts
    .transpileModule(source, {
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.ES2022,
      },
    })
    .outputText.replace(
      'from "zod"',
      "from " + JSON.stringify(import.meta.resolve("zod")),
    );
}

const serverStubUrl = asModule(`
  export class HttpError extends Error {
    constructor(status, message) { super(message); this.status = status; }
  }
  export function envVar(name) { return process.env[name]; }
  export function secret() { return "server-deepseek-key"; }
  export async function upstream(r) { if (!r.ok) throw new HttpError(502, "upstream"); }
`);

const classroomTypesUrl = asModule(await compileTs("lib/classroom-types.ts"));
const semanticTranslationUrl = asModule(
  (await compileTs("lib/semantic-translation.ts")).replace(
    'from "./classroom-types"',
    "from " + JSON.stringify(classroomTypesUrl),
  ),
);
const providerUsageUrl = asModule(await compileTs("lib/provider-usage.ts"));
const translationConfigUrl = asModule(
  await compileTs("lib/translation-config.ts"),
);
const translationStreamUrl = asModule(
  await compileTs("lib/translation-stream.ts"),
);
const translationProviderUrl = asModule(
  (await compileTs("lib/translation-provider.ts"))
    .replace('from "./server"', "from " + JSON.stringify(serverStubUrl))
    .replace(
      'from "./translation-stream"',
      "from " + JSON.stringify(translationStreamUrl),
    )
    .replace(
      'from "./translation-config"',
      "from " + JSON.stringify(translationConfigUrl),
    )
    .replace(
      'from "./provider-usage"',
      "from " + JSON.stringify(providerUsageUrl),
    ),
);
const summaryGeneratorUrl = asModule(
  (await compileTs("lib/summary-generator.ts"))
    .replace(
      'from "./classroom-types"',
      "from " + JSON.stringify(classroomTypesUrl),
    )
    .replace(
      'from "./semantic-translation"',
      "from " + JSON.stringify(semanticTranslationUrl),
    )
    .replace(
      'from "./provider-usage"',
      "from " + JSON.stringify(providerUsageUrl),
    )
    .replace(
      'from "./translation-config"',
      "from " + JSON.stringify(translationConfigUrl),
    )
    .replace(
      'from "./translation-provider"',
      "from " + JSON.stringify(translationProviderUrl),
    )
    .replace(
      'from "./translation-stream"',
      "from " + JSON.stringify(translationStreamUrl),
    ),
);

const abortableSleepUrl = asModule(await compileTs("lib/abortable-sleep.ts"));
const classroomPollingUrl = asModule(
  await compileTs("lib/classroom-polling.ts"),
);
const classroomClientUrl = asModule(
  (await compileTs("lib/classroom-client.ts"))
    .replace(
      'from "./abortable-sleep"',
      "from " + JSON.stringify(abortableSleepUrl),
    )
    .replace(
      'from "./classroom-types"',
      "from " + JSON.stringify(classroomTypesUrl),
    )
    .replace(
      'from "./classroom-polling"',
      "from " + JSON.stringify(classroomPollingUrl),
    )
    .replace(
      'from "./semantic-translation"',
      "from " + JSON.stringify(semanticTranslationUrl),
    ),
);
const connectionPreferencesUrl = asModule(
  await compileTs("lib/connection-preferences.ts"),
);
const summaryClientUrl = asModule(
  (await compileTs("lib/summary-client.ts"))
    .replace(
      'from "./classroom-client"',
      "from " + JSON.stringify(classroomClientUrl),
    )
    .replace(
      'from "./classroom-types"',
      "from " + JSON.stringify(classroomTypesUrl),
    )
    .replace(
      'from "./connection-preferences"',
      "from " + JSON.stringify(connectionPreferencesUrl),
    )
    .replace(
      'from "./translation-config"',
      "from " + JSON.stringify(translationConfigUrl),
    )
    .replace(
      'from "./translation-stream"',
      "from " + JSON.stringify(translationStreamUrl),
    ),
);

const [summaryGen, summaryClient, config] = await Promise.all([
  import(summaryGeneratorUrl),
  import(summaryClientUrl),
  import(translationConfigUrl),
]);

const fakeConnection = {
  protocol: "deepseek",
  baseUrl: config.DEEPSEEK_URL,
  key: "sk-test-key",
  label: "DeepSeek",
};

test("formatTranscriptEntries merges semantic groups and formats [MM:SS] and [HH:MM:SS] timestamps", () => {
  const segments = [
    {
      id: "seg-1",
      offset_ms: 252000,
      english: "We define the least-squares cost function",
      chinese: "我们定义最小二乘代价函数 J(θ)。",
      translation_group: ["seg-1", "seg-2"],
    },
    {
      id: "seg-2",
      offset_ms: 258000,
      english: "J of theta.",
      chinese: "",
      translation_group: [],
    },
    {
      id: "seg-3",
      offset_ms: 3725000,
      english: "Gradient descent converges for convex objectives.",
      chinese: "梯度下降对凸目标函数收敛。",
      translation_group: [],
    },
  ];

  const entries = summaryGen.formatTranscriptEntries(segments);
  assert.equal(entries.length, 2);
  assert.equal(entries[0].timestamp, "04:12");
  assert.match(entries[0].text, /^\[04:12\]/);
  assert.match(entries[0].text, /J of theta\./);
  assert.match(entries[0].text, /译文：我们定义最小二乘代价函数/);
  assert.equal(entries[1].timestamp, "01:02:05");
  assert.match(entries[1].text, /^\[01:02:05\]/);
});

test("extractSummaryTitleAndContent extracts leading H1 heading and falls back cleanly", () => {
  const withH1 = summaryGen.extractSummaryTitleAndContent(
    "# 线性回归与梯度下降核心梳理\n\n## 核心概念\n- 代价函数 [04:12]",
    "CS 229",
  );
  assert.equal(withH1.title, "线性回归与梯度下降核心梳理");
  assert.equal(withH1.content, "## 核心概念\n- 代价函数 [04:12]");

  const withoutH1 = summaryGen.extractSummaryTitleAndContent(
    "## 核心概念\n- 监督学习 [00:18]",
    "CS 229",
  );
  assert.equal(withoutH1.title, "CS 229 · 课堂总结");
  assert.equal(withoutH1.content, "## 核心概念\n- 监督学习 [00:18]");
});

test("generateClassroomSummary runs single-pass summary with notes, timestamps, and usage", async () => {
  const calls = [];
  const progressEvents = [];
  const mockFetch = async (_conn, _path, payload, progress) => {
    calls.push(payload);
    progress?.({ type: "progress", characters: 42, thinking: false });
    return {
      choices: [
        {
          message: {
            content:
              "# 线性回归总结\n\n## 核心概念\n- 最小二乘代价函数 [04:12]\n- 梯度下降 [12:35]",
          },
          finish_reason: "stop",
        },
      ],
      usage: {
        prompt_tokens: 320,
        completion_tokens: 180,
        total_tokens: 500,
      },
    };
  };

  const result = await summaryGen.generateClassroomSummary({
    classroom: {
      id: "00000000-0000-4000-8000-000000000001",
      title: "CS 229: Linear Regression",
      notes: "重点复习学习率 alpha 的影响",
    },
    segments: [
      {
        id: "s1",
        offset_ms: 252000,
        english: "We define least-squares cost function J(theta).",
        chinese: "我们定义最小二乘代价函数 J(θ)。",
      },
      {
        id: "s2",
        offset_ms: 755000,
        english: "We minimize J(theta) using gradient descent.",
        chinese: "我们使用梯度下降法最小化 J(θ)。",
      },
    ],
    connection: fakeConnection,
    protocol: "deepseek",
    model: "deepseek-flash",
    stream: true,
    thinking: false,
    thinkingControl: false,
    progress: (ev) => progressEvents.push(ev),
    fetchFn: mockFetch,
  });

  assert.equal(calls.length, 1);
  assert.equal(result.chunks, 1);
  assert.equal(result.title, "线性回归总结");
  assert.match(result.content, /\[04:12\]/);
  assert.match(result.content, /\[12:35\]/);
  assert.match(calls[0].messages[1].content, /重点复习学习率 alpha/);
  assert.equal(result.usage.promptTokens, 320);
  assert.equal(result.usage.completionTokens, 180);
  assert.equal(result.usage.totalTokens, 500);
  assert.ok(progressEvents.some((e) => e.stage === "single"));
});

test("generateClassroomSummary chunks long transcripts sequentially and synthesizes final summary", async () => {
  const segments = Array.from({ length: 12 }, (_, idx) => ({
    id: `seg-${idx}`,
    offset_ms: idx * 60000,
    english: `Lecture segment ${idx}: `.repeat(12),
    chinese: `课堂第 ${idx} 段中文译文。`.repeat(8),
  }));

  const calls = [];
  const stages = [];
  const mockFetch = async (_conn, _path, payload, progress) => {
    calls.push(payload);
    progress?.({ type: "progress", characters: 25, thinking: false });
    const isSynthesis = payload.messages[0].content.includes("分段要点");
    return {
      choices: [
        {
          message: {
            content: isSynthesis
              ? "# 长课完整总结\n\n## 核心概念\n- 覆盖开头 [00:00] 与结尾 [11:00]"
              : `- 分段要点 [${String(calls.length - 1).padStart(2, "0")}:00]`,
          },
          finish_reason: "stop",
        },
      ],
      usage: {
        prompt_tokens: 100,
        completion_tokens: 50,
        total_tokens: 150,
      },
    };
  };

  const result = await summaryGen.generateClassroomSummary({
    classroom: {
      id: "00000000-0000-4000-8000-000000000002",
      title: "Long Multi-Hour Lecture",
      notes: "考试重点在第 11 分钟",
    },
    segments,
    connection: fakeConnection,
    protocol: "deepseek",
    model: "deepseek-flash",
    stream: true,
    thinking: false,
    thinkingControl: false,
    maxSinglePassChars: 900,
    chunkTargetChars: 700,
    progress: (ev) => stages.push(ev),
    fetchFn: mockFetch,
  });

  assert.ok(result.chunks >= 3, `expected >= 3 chunks, got ${result.chunks}`);
  assert.equal(calls.length, result.chunks + 1);
  assert.equal(result.title, "长课完整总结");
  assert.equal(result.usage.promptTokens, 100 * (result.chunks + 1));
  assert.equal(result.usage.completionTokens, 50 * (result.chunks + 1));
  assert.equal(result.usage.totalTokens, 150 * (result.chunks + 1));
  assert.ok(stages.some((e) => e.stage === "chunk" && e.chunkIndex === 1));
  assert.ok(stages.some((e) => e.stage === "synthesize"));
  const synthesisPrompt = calls.at(-1).messages[1].content;
  assert.match(synthesisPrompt, /考试重点在第 11 分钟/);
});

test("generateClassroomSummary aborts cleanly without invoking subsequent chunks", async () => {
  const controller = new AbortController();
  let callCount = 0;
  const segments = Array.from({ length: 8 }, (_, idx) => ({
    id: `seg-${idx}`,
    offset_ms: idx * 60000,
    english: `Detailed lecture content ${idx}. `.repeat(10),
    chinese: `详细课堂内容 ${idx}。`.repeat(8),
  }));

  const mockFetch = async () => {
    callCount++;
    controller.abort();
    return {
      choices: [{ message: { content: "- chunk 1" }, finish_reason: "stop" }],
    };
  };

  await assert.rejects(
    () =>
      summaryGen.generateClassroomSummary({
        classroom: {
          id: "00000000-0000-4000-8000-000000000003",
          title: "Abort Test",
          notes: "",
        },
        segments,
        connection: fakeConnection,
        protocol: "deepseek",
        model: "deepseek-flash",
        stream: true,
        thinking: false,
        thinkingControl: false,
        maxSinglePassChars: 500,
        chunkTargetChars: 500,
        signal: controller.signal,
        fetchFn: mockFetch,
      }),
    (err) => err?.name === "AbortError",
  );
  assert.equal(callCount, 1);
});

test("hasConfiguredSummaryKey respects client keys and default DeepSeek server key only", () => {
  assert.equal(
    summaryClient.hasConfiguredSummaryKey(
      {
        deepseekKey: "sk-client",
        translationKeys: [],
        translationUrl: config.OPENAI_URL,
        translationProtocol: "openai",
      },
      { deepseek: false },
    ),
    true,
  );
  assert.equal(
    summaryClient.hasConfiguredSummaryKey(
      {
        deepseekKey: "",
        translationKeys: [],
        translationUrl: config.DEEPSEEK_URL,
        translationProtocol: "deepseek",
      },
      { deepseek: true },
    ),
    true,
  );
  assert.equal(
    summaryClient.hasConfiguredSummaryKey(
      {
        deepseekKey: "",
        translationKeys: [],
        translationUrl: config.OPENAI_URL,
        translationProtocol: "openai",
      },
      { deepseek: true },
    ),
    false,
  );
  assert.equal(
    summaryClient.hasConfiguredSummaryKey(
      {
        deepseekKey: "",
        translationKeys: [],
        translationUrl: config.DEEPSEEK_URL,
        translationProtocol: "deepseek",
      },
      { deepseek: false },
    ),
    false,
  );
});

test("summarizeClassroom streams SSE progress and resolves saved Analysis", async () => {
  const analysis = {
    id: "00000000-0000-4000-8000-000000000099",
    classroom_id: "00000000-0000-4000-8000-000000000001",
    title: "CS 229 总结",
    content: "## 核心概念\n- 梯度下降 [12:35]",
    created_at: "2026-01-01T00:00:00.000Z",
  };
  const sseBody =
    `data: ${JSON.stringify({ type: "progress", characters: 18, thinking: false, stage: "single" })}\n\n` +
    `data: ${JSON.stringify({ type: "result", data: { analysis } })}\n\n`;

  const progressReceived = [];
  let capturedHeaders = null;
  const mockFetch = async (_url, init) => {
    capturedHeaders = init.headers;
    return new Response(sseBody, {
      status: 200,
      headers: { "Content-Type": "text/event-stream; charset=utf-8" },
    });
  };

  const result = await summaryClient.summarizeClassroom({
    classroomId: analysis.classroom_id,
    settings: {
      deepseekKey: "sk-user-key",
      translationKeys: [],
      translationUrl: config.DEEPSEEK_URL,
      translationProtocol: "deepseek",
      translationModel: "deepseek-flash",
      translationThinking: false,
      translationThinkingControl: false,
    },
    onProgress: (ev) => progressReceived.push(ev),
    fetchImpl: mockFetch,
  });

  assert.deepEqual(result, analysis);
  assert.equal(capturedHeaders["x-translation-key"], "sk-user-key");
  assert.equal(progressReceived.length, 1);
  assert.equal(progressReceived[0].characters, 18);
  assert.equal(progressReceived[0].stage, "single");
});
