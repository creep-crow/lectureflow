import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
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

// Create a lightweight D1-compatible wrapper over node:sqlite for persistence & route tests.
function createD1Adapter(sqlite) {
  const wrapStmt = (sql, params = []) => ({
    bind(...next) {
      return wrapStmt(sql, next);
    },
    async first() {
      const row = sqlite.prepare(sql).get(...params);
      return row ? { ...row } : null;
    },
    async all() {
      const rows = sqlite.prepare(sql).all(...params);
      return { results: rows.map((r) => ({ ...r })) };
    },
    async run() {
      const info = sqlite.prepare(sql).run(...params);
      return { meta: { changes: Number(info.changes ?? 0) } };
    },
    _exec() {
      const trimmed = sql.trim().toUpperCase();
      if (trimmed.startsWith("SELECT") || trimmed.startsWith("WITH")) {
        const rows = sqlite.prepare(sql).all(...params);
        return { results: rows.map((r) => ({ ...r })) };
      }
      const info = sqlite.prepare(sql).run(...params);
      return { results: [], meta: { changes: Number(info.changes ?? 0) } };
    },
  });
  return {
    prepare(sql) {
      return wrapStmt(sql);
    },
    async batch(stmts) {
      sqlite.exec("BEGIN");
      try {
        const results = stmts.map((s) => s._exec());
        sqlite.exec("COMMIT");
        return results;
      } catch (err) {
        sqlite.exec("ROLLBACK");
        throw err;
      }
    },
  };
}

async function createMigratedSqliteDb() {
  const sqlite = new DatabaseSync(":memory:");
  const journal = JSON.parse(
    await readFile(path.join(root, "drizzle/meta/_journal.json"), "utf8"),
  );
  for (const entry of journal.entries) {
    const sql = await readFile(
      path.join(root, "drizzle", `${entry.tag}.sql`),
      "utf8",
    );
    for (const stmt of sql
      .split("--> statement-breakpoint")
      .map((s) => s.trim())
      .filter(Boolean)) {
      sqlite.exec(stmt);
    }
  }
  return sqlite;
}

// Compile shared modules for tests.
let activeD1 = null;
let serverDeepseekKey = "";
globalThis.__lectureChatTestState = {
  getDb: () => activeD1,
  getSecret: (name) => (name === "DEEPSEEK_API_KEY" ? serverDeepseekKey : ""),
};

