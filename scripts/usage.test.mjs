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
    .replace('from "./translation-config"', "from " + JSON.stringify(configUrl)),
);

const usageStoreUrl = asModule(
  (await compileTs("lib/usage-store.ts"))
    .replace('from "./server"', "from " + JSON.stringify(serverStubUrl))
    .replace('from "./provider-usage"', "from " + JSON.stringify(usageUrl)),
);

const micStubUrl = asModule(`
  export class MicCapture {
    constructor(onLevel) { this.onLevel = onLevel; }
    async start(_id, cbs) { this.cbs = cbs; return true; }
    async flush() {}
    stopTracks() {}
    async release() {}
  }
  export function bytesToBase64(b) { return Buffer.from(b).toString("base64"); }
  export function mapMicError(e) { return e; }
`);

const geminiLiveUrl = asModule(
  (await compileTs("lib/gemini-live.ts")).replace(
    'from "./mic-capture"',
    "from " + JSON.stringify(micStubUrl),
  ),
);

const [config, streamMod, providerMod, usageMod, usageStore, geminiLiveMod] =
  await Promise.all([
    import(configUrl),
    import(streamUrl),
    import(providerUrl),
    import(usageUrl),
    import(usageStoreUrl),
    import(geminiLiveUrl),
  ]);

function createD1Adapter(sqlite) {
  function prepare(sql) {
    return {
      _sql: sql,
      _params: [],
      bind(...params) {
        this._params = params;
        return this;
      },
      async first() {
        return sqlite.prepare(this._sql).get(...this._params) ?? null;
      },
      async all() {
        return { results: sqlite.prepare(this._sql).all(...this._params) };
      },
      async run() {
        const info = sqlite.prepare(this._sql).run(...this._params);
        return { meta: { changes: Number(info.changes) } };
      },
    };
  }
  return { prepare };
}

async function execAllMigrations(sqlite) {
  const dir = path.join(root, "drizzle");
  const files = (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort();
  for (const file of files) {
    const sql = await readFile(path.join(dir, file), "utf8");
    for (const stmt of sql.split("--> statement-breakpoint")) {
      const trimmed = stmt.trim();
      if (trimmed) sqlite.exec(trimmed);
    }
  }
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

test("Drizzle migration 0004 preserves existing rows and usage-store persists, isolates, and degrades safely", async () => {
  const sqlite = new DatabaseSync(":memory:");
  const files = await execAllMigrations(sqlite);
  assert.ok(
    files.some((f) => f.startsWith("0004_")),
    "Expected 0004 migration for provider_usage",
  );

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
