import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFile, readdir } from "node:fs/promises";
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

const configUrl = asModule(await compileTs("lib/translation-config.ts"));
const streamUrl = asModule(await compileTs("lib/translation-stream.ts"));
const usageUrl = asModule(await compileTs("lib/provider-usage.ts"));
const executionContextUrl = asModule(await compileTs("lib/execution-context.ts"));
const classroomTypesUrl = asModule(await compileTs("lib/classroom-types.ts"));
const geminiResilienceUrl = asModule(
  (await compileTs("lib/gemini-resilience.ts")).replace(
    'from "./classroom-types"',
    "from " + JSON.stringify(classroomTypesUrl),
  ),
);
const semanticTranslationUrl = asModule(
  await compileTs("lib/semantic-translation.ts"),
);

let activeDb = null;
globalThis.__TEST_USAGE_DB__ = () => {
  if (!activeDb) throw new Error("DB unavailable");
  return activeDb;
};

const serverStubUrl = asModule(`
  export class HttpError extends Error {
    constructor(status, message) { super(message); this.status = status; }
  }
  export function db() { return globalThis.__TEST_USAGE_DB__(); }
  export function envVar(name) { return process.env[name]; }
  export function secret() { return "test-secret"; }
  export async function upstream(r) { if (!r.ok) throw new HttpError(502, "upstream"); }
`);

const providerUrl = asModule(
  (await compileTs("lib/translation-provider.ts"))
    .replace('from "./server"', "from " + JSON.stringify(serverStubUrl))
    .replace('from "./translation-stream"', "from " + JSON.stringify(streamUrl))
    .replace('from "./translation-config"', "from " + JSON.stringify(configUrl))
    .replace('from "./provider-usage"', "from " + JSON.stringify(usageUrl)),
);

const usageStoreUrl = asModule(
  (await compileTs("lib/usage-store.ts"))
    .replace('from "./server"', "from " + JSON.stringify(serverStubUrl))
    .replace(
      'from "./execution-context"',
      "from " + JSON.stringify(executionContextUrl),
    )
    .replace('from "./provider-usage"', "from " + JSON.stringify(usageUrl)),
);

const streamResponseUrl = asModule(
  (await compileTs("lib/translation-stream-response.ts"))
    .replace('from "./server"', "from " + JSON.stringify(serverStubUrl))
    .replace(
      'from "./execution-context"',
      "from " + JSON.stringify(executionContextUrl),
    ),
);

const micStubUrl = asModule(`
  export class MicCapture {
    constructor(onLevel) { this.onLevel = onLevel; }
    async start(_id, cbs) {
      this.cbs = cbs;
      globalThis.__TEST_LAST_MIC__ = this;
      return true;
    }
    isRunning() { return true; }
    async flush() {}
    stopTracks() {}
    async release() {}
  }
  export function bytesToBase64(b) { return Buffer.from(b).toString("base64"); }
  export function isAuthFailure() { return false; }
  export function isMicHardwareError() { return false; }
  export function mapMicError(e) { return e; }
`);

const geminiLiveUrl = asModule(
  (await compileTs("lib/gemini-live.ts"))
    .replace('from "./mic-capture"', "from " + JSON.stringify(micStubUrl))
    .replace('from "./provider-usage"', "from " + JSON.stringify(usageUrl))
    .replace(
      'from "./semantic-translation"',
      "from " + JSON.stringify(semanticTranslationUrl),
    ),
);

const [
  config,
  streamMod,
  providerMod,
  usageMod,
  usageStore,
  geminiLiveMod,
  executionContextMod,
] = await Promise.all([
  import(configUrl),
  import(streamUrl),
  import(providerUrl),
  import(usageUrl),
  import(usageStoreUrl),
  import(geminiLiveUrl),
  import(executionContextUrl),
]);

function createD1Adapter(sqlite, options = {}) {
  const stats = {
    firstCalls: 0,
    allCalls: 0,
    runCalls: 0,
    batchCalls: 0,
    batchSizes: [],
    executedSql: [],
    reset() {
      this.firstCalls = 0;
      this.allCalls = 0;
      this.runCalls = 0;
      this.batchCalls = 0;
      this.batchSizes = [];
      this.executedSql = [];
    },
  };
  function prepare(sql) {
    return {
      _sql: sql,
      _params: [],
      bind(...params) {
        this._params = params;
        return this;
      },
      async first() {
        stats.firstCalls++;
        stats.executedSql.push(this._sql);
        return sqlite.prepare(this._sql).get(...this._params) ?? null;
      },
      async all() {
        stats.allCalls++;
        stats.executedSql.push(this._sql);
        return { results: sqlite.prepare(this._sql).all(...this._params) };
      },
      async run() {
        if (options.beforeRun) await options.beforeRun(this._sql, this._params);
        stats.runCalls++;
        stats.executedSql.push(this._sql);
        const info = sqlite.prepare(this._sql).run(...this._params);
        return { meta: { changes: Number(info.changes) } };
      },
    };
  }
  async function batch(stmts) {
    stats.batchCalls++;
    stats.batchSizes.push(stmts.length);
    return stmts.map((stmt) => {
      stats.executedSql.push(stmt._sql);
      return { results: sqlite.prepare(stmt._sql).all(...stmt._params) };
    });
  }
  return { prepare, batch, stats };
}

async function execMigrationFiles(sqlite, files) {
  const dir = path.join(root, "drizzle");
  for (const file of files) {
    const sql = await readFile(path.join(dir, file), "utf8");
    for (const stmt of sql.split("--> statement-breakpoint")) {
      const trimmed = stmt.trim();
      if (trimmed) sqlite.exec(trimmed);
    }
  }
}

async function listMigrationFiles() {
  const dir = path.join(root, "drizzle");
  return (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort();
}

async function execAllMigrations(sqlite) {
  const files = await listMigrationFiles();
  await execMigrationFiles(sqlite, files);
  return files;
}

test("completionOptions enables stream_options.include_usage only for streaming requests", () => {
  const streaming = config.completionOptions(
    "deepseek",
    "https://api.deepseek.com",
    false,
    true,
  );
  assert.deepEqual(streaming.stream_options, { include_usage: true });

  const nonStreaming = config.completionOptions(
    "deepseek",
    "https://api.deepseek.com",
    false,
    false,
  );
  assert.equal(nonStreaming.stream_options, undefined);

  const openaiStreaming = config.completionOptions(
    "openai",
    "https://api.openai.com/v1",
    true,
    true,
  );
  assert.deepEqual(openaiStreaming.stream_options, { include_usage: true });
});

test("readCompletionStream retains usage-only trailing SSE chunks when choices[0] is absent", async () => {
  const sse =
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "你好" } }] })}\n\n` +
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "世界" }, finish_reason: "stop" }] })}\n\n` +
    `data: ${JSON.stringify({
      choices: [],
      usage: {
        prompt_tokens: 120,
        completion_tokens: 45,
        total_tokens: 165,
        completion_tokens_details: { reasoning_tokens: 15 },
      },
    })}\n\n` +
    "data: [DONE]\n\n";

  const response = new Response(sse, {
    headers: { "Content-Type": "text/event-stream" },
  });
  const streamed = await streamMod.readCompletionStream(response);
  assert.equal(streamed.choices[0].message.content, "你好世界");
  assert.deepEqual(streamed.usage, {
    prompt_tokens: 120,
    completion_tokens: 45,
    total_tokens: 165,
    completion_tokens_details: { reasoning_tokens: 15 },
  });

  const parsed = providerMod.completionResult(streamed);
  assert.equal(parsed.text, "你好世界");
  assert.deepEqual(parsed.usage, {
    promptTokens: 120,
    completionTokens: 45,
    totalTokens: 165,
    reasoningTokens: 15,
    audioTokens: null,
  });
});