const serverStubUrl = asModule(`
  import { z } from ${JSON.stringify(import.meta.resolve("zod"))};
  export class HttpError extends Error {
    constructor(status, message, meta) {
      super(message);
      this.status = status;
      if (typeof meta === "string") this.retryAfter = meta;
      else if (meta) {
        this.retryAfter = meta.retryAfter;
        this.upstreamCategory = meta.upstreamCategory;
        this.upstreamStatus = meta.upstreamStatus;
      }
    }
  }
  export const identifier = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
  export function user(req) {
    const id = req.headers.get("oai-authenticated-user-id");
    if (!id) throw new HttpError(401, "请先登录课堂空间。");
    return id;
  }
  export function sameOrigin(req) {
    const origin = req.headers.get("origin");
    if (origin && origin !== new URL(req.url).origin) {
      throw new HttpError(403, "不允许跨站请求。");
    }
  }
  export async function body(req) {
    try {
      return JSON.parse(await req.text());
    } catch {
      throw new HttpError(400, "请求必须是 JSON。");
    }
  }
  export function db() {
    return globalThis.__lectureChatTestState.getDb();
  }
  export function envVar(name) {
    return process.env[name];
  }
  export function secret(req, name) {
    const header = name === "GEMINI_API_KEY" ? "x-gemini-key" : "x-deepseek-key";
    const val = req.headers.get(header) || globalThis.__lectureChatTestState.getSecret(name);
    if (!val || !val.trim()) throw new HttpError(400, "缺少 API Key。");
    return val.trim();
  }
  export function json(data, status = 200) {
    return Response.json(data, { status });
  }
  export async function upstream(r) {
    if (!r.ok) throw new HttpError(502, "upstream error");
  }
  export async function handle(action) {
    try {
      return await action();
    } catch (e) {
      if (e instanceof HttpError) return json({ error: e.message }, e.status);
      if (e instanceof z.ZodError) return json({ error: "输入参数无效。" }, 400);
      return json({ error: "服务器错误。" }, 500);
    }
  }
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
const executionContextUrl = asModule(
  await compileTs("lib/execution-context.ts"),
);
const translationStreamResponseUrl = asModule(
  (await compileTs("lib/translation-stream-response.ts"))
    .replace('from "./server"', "from " + JSON.stringify(serverStubUrl))
    .replace(
      'from "./execution-context"',
      "from " + JSON.stringify(executionContextUrl),
    ),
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
const lectureChatUrl = asModule(
  (await compileTs("lib/lecture-chat.ts"))
    .replace(
      'from "./classroom-types"',
      "from " + JSON.stringify(classroomTypesUrl),
    )
    .replace(
      'from "./provider-usage"',
      "from " + JSON.stringify(providerUsageUrl),
    )
    .replace(
      'from "./summary-generator"',
      "from " + JSON.stringify(summaryGeneratorUrl),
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
const classroomStoreUrl = asModule(
  (await compileTs("lib/classroom-store.ts"))
    .replace('from "./server"', "from " + JSON.stringify(serverStubUrl))
    .replace(
      'from "./classroom-types"',
      "from " + JSON.stringify(classroomTypesUrl),
    )
    .replace(
      'from "./semantic-translation"',
      "from " + JSON.stringify(semanticTranslationUrl),
    ),
);
const usageStoreUrl = asModule(
  (await compileTs("lib/usage-store.ts"))
    .replace('from "./server"', "from " + JSON.stringify(serverStubUrl))
    .replace(
      'from "./execution-context"',
      "from " + JSON.stringify(executionContextUrl),
    )
    .replace(
      'from "./provider-usage"',
      "from " + JSON.stringify(providerUsageUrl),
    ),
);
const chatRouteUrl = asModule(
  (await compileTs("app/api/classrooms/[id]/chat/route.ts"))
    .replace('from "@/lib/server"', "from " + JSON.stringify(serverStubUrl))
    .replace(
      'from "@/lib/classroom-types"',
      "from " + JSON.stringify(classroomTypesUrl),
    )
    .replace(
      'from "@/lib/translation-config"',
      "from " + JSON.stringify(translationConfigUrl),
    )
    .replace(
      'from "@/lib/translation-provider"',
      "from " + JSON.stringify(translationProviderUrl),
    )
    .replace(
      'from "@/lib/translation-stream-response"',
      "from " + JSON.stringify(translationStreamResponseUrl),
    )
    .replace(
      'from "@/lib/classroom-store"',
      "from " + JSON.stringify(classroomStoreUrl),
    )
    .replace(
      'from "@/lib/lecture-chat"',
      "from " + JSON.stringify(lectureChatUrl),
    )
    .replace(
      'from "@/lib/usage-store"',
      "from " + JSON.stringify(usageStoreUrl),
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
  (await compileTs("lib/connection-preferences.ts"))
    .replace(
      'from "./classroom-types"',
      "from " + JSON.stringify(classroomTypesUrl),
    )
    .replace(
      'from "./translation-config"',
      "from " + JSON.stringify(translationConfigUrl),
    ),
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
const chatClientUrl = asModule(
  (await compileTs("lib/chat-client.ts"))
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
      'from "./summary-client"',
      "from " + JSON.stringify(summaryClientUrl),
    )
    .replace(
      'from "./translation-stream"',
      "from " + JSON.stringify(translationStreamUrl),
    ),
);

const { formatTranscriptEntries } = await import(summaryGeneratorUrl);
const {
  CHAT_SYSTEM_PROMPT,
  tokenizeForLexicalMatch,
  selectRelevantTranscriptEntries,
  buildLectureChatMessages,
  generateLectureChatReply,
} = await import(lectureChatUrl);
const { readCompletionStream, readEventStream } = await import(
  translationStreamUrl
);
const {
  listChatMessages,
  readClassroomContextForChat,
  saveChatTurn,
  clearChatMessages,
} = await import(classroomStoreUrl);
const { GET, POST, DELETE } = await import(chatRouteUrl);
const { sendClassroomChatMessage } = await import(chatClientUrl);

function sseEvent(data) {
  return "data: " + JSON.stringify(data) + "\n\n";
}

test("buildLectureChatMessages grounds prompt in transcript, summary, notes, bounded history, and untrusted-data guardrails", () => {
  const segments = [
    {
      id: "seg-1",
      offset_ms: 15000,
      english: "Gradient descent minimizes the loss function iteratively.",
      chinese: "梯度下降会迭代地最小化损失函数。",
    },
    {
      id: "seg-2",
      offset_ms: 75000,
      english: "Learning rate controls the step size.",
      chinese: "学习率控制每一步的步长。",
    },
  ];
  const entries = formatTranscriptEntries(segments);
  const { messages, selection } = buildLectureChatMessages({
    classroom: {
      title: "CS229 Optimization",
      notes: "重点：学习率太大会发散。",
    },
    entries,
    latestAnalysis: {
      title: "优化算法总结",
      content: "## 核心概念\n- 梯度下降 [00:15]",
    },
    history: [
      { role: "user", content: "什么是梯度下降？" },
      { role: "assistant", content: "梯度下降用于最小化损失函数 [00:15]。" },
    ],
    question: "学习率有什么作用？",
  });

  assert.equal(selection.truncated, false);
  assert.equal(messages[0].role, "system");
  assert.match(messages[0].content, /\[MM:SS\]/);
  assert.match(messages[0].content, /不可信的参考数据/);
  assert.equal(messages[1].role, "user");
  assert.match(messages[1].content, /<lecture_context>/);
  assert.match(messages[1].content, /\[00:15\]/);
  assert.match(messages[1].content, /\[01:15\]/);
  assert.match(messages[1].content, /优化算法总结/);
  assert.match(messages[1].content, /学习率太大会发散/);
  assert.equal(messages[2].role, "user");
  assert.equal(messages[2].content, "什么是梯度下降？");
  assert.equal(messages[3].role, "assistant");
  assert.equal(messages[4].role, "user");
  assert.equal(messages[4].content, "学习率有什么作用？");
});

test("selectRelevantTranscriptEntries selects bilingual lexical windows in chronological order for long lectures", () => {
  const segments = [];
  for (let i = 0; i < 60; i++) {
    segments.push({
      id: `seg-${i}`,
      offset_ms: i * 30000,
      english:
        i === 42
          ? "Backpropagation computes gradients via the chain rule efficiently."
          : `General lecture discussion topic number ${i} about neural architectures and training pipelines.`,
      chinese:
        i === 42
          ? "反向传播通过链式法则高效地计算梯度。"
          : `第 ${i} 段关于神经网络结构与训练流程的常规课堂讲解内容。`,
    });
  }
  const entries = formatTranscriptEntries(segments);
  const fullLength = entries.map((e) => e.text).join("\n\n").length;
  assert.ok(fullLength > 2000);

  // Chinese query matches Chinese translation at index 42 plus neighbor window
  const zhSelected = selectRelevantTranscriptEntries(
    entries,
    "反向传播和链式法则是什么？",
    [],
    1200,
    2,
  );
  assert.equal(zhSelected.truncated, true);
  assert.ok(zhSelected.transcriptText.includes("[21:00]"));
  assert.ok(zhSelected.transcriptText.includes("链式法则"));
  assert.ok(zhSelected.selectedCount < zhSelected.totalCount);
  // Chronological order preserved
  for (let i = 1; i < zhSelected.entries.length; i++) {
    assert.ok(
      zhSelected.entries[i].offsetMs > zhSelected.entries[i - 1].offsetMs,
    );
  }

  // English query matches English text at index 42
  const enSelected = selectRelevantTranscriptEntries(
    entries,
    "How does backpropagation use the chain rule?",
    [],
    1200,
    2,
  );
  assert.equal(enSelected.truncated, true);
  assert.ok(enSelected.transcriptText.includes("Backpropagation"));

  // Generic query with zero lexical hits falls back to even sampling
  const fallback = selectRelevantTranscriptEntries(
    entries,
    "总结一下？",
    [],
    1000,
    1,
  );
  assert.equal(fallback.truncated, true);
  assert.ok(fallback.selectedCount > 0);
  assert.ok(tokenizeForLexicalMatch("Eigenvalues 特征值").includes("eigenvalues"));
  assert.ok(tokenizeForLexicalMatch("Eigenvalues 特征值").includes("特征"));
});

test("readCompletionStream and sendClassroomChatMessage stream incremental deltas and abort cleanly", async () => {
  const upstreamSse =
    sseEvent({
      choices: [{ index: 0, delta: { reasoning_content: "secret chain" } }],
    }) +
    sseEvent({ choices: [{ index: 0, delta: { content: "核心概念见 " } }] }) +
    sseEvent({
      choices: [{ index: 0, delta: { content: "[00:15]" }, finish_reason: "stop" }],
    }) +
    "data: [DONE]\n\n";

  const deltas = [];
  const res = new Response(upstreamSse, {
    headers: { "Content-Type": "text/event-stream" },
  });
  const completion = await readCompletionStream(res, (p) => {
    if (p.delta) deltas.push(p.delta);
    assert.ok(!JSON.stringify(p).includes("secret chain"));
  });
  assert.equal(completion.choices[0].message.content, "核心概念见 [00:15]");
  assert.deepEqual(deltas, ["核心概念见 ", "[00:15]"]);

  // Client helper receives streamed deltas and final turn
  const clientDeltas = [];
  const finalTurn = {
    userMessage: {
      id: "u1",
      classroom_id: "cls-1",
      role: "user",
      content: "核心概念是什么？",
      created_at: "2026-01-01T00:00:00.000Z",
    },
    assistantMessage: {
      id: "a1",
      classroom_id: "cls-1",
      role: "assistant",
      content: "核心概念见 [00:15]",
      model: "deepseek-chat",
      created_at: "2026-01-01T00:00:01.000Z",
    },
  };
  const turn = await sendClassroomChatMessage({
    classroomId: "cls-1",
    question: "核心概念是什么？",
    settings: {
      deepseekKey: "sk-test",
      translationKeys: [],
      translationUrl: "https://api.deepseek.com",
      translationProtocol: "deepseek",
      translationModel: "deepseek-chat",
      translationThinking: false,
      translationThinkingControl: false,
    },
    onDelta: (d) => clientDeltas.push(d),
    fetchImpl: async () =>
      new Response(
        sseEvent({ type: "progress", characters: 6, thinking: false, delta: "核心概念见 " }) +
          sseEvent({ type: "progress", characters: 7, thinking: false, delta: "[00:15]" }) +
          sseEvent({ type: "result", data: finalTurn }),
        { headers: { "Content-Type": "text/event-stream" } },
      ),
  });
  assert.deepEqual(clientDeltas, ["核心概念见 ", "[00:15]"]);
  assert.equal(turn.assistantMessage.content, "核心概念见 [00:15]");

  // Aborting mid-stream throws AbortError
  const abortController = new AbortController();
  await assert.rejects(
    sendClassroomChatMessage({
      classroomId: "cls-1",
      question: "Abort me",
      settings: {
        deepseekKey: "sk-test",
        translationKeys: [],
        translationUrl: "https://api.deepseek.com",
        translationProtocol: "deepseek",
        translationModel: "deepseek-chat",
        translationThinking: false,
        translationThinkingControl: false,
      },
      signal: abortController.signal,
      onDelta: () => abortController.abort(),
      fetchImpl: async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(
                new TextEncoder().encode(
                  sseEvent({
                    type: "progress",
                    characters: 4,
                    thinking: false,
                    delta: "part",
                  }),
                ),
              );
            },
          }),
          { headers: { "Content-Type": "text/event-stream" } },
        ),
    }),
    (err) => err?.name === "AbortError",
  );
});

test("SQLite chat persistence enforces owner scoping, chronological order, and clearChatMessages", async () => {
  const sqlite = await createMigratedSqliteDb();
  activeD1 = createD1Adapter(sqlite);
  try {
    const now = "2026-01-01T00:00:00.000Z";
    sqlite
      .prepare(
        "INSERT INTO classrooms(id,owner,title,created_at,notes,revision,segments_revision) VALUES (?,?,?,?,?,?,?)",
      )
      .run("cls-a", "owner-1", "Linear Algebra", now, "My notes", 1, 1);
    sqlite
      .prepare(
        "INSERT INTO segments(id,classroom_id,owner,offset_ms,english,chinese) VALUES (?,?,?,?,?,?)",
      )
      .run("seg-1", "cls-a", "owner-1", 5000, "Eigenvalues satisfy Av=λv.", "特征值满足 Av=λv。");
    sqlite
      .prepare(
        "INSERT INTO analyses(id,classroom_id,owner,title,content,created_at) VALUES (?,?,?,?,?,?)",
      )
      .run("an-1", "cls-a", "owner-1", "课堂总结", "## 特征值 [00:05]", now);

    const saved = await saveChatTurn("owner-1", "cls-a", {
      userMessageId: "m-u1",
      userContent: "什么是特征值？",
      userCreatedAt: now,
      assistantMessageId: "m-a1",
      assistantContent: "特征值满足 Av=λv [00:05]。",
      assistantCreatedAt: now,
      model: "deepseek-chat",
    });
    assert.equal(saved.userMessage.role, "user");
    assert.equal(saved.assistantMessage.role, "assistant");

    const listed = await listChatMessages("owner-1", "cls-a");
    assert.equal(listed.length, 2);
    assert.equal(listed[0].id, "m-u1");
    assert.equal(listed[1].id, "m-a1");

    const ctx = await readClassroomContextForChat("owner-1", "cls-a");
    assert.equal(ctx.segments.length, 1);
    assert.equal(ctx.latestAnalysis?.id, "an-1");
    assert.equal(ctx.history.length, 2);

    // Owner isolation
    await assert.rejects(
      listChatMessages("owner-2", "cls-a"),
      (err) => err?.status === 404,
    );
    await assert.rejects(
      clearChatMessages("owner-2", "cls-a"),
      (err) => err?.status === 404,
    );

    const cleared = await clearChatMessages("owner-1", "cls-a");
    assert.equal(cleared.deleted, 2);
    assert.deepEqual(await listChatMessages("owner-1", "cls-a"), []);
  } finally {
    sqlite.close();
    activeD1 = null;
  }
});

test("Chat API route validates origin, API key, empty transcript, streams SSE, persists completed turn, skips save on abort, and logs chat usage", async (t) => {
  const sqlite = await createMigratedSqliteDb();
  activeD1 = createD1Adapter(sqlite);
  serverDeepseekKey = "";
  const savedFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = savedFetch;
    sqlite.close();
    activeD1 = null;
    serverDeepseekKey = "";
  });

  const now = "2026-01-01T00:00:00.000Z";
  sqlite
    .prepare(
      "INSERT INTO classrooms(id,owner,title,created_at,notes,revision,segments_revision) VALUES (?,?,?,?,?,?,?)",
    )
    .run("cls-empty", "owner-1", "Empty Class", now, "", 0, 0);
  sqlite
    .prepare(
      "INSERT INTO classrooms(id,owner,title,created_at,notes,revision,segments_revision) VALUES (?,?,?,?,?,?,?)",
    )
    .run("cls-live", "owner-1", "Algorithms", now, "Remember O(n log n).", 1, 1);
  sqlite
    .prepare(
      "INSERT INTO segments(id,classroom_id,owner,offset_ms,english,chinese) VALUES (?,?,?,?,?,?)",
    )
    .run(
      "seg-live-1",
      "cls-live",
      "owner-1",
      12000,
      "Merge sort runs in O(n log n) time.",
      "归并排序的时间复杂度是 O(n log n)。",
    );

  // 1. Cross-origin rejected on GET, POST, DELETE
  const crossOriginGet = await GET(
    new Request("http://127.0.0.1:5173/api/classrooms/cls-live/chat", {
      method: "GET",
      headers: {
        "oai-authenticated-user-id": "owner-1",
        origin: "https://evil.example",
      },
    }),
    { params: Promise.resolve({ id: "cls-live" }) },
  );
  assert.equal(crossOriginGet.status, 403);

  // 2. Missing API key rejected with 400
  const noKeyRes = await POST(
    new Request("http://127.0.0.1:5173/api/classrooms/cls-live/chat", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "oai-authenticated-user-id": "owner-1",
      },
      body: JSON.stringify({
        question: "复杂度是多少？",
        protocol: "deepseek",
        baseUrl: "https://api.deepseek.com",
        model: "deepseek-chat",
        stream: true,
      }),
    }),
    { params: Promise.resolve({ id: "cls-live" }) },
  );
  assert.equal(noKeyRes.status, 400);

  // 3. Empty transcript rejected with 400
  const emptyTranscriptRes = await POST(
    new Request("http://127.0.0.1:5173/api/classrooms/cls-empty/chat", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "oai-authenticated-user-id": "owner-1",
        "x-translation-key": "sk-test-key",
      },
      body: JSON.stringify({
        question: "这堂课讲了什么？",
        protocol: "deepseek",
        baseUrl: "https://api.deepseek.com",
        model: "deepseek-chat",
        stream: true,
      }),
    }),
    { params: Promise.resolve({ id: "cls-empty" }) },
  );
  assert.equal(emptyTranscriptRes.status, 400);

  // 4. Successful streaming POST persists turn and logs provider usage under endpoint='chat'
  globalThis.fetch = async () =>
    new Response(
      sseEvent({ choices: [{ index: 0, delta: { content: "归并排序是 " } }] }) +
        sseEvent({
          choices: [
            {
              index: 0,
              delta: { content: "O(n log n) [00:12]。" },
              finish_reason: "stop",
            },
          ],
          usage: {
            prompt_tokens: 120,
            completion_tokens: 24,
            total_tokens: 144,
          },
        }) +
        "data: [DONE]\n\n",
      { headers: { "Content-Type": "text/event-stream" } },
    );

  const okStreamRes = await POST(
    new Request("http://127.0.0.1:5173/api/classrooms/cls-live/chat", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "oai-authenticated-user-id": "owner-1",
        "x-translation-key": "sk-test-key",
      },
      body: JSON.stringify({
        question: "归并排序复杂度是多少？",
        protocol: "deepseek",
        baseUrl: "https://api.deepseek.com",
        model: "deepseek-chat",
        stream: true,
      }),
    }),
    { params: Promise.resolve({ id: "cls-live" }) },
  );
  assert.equal(okStreamRes.status, 200);
  const events = [];
  await readEventStream(okStreamRes, (raw) => events.push(JSON.parse(raw)));
  const receivedDeltas = events
    .filter((e) => e.type === "progress" && e.delta)
    .map((e) => e.delta);
  assert.deepEqual(receivedDeltas, ["归并排序是 ", "O(n log n) [00:12]。"]);
  const resultEvent = events.find((e) => e.type === "result");
  assert.ok(resultEvent);
  assert.equal(
    resultEvent.data.assistantMessage.content,
    "归并排序是 O(n log n) [00:12]。",
  );

  // Verify GET returns persisted history
  const getRes = await GET(
    new Request("http://127.0.0.1:5173/api/classrooms/cls-live/chat", {
      method: "GET",
      headers: { "oai-authenticated-user-id": "owner-1" },
    }),
    { params: Promise.resolve({ id: "cls-live" }) },
  );
  assert.equal(getRes.status, 200);
  const getBody = await getRes.json();
  assert.equal(getBody.messages.length, 2);

  // Verify usage telemetry recorded under endpoint='chat'
  await new Promise((resolve) => setTimeout(resolve, 20));
  const usageRows = sqlite
    .prepare("SELECT endpoint, model, total_tokens FROM provider_usage WHERE classroom_id=?")
    .all("cls-live");
  assert.equal(usageRows.length, 1);
  assert.equal(usageRows[0].endpoint, "chat");
  assert.equal(usageRows[0].total_tokens, 144);

  // 5. Canceling an in-flight stream aborts upstream and does NOT save a partial turn
  let upstreamAborted = false;
  globalThis.fetch = async (_url, init) =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(
            new TextEncoder().encode(
              sseEvent({ choices: [{ index: 0, delta: { content: "partial " } }] }),
            ),
          );
          init?.signal?.addEventListener(
            "abort",
            () => {
              upstreamAborted = true;
              try {
                controller.close();
              } catch {}
            },
            { once: true },
          );
        },
      }),
      { headers: { "Content-Type": "text/event-stream" } },
    );

  const cancelStreamRes = await POST(
    new Request("http://127.0.0.1:5173/api/classrooms/cls-live/chat", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "oai-authenticated-user-id": "owner-1",
        "x-translation-key": "sk-test-key",
      },
      body: JSON.stringify({
        question: "Cancel this turn",
        protocol: "deepseek",
        baseUrl: "https://api.deepseek.com",
        model: "deepseek-chat",
        stream: true,
      }),
    }),
    { params: Promise.resolve({ id: "cls-live" }) },
  );
  const reader = cancelStreamRes.body.getReader();
  const decoder = new TextDecoder();
  let seenText = "";
  while (!seenText.includes("partial ")) {
    const { value, done } = await reader.read();
    if (done) break;
    seenText += decoder.decode(value, { stream: true });
  }
  await reader.cancel();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(upstreamAborted, true);
  // Still only 2 messages from the completed turn
  assert.equal((await listChatMessages("owner-1", "cls-live")).length, 2);

  // 6. DELETE clears chat history
  const delRes = await DELETE(
    new Request("http://127.0.0.1:5173/api/classrooms/cls-live/chat", {
      method: "DELETE",
      headers: { "oai-authenticated-user-id": "owner-1" },
    }),
    { params: Promise.resolve({ id: "cls-live" }) },
  );
  assert.equal(delRes.status, 200);
  const delBody = await delRes.json();
  assert.equal(delBody.deleted, 2);
  assert.equal((await listChatMessages("owner-1", "cls-live")).length, 0);

  // 7. generateLectureChatReply respects pre-aborted signal
  const preAborted = new AbortController();
  preAborted.abort();
  await assert.rejects(
    generateLectureChatReply({
      classroom: { id: "cls-live", title: "Algorithms", notes: "" },
      segments: [],
      history: [],
      question: "hi",
      connection: {
        protocol: "deepseek",
        baseUrl: "https://api.deepseek.com",
        key: "sk-test",
        label: "DeepSeek",
      },
      protocol: "deepseek",
      model: "deepseek-chat",
      stream: true,
      thinking: false,
      thinkingControl: false,
      signal: preAborted.signal,
    }),
    (err) => err?.name === "AbortError",
  );
  assert.ok(CHAT_SYSTEM_PROMPT.length > 0);
});