test("completionResult extracts non-streaming usage and degrades gracefully when usage is missing or malformed", () => {
  const withDirectReasoning = providerMod.completionResult({
    choices: [{ message: { content: "译文一" }, finish_reason: "stop" }],
    usage: {
      prompt_tokens: 80,
      completion_tokens: 20,
      total_tokens: 100,
      reasoning_tokens: 12,
    },
  });
  assert.equal(withDirectReasoning.text, "译文一");
  assert.deepEqual(withDirectReasoning.usage, {
    promptTokens: 80,
    completionTokens: 20,
    totalTokens: 100,
    reasoningTokens: 12,
    audioTokens: null,
  });

  const missingUsage = providerMod.completionResult({
    choices: [{ message: { content: "译文二" }, finish_reason: "stop" }],
  });
  assert.equal(missingUsage.text, "译文二");
  assert.deepEqual(missingUsage.usage, {
    promptTokens: null,
    completionTokens: null,
    totalTokens: null,
    reasoningTokens: null,
    audioTokens: null,
  });

  const malformedUsage = providerMod.completionResult({
    choices: [{ message: { content: "译文三" }, finish_reason: "stop" }],
    usage: {
      prompt_tokens: "bad",
      completion_tokens: -5,
      total_tokens: null,
      completion_tokens_details: "invalid",
    },
  });
  assert.equal(malformedUsage.text, "译文三");
  assert.deepEqual(malformedUsage.usage, {
    promptTokens: null,
    completionTokens: null,
    totalTokens: null,
    reasoningTokens: null,
    audioTokens: null,
  });
});

test("completionResult returns all null usage fields when usage is absent or not a plain object even if top-level prompt_tokens exists", () => {
  const expectedEmpty = {
    promptTokens: null,
    completionTokens: null,
    totalTokens: null,
    reasoningTokens: null,
    audioTokens: null,
  };

  for (const payload of [
    {
      choices: [{ message: { content: "译文四" }, finish_reason: "stop" }],
      prompt_tokens: 999,
      completion_tokens: 111,
      total_tokens: 1110,
      reasoning_tokens: 55,
    },
    {
      choices: [{ message: { content: "译文五" }, finish_reason: "stop" }],
      usage: null,
      prompt_tokens: 999,
    },
    {
      choices: [{ message: { content: "译文六" }, finish_reason: "stop" }],
      usage: [{ prompt_tokens: 999 }],
      prompt_tokens: 999,
    },
    {
      choices: [{ message: { content: "译文七" }, finish_reason: "stop" }],
      usage: 42,
      prompt_tokens: 999,
    },
    {
      choices: [{ message: { content: "译文八" }, finish_reason: "stop" }],
      usage: "invalid",
      prompt_tokens: 999,
    },
  ]) {
    const parsed = providerMod.completionResult(payload);
    assert.deepEqual(parsed.usage, expectedEmpty);
  }
});

test("extractGeminiUsage parses REST and Live usageMetadata including audio and thoughts tokens", () => {
  const rest = usageMod.extractGeminiUsage({
    promptTokenCount: 210,
    candidatesTokenCount: 38,
    totalTokenCount: 248,
    thoughtsTokenCount: 16,
    promptTokensDetails: [
      { modality: "TEXT", tokenCount: 50 },
      { modality: "AUDIO", tokenCount: 160 },
    ],
  });
  assert.deepEqual(rest, {
    promptTokens: 210,
    completionTokens: 38,
    totalTokens: 248,
    reasoningTokens: 16,
    audioTokens: 160,
  });

  const live = usageMod.extractGeminiUsage({
    promptTokenCount: 90,
    responseTokenCount: 22,
    totalTokenCount: 112,
    promptTokensDetails: [{ modality: "audio", tokenCount: 70 }],
  });
  assert.deepEqual(live, {
    promptTokens: 90,
    completionTokens: 22,
    totalTokens: 112,
    reasoningTokens: null,
    audioTokens: 70,
  });

  assert.deepEqual(usageMod.extractGeminiUsage(undefined), {
    promptTokens: null,
    completionTokens: null,
    totalTokens: null,
    reasoningTokens: null,
    audioTokens: null,
  });
});

test("GeminiLive aggregates usageMetadata across WebSocket frames and flushes safely even if onUsage rejects", async (t) => {
  const savedWebSocket = globalThis.WebSocket;
  const sockets = [];
  class FakeWebSocket {
    static OPEN = 1;
    readyState = 1;
    sent = [];
    constructor(url) {
      this.url = url;
      sockets.push(this);
      queueMicrotask(() => this.onopen?.());
    }
    send(data) {
      this.sent.push(data);
    }
    close() {
      this.readyState = 3;
    }
  }
  globalThis.WebSocket = FakeWebSocket;
  t.after(() => {
    globalThis.WebSocket = savedWebSocket;
  });

  const usageReports = [];
  const finals = [];
  const errors = [];
  const live = new geminiLiveMod.GeminiLive({
    token: async () => ({
      token: "ephemeral-token",
      model: "gemini-3.5-transcribe-live",
      config: {},
    }),
    onFinal: (text) => finals.push(text),
    onInterim: () => {},
    onState: () => {},
    onLevel: () => {},
    onError: (msg) => errors.push(msg),
    onUsage: async (report) => {
      usageReports.push(report);
      throw new Error("simulated telemetry outage");
    },
  });

  const startPromise = live.start();
  await new Promise((r) => setTimeout(r, 10));
  const lastSocket = sockets.at(-1);
  lastSocket.onmessage({ data: JSON.stringify({ setupComplete: {} }) });
  await startPromise;

  lastSocket.onmessage({
    data: JSON.stringify({
      serverContent: { inputTranscription: { text: "First utterance." } },
      usageMetadata: {
        promptTokenCount: 60,
        responseTokenCount: 10,
        totalTokenCount: 70,
        promptTokensDetails: [{ modality: "AUDIO", tokenCount: 45 }],
      },
    }),
  });
  lastSocket.onmessage({
    data: JSON.stringify({
      serverContent: { inputTranscription: { text: "Second utterance." } },
      usageMetadata: {
        promptTokenCount: 40,
        responseTokenCount: 8,
        totalTokenCount: 48,
        thoughtsTokenCount: 5,
        promptTokensDetails: [{ modality: "AUDIO", tokenCount: 30 }],
      },
    }),
  });
  await new Promise((r) => setTimeout(r, 10));
  await live.cleanup();

  assert.deepEqual(finals, ["First utterance.", "Second utterance."]);
  assert.deepEqual(errors, []);
  assert.equal(usageReports.length, 1);
  assert.equal(usageReports[0].endpoint, "gemini_live");
  assert.equal(usageReports[0].provider, "gemini");
  assert.equal(usageReports[0].model, "gemini-3.5-transcribe-live");
  assert.equal(usageReports[0].promptTokens, 100);
  assert.equal(usageReports[0].completionTokens, 18);
  assert.equal(usageReports[0].totalTokens, 118);
  assert.equal(usageReports[0].reasoningTokens, 5);
  assert.equal(usageReports[0].audioTokens, 75);
});

test("GeminiLive preserves capture health and counts interleaved goAway handoff usage without missing or double-counting updates", async (t) => {
  const savedWebSocket = globalThis.WebSocket;
  const sockets = [];
  class FakeWebSocket {
    static OPEN = 1;
    readyState = 1;
    sent = [];
    constructor(url) {
      this.url = url;
      sockets.push(this);
      queueMicrotask(() => this.onopen?.());
    }
    send(data) {
      this.sent.push(JSON.parse(data));
    }
    close() {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.onclose?.();
    }
    emitMessage(payload) {
      this.onmessage?.({ data: JSON.stringify(payload) });
    }
  }
  globalThis.WebSocket = FakeWebSocket;
  t.after(() => {
    globalThis.WebSocket = savedWebSocket;
  });

  const usageReports = [];
  const healthEvents = [];
  const finals = [];
  const errors = [];
  let tokenCall = 0;
  let nowMs = 1000;

  const live = new geminiLiveMod.GeminiLive(
    {
      token: async () => {
        tokenCall++;
        return {
          token: `ephemeral-token-${tokenCall}`,
          model: tokenCall === 1 ? "gemini-live-v1" : "gemini-live-v2",
          config: {},
        };
      },
      onFinal: (text) => finals.push(text),
      onInterim: () => {},
      onState: () => {},
      onLevel: () => {},
      onError: (msg) => errors.push(msg),
      onCaptureHealth: (event) => healthEvents.push(event),
      onUsage: (report) => {
        usageReports.push(report);
      },
    },
    { now: () => nowMs },
  );

  const tick = () => new Promise((r) => setTimeout(r, 10));

  const startPromise = live.start();
  await tick();
  const ws1 = sockets[0];
  ws1.emitMessage({ setupComplete: {} });
  await startPromise;

  // Capture health (#28) continues to forward while usage tracking is active.
  globalThis.__TEST_LAST_MIC__.cbs.onHealth({
    state: "stalled",
    reason: "silent-capture",
  });
  globalThis.__TEST_LAST_MIC__.cbs.onHealth({
    state: "recovered",
    reason: "frames-resumed",
  });

  // Pre-goAway usage on ws1 (U1)
  nowMs = 1200;
  ws1.emitMessage({
    serverContent: { inputTranscription: { text: "Pre-handoff." } },
    usageMetadata: {
      promptTokenCount: 60,
      responseTokenCount: 10,
      totalTokenCount: 70,
      promptTokensDetails: [{ modality: "AUDIO", tokenCount: 45 }],
    },
  });
  await tick();

  // goAway + usageMetadata on the same frame (U2) flushes ws1 pre-goAway total immediately
  nowMs = 1500;
  ws1.emitMessage({
    goAway: { timeLeft: "5s" },
    usageMetadata: {
      promptTokenCount: 20,
      responseTokenCount: 4,
      totalTokenCount: 24,
      promptTokensDetails: [{ modality: "AUDIO", tokenCount: 15 }],
    },
  });
  await tick();

  assert.equal(sockets.length, 2);
  const ws2 = sockets[1];
  assert.equal(usageReports.length, 1);
  assert.equal(usageReports[0].model, "gemini-live-v1");
  assert.equal(usageReports[0].promptTokens, 80);
  assert.equal(usageReports[0].completionTokens, 14);
  assert.equal(usageReports[0].totalTokens, 94);
  assert.equal(usageReports[0].audioTokens, 60);
  assert.equal(usageReports[0].latencyMs, 300);

  // Additional usage on ws1 while ws2 is still connecting (U3)
  nowMs = 1700;
  ws1.emitMessage({
    usageMetadata: {
      promptTokenCount: 15,
      responseTokenCount: 3,
      totalTokenCount: 18,
      promptTokensDetails: [{ modality: "AUDIO", tokenCount: 10 }],
    },
  });
  await tick();

  // ws2 finishes setup -> ws1 enters draining (#22)
  nowMs = 1800;
  ws2.emitMessage({ setupComplete: {} });
  await tick();
  assert.ok(
    ws1.sent.some((m) => m.realtimeInput?.audioStreamEnd === true),
    "Expected audioStreamEnd on draining socket ws1",
  );

  // Interleaved responses: ws2 (U4) -> ws1 draining (U5) -> ws2 (U6)
  nowMs = 1900;
  ws2.emitMessage({
    serverContent: { inputTranscription: { text: "New socket part one." } },
    usageMetadata: {
      promptTokenCount: 30,
      responseTokenCount: 6,
      totalTokenCount: 36,
      promptTokensDetails: [{ modality: "AUDIO", tokenCount: 20 }],
    },
  });
  await tick();
  nowMs = 2000;
  ws1.emitMessage({
    serverContent: { inputTranscription: { text: "Old socket tail." } },
    usageMetadata: {
      promptTokenCount: 25,
      responseTokenCount: 5,
      totalTokenCount: 30,
      thoughtsTokenCount: 2,
      promptTokensDetails: [{ modality: "AUDIO", tokenCount: 18 }],
    },
  });
  await tick();
  nowMs = 2100;
  ws2.emitMessage({
    serverContent: { inputTranscription: { text: "New socket part two." } },
    usageMetadata: {
      promptTokenCount: 10,
      responseTokenCount: 2,
      totalTokenCount: 12,
      promptTokensDetails: [{ modality: "AUDIO", tokenCount: 8 }],
    },
  });
  await tick();

  // Old socket closes -> finishDrainingSocket flushes ONLY ws1's U3 + U5
  nowMs = 2200;
  ws1.close();
  await tick();

  assert.equal(usageReports.length, 2);
  assert.equal(usageReports[1].model, "gemini-live-v1");
  assert.equal(usageReports[1].promptTokens, 40);
  assert.equal(usageReports[1].completionTokens, 8);
  assert.equal(usageReports[1].totalTokens, 48);
  assert.equal(usageReports[1].reasoningTokens, 2);
  assert.equal(usageReports[1].audioTokens, 28);
  assert.equal(usageReports[1].latencyMs, 500);

  // Late message on closed ws1 must be ignored (no double counting)
  ws1.emitMessage({
    usageMetadata: {
      promptTokenCount: 999,
      responseTokenCount: 999,
      totalTokenCount: 1998,
    },
  });
  await tick();

  // Final cleanup flushes ONLY ws2's U4 + U6, and second cleanup is a no-op
  nowMs = 2500;
  await live.cleanup();
  await live.cleanup();

  assert.equal(usageReports.length, 3);
  assert.equal(usageReports[2].model, "gemini-live-v2");
  assert.equal(usageReports[2].promptTokens, 40);
  assert.equal(usageReports[2].completionTokens, 8);
  assert.equal(usageReports[2].totalTokens, 48);
  assert.equal(usageReports[2].reasoningTokens, null);
  assert.equal(usageReports[2].audioTokens, 28);
  assert.equal(usageReports[2].latencyMs, 600);

  // Verify exact totals across all flushed reports (U1..U6)
  const sum = (key) =>
    usageReports.reduce((acc, r) => acc + (r[key] ?? 0), 0);
  assert.equal(sum("promptTokens"), 160);
  assert.equal(sum("completionTokens"), 30);
  assert.equal(sum("totalTokens"), 190);
  assert.equal(sum("reasoningTokens"), 2);
  assert.equal(sum("audioTokens"), 116);
  assert.deepEqual(healthEvents, [
    { state: "stalled", reason: "silent-capture" },
    { state: "recovered", reason: "frames-resumed" },
  ]);
  assert.deepEqual(errors, []);
  assert.deepEqual(finals, [
    "Pre-handoff.",
    "Old socket tail.",
    "New socket part one.",
    "New socket part two.",
  ]);
});

test("GeminiLive cleanup during active handoff drain flushes both draining and current sockets exactly once", async (t) => {
  const savedWebSocket = globalThis.WebSocket;
  const sockets = [];
  class FakeWebSocket {
    static OPEN = 1;
    readyState = 1;
    sent = [];
    constructor(url) {
      this.url = url;
      sockets.push(this);
      queueMicrotask(() => this.onopen?.());
    }
    send(data) {
      this.sent.push(JSON.parse(data));
    }
    close() {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.onclose?.();
    }
    emitMessage(payload) {
      this.onmessage?.({ data: JSON.stringify(payload) });
    }
  }
  globalThis.WebSocket = FakeWebSocket;
  t.after(() => {
    globalThis.WebSocket = savedWebSocket;
  });

  const usageReports = [];
  let tokenCall = 0;
  const live = new geminiLiveMod.GeminiLive({
    token: async () => {
      tokenCall++;
      return {
        token: `tok-${tokenCall}`,
        model: `gemini-live-m${tokenCall}`,
        config: {},
      };
    },
    onFinal: () => {},
    onInterim: () => {},
    onState: () => {},
    onLevel: () => {},
    onError: () => {},
    onUsage: (report) => usageReports.push(report),
  });

  const tick = () => new Promise((r) => setTimeout(r, 10));

  const startPromise = live.start();
  await tick();
  const ws1 = sockets[0];
  ws1.emitMessage({ setupComplete: {} });
  await startPromise;

  ws1.emitMessage({ goAway: {} });
  await tick();
  const ws2 = sockets[1];
  ws2.emitMessage({ setupComplete: {} });
  await tick();

  // Both sockets receive usage while ws1 is still draining
  ws2.emitMessage({
    usageMetadata: { promptTokenCount: 12, responseTokenCount: 3, totalTokenCount: 15 },
  });
  ws1.emitMessage({
    usageMetadata: { promptTokenCount: 18, responseTokenCount: 4, totalTokenCount: 22 },
  });
  await tick();

  // Cleanup before ws1 finishes draining
  await live.cleanup();

  assert.equal(usageReports.length, 2);
  const byModel = new Map(usageReports.map((r) => [r.model, r]));
  assert.equal(byModel.get("gemini-live-m1")?.totalTokens, 22);
  assert.equal(byModel.get("gemini-live-m2")?.totalTokens, 15);
});

test("GeminiLive stop waits for in-flight final usage frame before close, suppresses goAway handoff, flushes once, and resolves finalization promptly", async (t) => {
  const savedWebSocket = globalThis.WebSocket;
  const sockets = [];
  class FakeWebSocket {
    static OPEN = 1;
    readyState = 1;
    sent = [];
    constructor(url) {
      this.url = url;
      sockets.push(this);
      queueMicrotask(() => this.onopen?.());
    }
    send(data) {
      this.sent.push(JSON.parse(data));
    }
    close() {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.onclose?.();
    }
  }
  globalThis.WebSocket = FakeWebSocket;
  t.after(() => {
    globalThis.WebSocket = savedWebSocket;
  });

  const usageReports = [];
  const finals = [];
  const errors = [];
  const states = [];
  let nowMs = 1000.25;

  const live = new geminiLiveMod.GeminiLive(
    {
      token: async () => ({
        token: "ephemeral-stop-token",
        model: "gemini-3.5-transcribe-live",
        config: {},
      }),
      onFinal: (text) => finals.push(text),
      onInterim: () => {},
      onState: (s) => states.push(s),
      onLevel: () => {},
      onError: (msg) => errors.push(msg),
      onUsage: (report) => usageReports.push(report),
    },
    {
      finalizationTimeoutMs: 5000,
      now: () => nowMs,
    },
  );

  const tick = () => new Promise((r) => setTimeout(r, 10));

  const startPromise = live.start();
  await tick();
  const ws = sockets[0];
  ws.onmessage({ data: JSON.stringify({ setupComplete: {} }) });
  await startPromise;

  // First usage frame before stop()
  nowMs = 1200.4;
  ws.onmessage({
    data: JSON.stringify({
      serverContent: { inputTranscription: { text: "Before stop." } },
      usageMetadata: {
        promptTokenCount: 50,
        responseTokenCount: 10,
        totalTokenCount: 60,
        promptTokensDetails: [{ modality: "AUDIO", tokenCount: 35 }],
      },
    }),
  });
  await tick();

  // Initiate stop(); socket remains open waiting for finalization event or close.
  const stopStartedAt = performance.now();
  const stopPromise = live.stop();
  await tick();
  assert.ok(
    ws.sent.some((m) => m.realtimeInput?.audioStreamEnd === true),
    "Expected stop() to send audioStreamEnd",
  );

  // Final frame arrives as an async Blob with usageMetadata + goAway, and ws closes immediately before Blob.text() resolves.
  let resolveBlobText;
  const blobTextPromise = new Promise((resolve) => {
    resolveBlobText = resolve;
  });
  const asyncBlob = { text: () => blobTextPromise };
  ws.onmessage({ data: asyncBlob });
  ws.close();
  await tick();

  // Usage must NOT have been flushed or deleted while the final frame is still parsing.
  assert.equal(usageReports.length, 0);

  // Resolve the final frame after ws.onclose has already fired.
  nowMs = 1550.9;
  resolveBlobText(
    JSON.stringify({
      goAway: { timeLeft: "1s" },
      usageMetadata: {
        promptTokenCount: 25,
        responseTokenCount: 5,
        totalTokenCount: 30,
        thoughtsTokenCount: 4,
        promptTokensDetails: [{ modality: "AUDIO", tokenCount: 20 }],
      },
    }),
  );

  await stopPromise;
  const stopElapsedMs = performance.now() - stopStartedAt;
  await live.cleanup();

  assert.ok(
    stopElapsedMs < 1500,
    `Expected stop() to resolve via maybeResolveFinalization() promptly, took ${stopElapsedMs}ms`,
  );
  assert.equal(
    sockets.length,
    1,
    "Expected goAway during stopping not to start a handoff socket",
  );
  assert.equal(
    usageReports.length,
    1,
    "Expected usage to be aggregated and flushed exactly once",
  );
  assert.equal(usageReports[0].promptTokens, 75);
  assert.equal(usageReports[0].completionTokens, 15);
  assert.equal(usageReports[0].totalTokens, 90);
  assert.equal(usageReports[0].reasoningTokens, 4);
  assert.equal(usageReports[0].audioTokens, 55);
  assert.equal(usageReports[0].latencyMs, 351);
  assert.ok(Number.isInteger(usageReports[0].latencyMs));
  assert.deepEqual(finals, ["Before stop."]);
  assert.deepEqual(errors, []);
  assert.equal(states.at(-1), "stopped");
});

test("GeminiLive stop with final transcription + usage Blob followed immediately by ws.close flushes usage once without dropping transcript", async (t) => {
  const savedWebSocket = globalThis.WebSocket;
  const sockets = [];
  class FakeWebSocket {
    static OPEN = 1;
    readyState = 1;
    sent = [];
    constructor(url) {
      this.url = url;
      sockets.push(this);
      queueMicrotask(() => this.onopen?.());
    }
    send(data) {
      this.sent.push(JSON.parse(data));
    }
    close() {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.onclose?.();
    }
  }
  globalThis.WebSocket = FakeWebSocket;
  t.after(() => {
    globalThis.WebSocket = savedWebSocket;
  });

  const usageReports = [];
  const finals = [];
  const errors = [];
  const live = new geminiLiveMod.GeminiLive(
    {
      token: async () => ({
        token: "ephemeral-stop-final-token",
        model: "gemini-3.5-transcribe-live",
        config: {},
      }),
      onFinal: (text) => finals.push(text),
      onInterim: () => {},
      onState: () => {},
      onLevel: () => {},
      onError: (msg) => errors.push(msg),
      onUsage: (report) => usageReports.push(report),
    },
    { finalizationTimeoutMs: 5000 },
  );

  const tick = () => new Promise((r) => setTimeout(r, 10));
  const startPromise = live.start();
  await tick();
  const ws = sockets[0];
  ws.onmessage({ data: JSON.stringify({ setupComplete: {} }) });
  await startPromise;

  const stopStartedAt = performance.now();
  const stopPromise = live.stop();
  await tick();

  let resolveBlobText;
  const blobTextPromise = new Promise((resolve) => {
    resolveBlobText = resolve;
  });
  const asyncBlob = { text: () => blobTextPromise };
  ws.onmessage({ data: asyncBlob });
  ws.close();
  await tick();
  assert.equal(usageReports.length, 0);

  resolveBlobText(
    JSON.stringify({
      serverContent: {
        inputTranscription: { text: "Final spoken words.", finished: true },
        turnComplete: true,
      },
      usageMetadata: {
        promptTokenCount: 40,
        responseTokenCount: 12,
        totalTokenCount: 52,
        promptTokensDetails: [{ modality: "AUDIO", tokenCount: 28 }],
      },
    }),
  );

  await stopPromise;
  await tick();
  const stopElapsedMs = performance.now() - stopStartedAt;

  assert.ok(
    stopElapsedMs < 1500,
    `Expected stop() to resolve promptly, took ${stopElapsedMs}ms`,
  );
  assert.deepEqual(finals, ["Final spoken words."]);
  assert.deepEqual(errors, []);
  assert.equal(usageReports.length, 1);
  assert.equal(usageReports[0].promptTokens, 40);
  assert.equal(usageReports[0].completionTokens, 12);
  assert.equal(usageReports[0].totalTokens, 52);
  assert.equal(usageReports[0].audioTokens, 28);
});

test("GeminiLive standby resumption rejection falls back to fresh session, attributes promoted first frame to new socket, counts draining final frame once, and sums both connections on stop", async (t) => {
  const savedWebSocket = globalThis.WebSocket;
  const sockets = [];
  class FakeWebSocket {
    static OPEN = 1;
    readyState = 1;
    sent = [];
    constructor(url) {
      this.url = url;
      sockets.push(this);
      queueMicrotask(() => this.onopen?.());
    }
    send(data) {
      this.sent.push(JSON.parse(data));
    }
    close(code) {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.onclose?.(code !== undefined ? { code } : undefined);
    }
    emitMessage(payload) {
      this.onmessage?.({ data: JSON.stringify(payload) });
    }
  }
  globalThis.WebSocket = FakeWebSocket;
  t.after(() => {
    globalThis.WebSocket = savedWebSocket;
  });

  const usageReports = [];
  const finals = [];
  const errors = [];
  const models = [
    "gemini-live-v1",
    "gemini-live-v2-rejected",
    "gemini-live-v2-fresh",
  ];
  let tokenCall = 0;
  let nowMs = 1000;

  const live = new geminiLiveMod.GeminiLive(
    {
      token: async () => {
        const model = models[tokenCall] ?? `gemini-live-extra-${tokenCall}`;
        tokenCall++;
        return {
          token: `ephemeral-resumption-token-${tokenCall}`,
          model,
          config: {},
        };
      },
      onFinal: (text) => finals.push(text),
      onInterim: () => {},
      onState: () => {},
      onLevel: () => {},
      onError: (msg) => errors.push(msg),
      onUsage: (report) => usageReports.push(report),
    },
    {
      finalizationTimeoutMs: 5000,
      handoffDrainMs: 2000,
      now: () => nowMs,
    },
  );

  const tick = () => new Promise((r) => setTimeout(r, 10));

  const startPromise = live.start();
  await tick();
  const ws1 = sockets[0];
  ws1.emitMessage({ setupComplete: {} });
  await startPromise;

  // Receive resumption handle + initial usage on ws1 (U1)
  nowMs = 1200;
  ws1.emitMessage({
    sessionResumptionUpdate: { resumable: true, newHandle: "stale-handle-1" },
    serverContent: { inputTranscription: { text: "Initial segment." } },
    usageMetadata: {
      promptTokenCount: 50,
      responseTokenCount: 10,
      totalTokenCount: 60,
      promptTokensDetails: [{ modality: "AUDIO", tokenCount: 35 }],
    },
  });
  await tick();

  // goAway + usage on ws1 (U2) flushes ws1 pre-handoff usage and opens standby ws2 with stale handle
  nowMs = 1500;
  ws1.emitMessage({
    goAway: { timeLeft: "5s" },
    usageMetadata: {
      promptTokenCount: 15,
      responseTokenCount: 3,
      totalTokenCount: 18,
      promptTokensDetails: [{ modality: "AUDIO", tokenCount: 10 }],
    },
  });
  await tick();

  assert.equal(sockets.length, 2);
  const ws2 = sockets[1];
  assert.deepEqual(ws2.sent[0]?.setup?.sessionResumption, {
    handle: "stale-handle-1",
  });
  assert.equal(usageReports.length, 1);
  assert.equal(usageReports[0].model, "gemini-live-v1");
  assert.equal(usageReports[0].totalTokens, 78);

  // Server rejects resumption handle on ws2 (1008) -> openStandbySocket falls back to fresh ws3
  nowMs = 1600;
  ws2.close(1008);
  await tick();

  assert.equal(sockets.length, 3);
  const ws3 = sockets[2];
  assert.deepEqual(ws3.sent[0]?.setup?.sessionResumption, {});

  // ws3 promotes on setupComplete carrying first-frame usageMetadata (U4); ws1 enters draining
  nowMs = 1700;
  ws3.emitMessage({
    setupComplete: {},
    usageMetadata: {
      promptTokenCount: 20,
      responseTokenCount: 4,
      totalTokenCount: 24,
      promptTokensDetails: [{ modality: "AUDIO", tokenCount: 14 }],
    },
  });
  await tick();
  assert.ok(
    ws1.sent.some((m) => m.realtimeInput?.audioStreamEnd === true),
    "Expected draining socket ws1 to receive audioStreamEnd after ws3 promotion",
  );

  // Subsequent frame on promoted ws3 (U5)
  nowMs = 1850;
  ws3.emitMessage({
    serverContent: {
      inputTranscription: { text: "Fresh standby line.", finished: true },
    },
    usageMetadata: {
      promptTokenCount: 30,
      responseTokenCount: 6,
      totalTokenCount: 36,
      thoughtsTokenCount: 3,
      promptTokensDetails: [{ modality: "AUDIO", tokenCount: 22 }],
    },
  });
  await tick();

  // Final async Blob frame arrives on draining ws1 (U3) followed immediately by ws1.close()
  let resolveDrainingBlob;
  const drainingBlobPromise = new Promise((resolve) => {
    resolveDrainingBlob = resolve;
  });
  ws1.onmessage({ data: { text: () => drainingBlobPromise } });
  ws1.close();
  await tick();
  // Must not flush ws1 before the draining final frame resolves
  assert.equal(usageReports.length, 1);

  nowMs = 2000;
  resolveDrainingBlob(
    JSON.stringify({
      serverContent: {
        inputTranscription: { text: "Old socket final line.", finished: true },
        turnComplete: true,
      },
      usageMetadata: {
        promptTokenCount: 25,
        responseTokenCount: 5,
        totalTokenCount: 30,
        thoughtsTokenCount: 2,
        promptTokensDetails: [{ modality: "AUDIO", tokenCount: 18 }],
      },
    }),
  );
  await tick();

  // Draining ws1 final frame flushed exactly once
  assert.equal(usageReports.length, 2);
  assert.equal(usageReports[1].model, "gemini-live-v1");
  assert.equal(usageReports[1].promptTokens, 25);
  assert.equal(usageReports[1].completionTokens, 5);
  assert.equal(usageReports[1].totalTokens, 30);
  assert.equal(usageReports[1].reasoningTokens, 2);
  assert.equal(usageReports[1].audioTokens, 18);

  // Stop session: ws3 receives final frame (U6) and finalizes
  const stopPromise = live.stop();
  await tick();
  assert.ok(
    ws3.sent.some((m) => m.realtimeInput?.audioStreamEnd === true),
    "Expected stop() to send audioStreamEnd on promoted ws3",
  );

  nowMs = 2200;
  ws3.emitMessage({
    serverContent: { turnComplete: true },
    usageMetadata: {
      promptTokenCount: 10,
      responseTokenCount: 2,
      totalTokenCount: 12,
      promptTokensDetails: [{ modality: "AUDIO", tokenCount: 8 }],
    },
  });
  await stopPromise;
  await live.cleanup();

  // Verify rejected ws2 produced no report, and both active connections sum accurately
  assert.equal(usageReports.length, 3);
  assert.ok(
    usageReports.every((r) => r.model !== "gemini-live-v2-rejected"),
    "Rejected standby socket must not emit usage reports",
  );

  const sumFor = (model, key) =>
    usageReports
      .filter((r) => !model || r.model === model)
      .reduce((acc, r) => acc + (r[key] ?? 0), 0);

  // Connection 1 (gemini-live-v1): U1 + U2 + U3
  assert.equal(sumFor("gemini-live-v1", "promptTokens"), 90);
  assert.equal(sumFor("gemini-live-v1", "completionTokens"), 18);
  assert.equal(sumFor("gemini-live-v1", "totalTokens"), 108);
  assert.equal(sumFor("gemini-live-v1", "reasoningTokens"), 2);
  assert.equal(sumFor("gemini-live-v1", "audioTokens"), 63);

  // Connection 2 (gemini-live-v2-fresh): U4 (first promoted frame) + U5 + U6
  assert.equal(sumFor("gemini-live-v2-fresh", "promptTokens"), 60);
  assert.equal(sumFor("gemini-live-v2-fresh", "completionTokens"), 12);
  assert.equal(sumFor("gemini-live-v2-fresh", "totalTokens"), 72);
  assert.equal(sumFor("gemini-live-v2-fresh", "reasoningTokens"), 3);
  assert.equal(sumFor("gemini-live-v2-fresh", "audioTokens"), 44);

  // Combined totals across both connections
  assert.equal(sumFor(null, "promptTokens"), 150);
  assert.equal(sumFor(null, "completionTokens"), 30);
  assert.equal(sumFor(null, "totalTokens"), 180);
  assert.equal(sumFor(null, "reasoningTokens"), 5);
  assert.equal(sumFor(null, "audioTokens"), 107);
  assert.deepEqual(errors, []);
  assert.deepEqual(finals, [
    "Initial segment.",
    "Old socket final line.",
    "Fresh standby line.",
  ]);
});

test("Drizzle migration 0006 applies cleanly on an empty DB and usage-store persists, isolates, and degrades safely", async () => {
  const sqlite = new DatabaseSync(":memory:");
  const files = await execAllMigrations(sqlite);
  const prefixes = files.map((f) => f.slice(0, 4));
  assert.equal(
    new Set(prefixes).size,
    prefixes.length,
    `Expected unique migration prefixes, got: ${files.join(", ")}`,
  );
  assert.ok(
    files.includes("0004_perfect_obadiah_stane.sql"),
    "Expected main's 0004_perfect_obadiah_stane.sql history to be preserved",
  );
  assert.ok(
    files.includes("0005_easy_cobalt_man.sql"),
    "Expected main's 0005_easy_cobalt_man.sql history to be preserved",
  );
  assert.ok(
    files.includes("0006_nappy_whizzer.sql"),
    "Expected 0006_nappy_whizzer.sql migration for provider_usage",
  );
  assert.ok(
    files.includes("0007_stiff_hellion.sql"),
    "Expected 0007_stiff_hellion.sql migration for composite provider_usage index",
  );

  const usageMigrationSql = await readFile(
    path.join(root, "drizzle", "0006_nappy_whizzer.sql"),
    "utf8",
  );
  assert.match(usageMigrationSql, /CREATE TABLE `provider_usage`/);
  assert.match(usageMigrationSql, /idx_provider_usage_classroom_created/);
  assert.match(usageMigrationSql, /idx_provider_usage_owner_created/);

  const compositeMigrationSql = await readFile(
    path.join(root, "drizzle", "0007_stiff_hellion.sql"),
    "utf8",
  );
  assert.match(
    compositeMigrationSql,
    /idx_provider_usage_owner_classroom_created/,
  );

  const journal = JSON.parse(
    await readFile(path.join(root, "drizzle/meta/_journal.json"), "utf8"),
  );
  assert.equal(journal.entries[4]?.tag, "0004_perfect_obadiah_stane");
  assert.equal(journal.entries[5]?.tag, "0005_easy_cobalt_man");
  assert.equal(journal.entries[6]?.tag, "0006_nappy_whizzer");
  assert.equal(journal.entries[7]?.tag, "0007_stiff_hellion");

  const classroomColumns = sqlite
    .prepare("PRAGMA table_info(classrooms)")
    .all()
    .map((r) => r.name);
  assert.ok(
    classroomColumns.includes("segments_revision"),
    "Expected classrooms.segments_revision column from 0005_easy_cobalt_man",
  );

  const indexes = sqlite
    .prepare("SELECT name FROM sqlite_master WHERE type='index'")
    .all()
    .map((r) => r.name);
  for (const expectedIndex of [
    "idx_analyses_owner_classroom_created",
    "idx_classrooms_owner_active_created",
    "idx_classrooms_owner_trash_deleted",
    "idx_segments_owner_classroom_seq",
    "idx_provider_usage_classroom_created",
    "idx_provider_usage_owner_created",
    "idx_provider_usage_owner_classroom_created",
  ]) {
    assert.ok(
      indexes.includes(expectedIndex),
      `Expected index ${expectedIndex} after full migration`,
    );
  }

  const owner = "owner-usage";
  const otherOwner = "owner-other";
  const classroomId = crypto.randomUUID();
  const now = new Date().toISOString();
  sqlite
    .prepare(
      "INSERT INTO classrooms(id,owner,title,created_at) VALUES (?,?,?,?)",
    )
    .run(classroomId, owner, "Usage Audit Class", now);

  activeDb = createD1Adapter(sqlite);

  const ok1 = await usageStore.recordProviderUsage({
    owner,
    classroomId,
    endpoint: "translate_draft",
    provider: "deepseek",
    model: "deepseek-chat",
    usage: {
      promptTokens: 150,
      completionTokens: 40,
      totalTokens: 190,
      reasoningTokens: null,
      audioTokens: null,
    },
    latencyMs: 320,
  });
  const ok2 = await usageStore.recordProviderUsage({
    owner,
    classroomId,
    endpoint: "translate_refine",
    provider: "deepseek",
    model: "deepseek-reasoner",
    usage: {
      promptTokens: 300,
      completionTokens: 90,
      totalTokens: 390,
      reasoningTokens: 45,
      audioTokens: null,
    },
    latencyMs: 880,
  });
  const ok3 = await usageStore.recordProviderUsage({
    owner,
    classroomId,
    endpoint: "gemini_transcribe",
    provider: "gemini",
    model: "gemini-3.5-transcribe",
    usage: {
      promptTokens: 110,
      completionTokens: 20,
      totalTokens: 130,
      reasoningTokens: null,
      audioTokens: 80,
    },
    latencyMs: 410,
  });
  const ok4 = await usageStore.recordProviderUsage({
    owner,
    classroomId,
    endpoint: "gemini_live",
    provider: "gemini",
    model: "gemini-3.5-transcribe-live",
    usage: {
      promptTokens: 200,
      completionTokens: 35,
      totalTokens: 235,
      reasoningTokens: 10,
      audioTokens: 140,
    },
    latencyMs: 12000,
  });
  assert.equal(ok1 && ok2 && ok3 && ok4, true);

  // Cross-owner attempt to attach to owner's classroomId must not link classroom_id
  await usageStore.recordProviderUsage({
    owner: otherOwner,
    classroomId,
    endpoint: "translate_draft",
    provider: "openai",
    model: "gpt-4o-mini",
    usage: {
      promptTokens: 50,
      completionTokens: 10,
      totalTokens: 60,
      reasoningTokens: null,
      audioTokens: null,
    },
    latencyMs: 100,
  });

  const summary = await usageStore.queryClassroomUsage(owner, classroomId);
  assert.equal(summary.totals.request_count, 4);
  assert.equal(summary.totals.prompt_tokens, 760);
  assert.equal(summary.totals.completion_tokens, 185);
  assert.equal(summary.totals.total_tokens, 945);
  assert.equal(summary.totals.reasoning_tokens, 55);
  assert.equal(summary.totals.audio_tokens, 220);
  assert.equal(summary.byEndpoint.length, 4);

  // When DB binding is unavailable, recordProviderUsage returns false without throwing
  activeDb = null;
  const degraded = await usageStore.recordProviderUsage({
    owner,
    classroomId,
    endpoint: "translate_draft",
    provider: "deepseek",
    model: "deepseek-chat",
    usage: usageMod.emptyTokenUsage(),
    latencyMs: 50,
  });
  assert.equal(degraded, false);

  sqlite.close();
});

test("Existing database at migration 0005 upgrades cleanly to 0006 without altering segments_revision, existing rows, or indexes", async () => {
  const sqlite = new DatabaseSync(":memory:");
  const files = await listMigrationFiles();
  const upTo0005 = files.filter((f) => f <= "0005_zzzz");
  const after0005 = files.filter((f) => f > "0005_zzzz");
  assert.equal(upTo0005.length, 6);
  assert.deepEqual(after0005, [
    "0006_nappy_whizzer.sql",
    "0007_stiff_hellion.sql",
    "0008_fts5_cross_class_search.sql",
    "0009_fts5_grouped_backfill.sql",
    "0010_segments_manually_edited.sql",
    "0011_speaker_diarization.sql",
    "0012_retired_segments.sql",
    "0013_speaker_labels_revision.sql",
    "0014_segment_bookmarks.sql",
    "0015_course_folders_and_tags.sql",
    "0016_chat_messages.sql",
    "0017_classroom_tags_and_active_folder_index.sql",
  ]);

  // 1. Initialize database at 0005 (matching production main with segments_revision)
  await execMigrationFiles(sqlite, upTo0005);

  const owner = "owner-existing";
  const classroomId = crypto.randomUUID();
  const segmentId = crypto.randomUUID();
  const analysisId = crypto.randomUUID();
  const now = new Date().toISOString();
  sqlite
    .prepare(
      "INSERT INTO classrooms(id,owner,title,created_at,notes,revision,segments_revision) VALUES (?,?,?,?,?,?,?)",
    )
    .run(classroomId, owner, "Existing Lecture", now, "Existing notes", 3, 7);
  sqlite
    .prepare(
      "INSERT INTO segments(id,classroom_id,owner,offset_ms,english,chinese) VALUES (?,?,?,?,?,?)",
    )
    .run(segmentId, classroomId, owner, 1200, "Hello world.", "你好世界。");
  sqlite
    .prepare(
      "INSERT INTO analyses(id,classroom_id,owner,title,content,created_at) VALUES (?,?,?,?,?,?)",
    )
    .run(analysisId, classroomId, owner, "Summary", "Key points", now);

  // 2. Apply 0006 provider_usage migration on top of existing 0005 database
  await execMigrationFiles(sqlite, after0005);

  // 3. Verify existing rows (including segments_revision) and indexes are completely untouched
  const classroom = sqlite
    .prepare(
      "SELECT id, title, notes, revision, segments_revision FROM classrooms WHERE id = ?",
    )
    .get(classroomId);
  assert.deepEqual(
    { ...classroom },
    {
      id: classroomId,
      title: "Existing Lecture",
      notes: "Existing notes",
      revision: 3,
      segments_revision: 7,
    },
  );
  const segment = sqlite
    .prepare("SELECT id, english, chinese FROM segments WHERE id = ?")
    .get(segmentId);
  assert.deepEqual(
    { ...segment },
    {
      id: segmentId,
      english: "Hello world.",
      chinese: "你好世界。",
    },
  );
  const analysis = sqlite
    .prepare("SELECT id, title, content FROM analyses WHERE id = ?")
    .get(analysisId);
  assert.deepEqual(
    { ...analysis },
    {
      id: analysisId,
      title: "Summary",
      content: "Key points",
    },
  );

  // 4. Verify provider_usage works against the pre-existing classroom
  activeDb = createD1Adapter(sqlite);
  const ok = await usageStore.recordProviderUsage({
    owner,
    classroomId,
    endpoint: "translate_draft",
    provider: "deepseek",
    model: "deepseek-chat",
    usage: {
      promptTokens: 42,
      completionTokens: 18,
      totalTokens: 60,
      reasoningTokens: null,
      audioTokens: null,
    },
    latencyMs: 120,
  });
  assert.equal(ok, true);
  const summary = await usageStore.queryClassroomUsage(owner, classroomId);
  assert.equal(summary.totals.request_count, 1);
  assert.equal(summary.totals.total_tokens, 60);

  const upgradedIndexes = sqlite
    .prepare("SELECT name FROM sqlite_master WHERE type='index'")
    .all()
    .map((r) => r.name);
  assert.ok(
    upgradedIndexes.includes("idx_provider_usage_owner_classroom_created"),
    "Expected idx_provider_usage_owner_classroom_created after upgrading from 0005",
  );

  activeDb = null;
  sqlite.close();
});

test("recordProviderUsage executes 1 statement, queryClassroomUsage executes 1 d1.batch of 3 statements, and EXPLAIN QUERY PLAN uses composite index", async () => {
  const sqlite = new DatabaseSync(":memory:");
  await execAllMigrations(sqlite);

  const owner = "owner-batch";
  const otherOwner = "owner-other";
  const classroomId = crypto.randomUUID();
  const emptyClassroomId = crypto.randomUUID();
  const deletedClassroomId = crypto.randomUUID();
  const now = new Date().toISOString();
  sqlite
    .prepare(
      "INSERT INTO classrooms(id,owner,title,created_at) VALUES (?,?,?,?)",
    )
    .run(classroomId, owner, "Batched Class", now);
  sqlite
    .prepare(
      "INSERT INTO classrooms(id,owner,title,created_at) VALUES (?,?,?,?)",
    )
    .run(emptyClassroomId, owner, "Empty Class", now);
  sqlite
    .prepare(
      "INSERT INTO classrooms(id,owner,title,created_at,deleted_at) VALUES (?,?,?,?,?)",
    )
    .run(deletedClassroomId, owner, "Deleted Class", now, now);

  const adapter = createD1Adapter(sqlite);
  activeDb = adapter;

  // 1. recordProviderUsage executes exactly 1 statement (single INSERT with inline ownership check)
  adapter.stats.reset();
  const okOwned = await usageStore.recordProviderUsage({
    owner,
    classroomId,
    endpoint: "translate_draft",
    provider: "deepseek",
    model: "deepseek-chat",
    usage: {
      promptTokens: 120,
      completionTokens: 30,
      totalTokens: 150,
      reasoningTokens: null,
      audioTokens: null,
    },
    latencyMs: 250,
    createdAt: "2026-01-01T00:00:01.000Z",
  });
  assert.equal(okOwned, true);
  assert.equal(adapter.stats.runCalls, 1);
  assert.equal(adapter.stats.firstCalls, 0);
  assert.equal(adapter.stats.allCalls, 0);
  assert.equal(adapter.stats.batchCalls, 0);

  // 2. Unowned classroom_id still executes 1 statement and stores NULL for classroom_id
  adapter.stats.reset();
  const okUnowned = await usageStore.recordProviderUsage({
    owner: otherOwner,
    classroomId,
    endpoint: "translate_draft",
    provider: "openai",
    model: "gpt-4o-mini",
    usage: {
      promptTokens: 80,
      completionTokens: 20,
      totalTokens: 100,
      reasoningTokens: null,
      audioTokens: null,
    },
    latencyMs: 110,
  });
  assert.equal(okUnowned, true);
  assert.equal(adapter.stats.runCalls, 1);
  assert.equal(adapter.stats.firstCalls, 0);
  const unownedRow = sqlite
    .prepare("SELECT classroom_id FROM provider_usage WHERE owner = ?")
    .get(otherOwner);
  assert.equal(unownedRow.classroom_id, null);

  // Insert a second row for the same classroom to verify aggregation & ordering
  await usageStore.recordProviderUsage({
    owner,
    classroomId,
    endpoint: "gemini_transcribe",
    provider: "gemini",
    model: "gemini-3.5-transcribe",
    usage: {
      promptTokens: 200,
      completionTokens: 50,
      totalTokens: 250,
      reasoningTokens: 10,
      audioTokens: 140,
    },
    latencyMs: 350,
    createdAt: "2026-01-01T00:00:02.000Z",
  });

  // 3. queryClassroomUsage executes 1 d1.batch call of 3 statements and derives totals in memory
  adapter.stats.reset();
  const summary = await usageStore.queryClassroomUsage(owner, classroomId, 50);
  assert.equal(adapter.stats.batchCalls, 1);
  assert.deepEqual(adapter.stats.batchSizes, [3]);
  assert.equal(adapter.stats.firstCalls, 0);
  assert.equal(adapter.stats.allCalls, 0);
  assert.equal(adapter.stats.runCalls, 0);
  assert.deepEqual(summary.totals, {
    request_count: 2,
    prompt_tokens: 320,
    completion_tokens: 80,
    total_tokens: 400,
    reasoning_tokens: 10,
    audio_tokens: 140,
  });
  assert.deepEqual(
    summary.byEndpoint.map((r) => r.endpoint),
    ["gemini_transcribe", "translate_draft"],
  );
  assert.equal(summary.events.length, 2);
  assert.equal(summary.events[0].endpoint, "gemini_transcribe");
  assert.equal(summary.events[1].endpoint, "translate_draft");

  // 4. Zero-row defaults preserved
  const emptySummary = await usageStore.queryClassroomUsage(
    owner,
    emptyClassroomId,
  );
  assert.deepEqual(emptySummary.totals, {
    request_count: 0,
    prompt_tokens: 0,
    completion_tokens: 0,
    total_tokens: 0,
    reasoning_tokens: 0,
    audio_tokens: 0,
  });
  assert.deepEqual(emptySummary.byEndpoint, []);
  assert.deepEqual(emptySummary.events, []);

  // 5. Missing, deleted, or cross-owner classrooms throw HttpError(404)
  for (const [checkOwner, checkId] of [
    [owner, crypto.randomUUID()],
    [owner, deletedClassroomId],
    [otherOwner, classroomId],
  ]) {
    await assert.rejects(
      () => usageStore.queryClassroomUsage(checkOwner, checkId),
      (err) => err?.status === 404,
    );
  }

  // 6. EXPLAIN QUERY PLAN regression check for breakdownRows and eventRows
  const breakdownPlan = sqlite
    .prepare(`EXPLAIN QUERY PLAN ${adapter.stats.executedSql[1]}`)
    .all(owner, classroomId)
    .map((r) => r.detail)
    .join(" | ");
  const eventPlan = sqlite
    .prepare(`EXPLAIN QUERY PLAN ${adapter.stats.executedSql[2]}`)
    .all(owner, classroomId, 50)
    .map((r) => r.detail)
    .join(" | ");
  assert.match(
    breakdownPlan,
    /idx_provider_usage_owner_classroom_created \(owner=\? AND classroom_id=\?\)/,
  );
  assert.match(
    eventPlan,
    /idx_provider_usage_owner_classroom_created \(owner=\? AND classroom_id=\?\)/,
  );

  activeDb = null;
  sqlite.close();
});

test("Live AI routes schedule usage via waitUntil without blocking responses while POST /api/usage awaits accurate recorded status", async (t) => {
  const sqlite = new DatabaseSync(":memory:");
  await execAllMigrations(sqlite);
  const owner = "owner-routes";
  const classroomId = crypto.randomUUID();
  sqlite
    .prepare(
      "INSERT INTO classrooms(id,owner,title,created_at) VALUES (?,?,?,?)",
    )
    .run(classroomId, owner, "Live Route Class", new Date().toISOString());

  let releaseWrite = null;
  let writeStarted = false;
  const gateWrite = () => {
    writeStarted = false;
    return new Promise((resolve) => {
      releaseWrite = resolve;
    });
  };
  let activeGate = null;

  const adapter = createD1Adapter(sqlite, {
    async beforeRun() {
      writeStarted = true;
      if (activeGate) await activeGate;
    },
  });
  activeDb = adapter;

  const routeServerStubUrl = asModule(`
    import { z } from ${JSON.stringify(import.meta.resolve("zod"))};
    export class HttpError extends Error {
      constructor(status, message) { super(message); this.status = status; }
    }
    export const identifier = z.string().uuid();
    export function db() { return globalThis.__TEST_USAGE_DB__(); }
    export function sameOrigin() {}
    export function user() { return ${JSON.stringify(owner)}; }
    export function secret() { return "test-secret"; }
    export async function body(req) { return await req.json(); }
    export function json(data, status = 200) {
      return new Response(JSON.stringify(data), {
        status,
        headers: { "Content-Type": "application/json" },
      });
    }
    export async function upstream(r) { if (!r.ok) throw new HttpError(502, "upstream"); }
    export async function handle(fn) {
      try { return await fn(); }
      catch (err) {
        const status = err instanceof HttpError ? err.status : 500;
        return json({ error: err?.message ?? "error" }, status);
      }
    }
  `);

  const routeProviderStubUrl = asModule(`
    export function translationConnection() {
      return { baseUrl: "https://api.deepseek.com/v1", apiKey: "test-key" };
    }
    export async function translationFetch(_conn, _path, payload) {
      const lastMsg = payload.messages[payload.messages.length - 1]?.content ?? "";
      if (lastMsg.includes('"FRAGMENTS"')) {
        const parsed = JSON.parse(lastMsg);
        return {
          choices: [{
            message: {
              content: JSON.stringify({
                groups: [{
                  ids: parsed.FRAGMENTS.map((f) => f.id),
                  translation: "这是测试译文。",
                }],
              }),
            },
          }],
          usage: { prompt_tokens: 40, completion_tokens: 12, total_tokens: 52 },
        };
      }
      return {
        choices: [{ message: { content: "你好世界。" } }],
        usage: { prompt_tokens: 30, completion_tokens: 10, total_tokens: 40 },
      };
    }
    export function completionResult(data) {
      return {
        text: data.choices[0].message.content,
        usage: {
          promptTokens: data.usage.prompt_tokens,
          completionTokens: data.usage.completion_tokens,
          totalTokens: data.usage.total_tokens,
          reasoningTokens: null,
          audioTokens: null,
        },
      };
    }
    export function parseJsonObject(text) { return JSON.parse(text); }
  `);

  const compileRoute = async (relPath) =>
    import(
      asModule(
        (await compileTs(relPath))
          .replace('from "@/lib/server"', "from " + JSON.stringify(routeServerStubUrl))
          .replace(
            'from "@/lib/classroom-types"',
            "from " + JSON.stringify(classroomTypesUrl),
          )
          .replace(
            'from "@/lib/gemini-resilience"',
            "from " + JSON.stringify(geminiResilienceUrl),
          )
          .replace(
            'from "@/lib/semantic-translation"',
            "from " + JSON.stringify(semanticTranslationUrl),
          )
          .replace(
            'from "@/lib/translation-config"',
            "from " + JSON.stringify(configUrl),
          )
          .replace(
            'from "@/lib/translation-provider"',
            "from " + JSON.stringify(routeProviderStubUrl),
          )
          .replace(
            'from "@/lib/translation-stream-response"',
            "from " + JSON.stringify(streamResponseUrl),
          )
          .replace(
            'from "@/lib/provider-usage"',
            "from " + JSON.stringify(usageUrl),
          )
          .replace(
            'from "@/lib/usage-store"',
            "from " + JSON.stringify(usageStoreUrl),
          ),
      ),
    );

  const [transcribeRoute, translateRoute, segmentsRoute, usageRoute] =
    await Promise.all([
      compileRoute("app/api/gemini/transcribe/route.ts"),
      compileRoute("app/api/translate/route.ts"),
      compileRoute("app/api/translate/segments/route.ts"),
      compileRoute("app/api/usage/route.ts"),
    ]);

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(
      JSON.stringify({
        candidates: [
          { finishReason: "STOP", content: { parts: [{ text: "Hello class." }] } },
        ],
        usageMetadata: {
          promptTokenCount: 25,
          candidatesTokenCount: 5,
          totalTokenCount: 30,
          promptTokensDetails: [{ modality: "AUDIO", tokenCount: 20 }],
        },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  t.after(() => {
    globalThis.fetch = originalFetch;
    activeDb = null;
    sqlite.close();
  });

  // 1. POST /api/gemini/transcribe returns while D1 write is still blocked, registered via waitUntil
  const waitUntilPromises = [];
  const ctx = {
    waitUntil(p) {
      waitUntilPromises.push(p);
    },
  };
  activeGate = gateWrite();
  const transcribeRes = await executionContextMod.runWithExecutionContext(
    ctx,
    () =>
      transcribeRoute.POST(
        new Request("http://127.0.0.1/api/gemini/transcribe", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            audio: "A".repeat(128),
            model: "gemini-3.5-transcribe",
            classroomId,
          }),
        }),
      ),
  );
  assert.equal(transcribeRes.status, 200);
  assert.deepEqual(await transcribeRes.json(), { text: "Hello class." });
  assert.equal(writeStarted, true);
  assert.equal(waitUntilPromises.length, 1);
  assert.equal(adapter.stats.runCalls, 0, "Response returned before D1 write finished");
  releaseWrite();
  await Promise.all(waitUntilPromises.splice(0));
  assert.equal(adapter.stats.runCalls, 1);

  // 2. POST /api/translate (streaming) preserves ExecutionContext across ReadableStream.start
  activeGate = gateWrite();
  const streamRes = await executionContextMod.runWithExecutionContext(ctx, () =>
    translateRoute.POST(
      new Request("http://127.0.0.1/api/translate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          text: "Hello world.",
          context: "",
          classroomId,
          stream: true,
        }),
      }),
    ),
  );
  const sseText = await streamRes.text();
  assert.match(sseText, /你好世界。/);
  assert.equal(waitUntilPromises.length, 1);
  assert.equal(adapter.stats.runCalls, 1, "Stream completed before D1 write finished");
  releaseWrite();
  await Promise.all(waitUntilPromises.splice(0));
  assert.equal(adapter.stats.runCalls, 2);

  // 3. POST /api/translate/segments (JSON) defers write via waitUntil
  activeGate = gateWrite();
  const segId = crypto.randomUUID();
  const segRes = await executionContextMod.runWithExecutionContext(ctx, () =>
    segmentsRoute.POST(
      new Request("http://127.0.0.1/api/translate/segments", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          fragments: [{ id: segId, text: "Hello world." }],
          context: "",
          classroomId,
          stream: false,
        }),
      }),
    ),
  );
  assert.equal(segRes.status, 200);
  const segBody = await segRes.json();
  assert.equal(segBody.groups[0].translation, "这是测试译文。");
  assert.equal(waitUntilPromises.length, 1);
  assert.equal(adapter.stats.runCalls, 2, "Segments route returned before D1 write finished");
  releaseWrite();
  await Promise.all(waitUntilPromises.splice(0));
  assert.equal(adapter.stats.runCalls, 3);

  // 4. POST /api/usage still awaits single-statement recordProviderUsage for accurate { recorded }
  activeGate = null;
  const usageOkRes = await usageRoute.POST(
    new Request("http://127.0.0.1/api/usage", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        classroomId,
        endpoint: "gemini_live",
        provider: "gemini",
        model: "gemini-3.5-transcribe-live",
        promptTokens: 50,
        completionTokens: 10,
        totalTokens: 60,
        latencyMs: 1200,
      }),
    }),
  );
  assert.equal(usageOkRes.status, 200);
  assert.deepEqual(await usageOkRes.json(), { recorded: true });
  assert.equal(adapter.stats.runCalls, 4);

  // When DB binding is unavailable, POST /api/usage returns { recorded: false }
  activeDb = null;
  const usageFailRes = await usageRoute.POST(
    new Request("http://127.0.0.1/api/usage", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        classroomId,
        endpoint: "gemini_live",
        provider: "gemini",
        model: "gemini-3.5-transcribe-live",
        totalTokens: 10,
      }),
    }),
  );
  assert.equal(usageFailRes.status, 200);
  assert.deepEqual(await usageFailRes.json(), { recorded: false });

  // Verify all 4 recorded rows are queryable via queryClassroomUsage
  activeDb = adapter;
  const finalSummary = await usageStore.queryClassroomUsage(owner, classroomId);
  assert.equal(finalSummary.totals.request_count, 4);
  assert.equal(finalSummary.byEndpoint.length, 4);
});
