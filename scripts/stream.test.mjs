import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import ts from "typescript";
const asModule = (code) =>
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
const streamUrl = asModule(await compile("../lib/translation-stream.ts"));
const { readEventStream, readCompletionStream, readJsonResultStream } =
  await import(streamUrl);
const serverUrl = asModule(
  "export class HttpError extends Error {constructor(status,message,meta){super(message);this.status=status;if(typeof meta==='string')this.retryAfter=meta;else if(meta){this.retryAfter=meta.retryAfter;this.upstreamCategory=meta.upstreamCategory;this.upstreamStatus=meta.upstreamStatus}}}",
);
const { HttpError } = await import(serverUrl);
const executionContextUrl = asModule(
  await compile("../lib/execution-context.ts"),
);
const { translationStreamResponse } = await import(
  asModule(
    (await compile("../lib/translation-stream-response.ts"))
      .replace('from "./server"', "from " + JSON.stringify(serverUrl))
      .replace(
        'from "./execution-context"',
        "from " + JSON.stringify(executionContextUrl),
      ),
  )
);
function packets(text, size = 1) {
  const bytes = new TextEncoder().encode(text);
  let offset = 0;
  return new Response(
    new ReadableStream({
      pull(controller) {
        if (offset >= bytes.length) {
          controller.close();
          return;
        }
        controller.enqueue(bytes.slice(offset, offset + size));
        offset += size;
      },
    }),
    { headers: { "Content-Type": "text/event-stream" } },
  );
}
const event = (data) => "data: " + JSON.stringify(data) + "\r\n\r\n";
test("SSE parser preserves UTF-8, CRLF and multiline data split across packets", async () => {
  const received = [];
  await readEventStream(
    packets(": keepalive\r\ndata: 中文\r\ndata: 第二行\r\n\r\ndata: last"),
    (data) => received.push(data),
  );
  assert.deepEqual(received, ["中文\n第二行", "last"]);
});
test("Streamed completion separates thinking progress from final text and requires a finish marker", async () => {
  const raw =
    event({
      choices: [
        { index: 0, delta: { reasoning_content: "private reasoning" } },
      ],
    }) +
    event({ choices: [{ index: 0, delta: { content: "译" } }] }) +
    event({
      choices: [{ index: 0, delta: { content: "文" }, finish_reason: "stop" }],
    }) +
    "data: [DONE]\n\n";
  const progress = [];
  const result = await readCompletionStream(packets(raw, 3), (p) =>
    progress.push(p),
  );
  assert.equal(result.choices[0].message.content, "译文");
  assert.ok(progress.some((p) => p.thinking));
  assert.ok(
    progress.every((p) => !JSON.stringify(p).includes("private reasoning")),
  );
  await assert.rejects(
    readCompletionStream(
      packets(event({ choices: [{ delta: { content: "partial" } }] })),
    ),
    /提前结束/,
  );
  await assert.rejects(
    readCompletionStream(packets(event({ error: { message: "failed" } }))),
    /错误/,
  );
});
test("Application stream delivers progress before a validated final result and preserves retry status", async () => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const received = [];
  const response = translationStreamResponse(async (emit) => {
    emit({ type: "progress", characters: 2, thinking: false });
    await gate;
    return { groups: [{ ids: ["a"], translation: "译文" }] };
  });
  const reading = readEventStream(response, (data) => {
    received.push(JSON.parse(data));
    if (received.length === 1) release();
  });
  await reading;
  assert.equal(received[0].type, "progress");
  assert.equal(received[1].type, "result");
  const error = [];
  await readEventStream(
    translationStreamResponse(async () => {
      throw new HttpError(429, "limited");
    }),
    (raw) => error.push(JSON.parse(raw)),
  );
  assert.equal(error[0].status, 429);
  assert.equal(error[0].type, "error");
});
test("Canceling an application stream aborts its upstream operation", async () => {
  let signal;
  const response = translationStreamResponse(async (_, abort) => {
    signal = abort;
    await new Promise((resolve) =>
      abort.addEventListener("abort", resolve, { once: true }),
    );
    return {};
  });
  const reader = response.body.getReader();
  await reader.cancel();
  assert.equal(signal.aborted, true);
});

const classroomTypesUrl = asModule(await compile("../lib/classroom-types.ts"));
const classroomPollingUrl = asModule(
  await compile("../lib/classroom-polling.ts"),
);
const semanticTranslationUrl = asModule(
  await compile("../lib/semantic-translation.ts"),
);
const abortableSleepUrl = asModule(await compile("../lib/abortable-sleep.ts"));
const classroomClientUrl = asModule(
  (await compile("../lib/classroom-client.ts"))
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
const { ApiError, api } = await import(classroomClientUrl);
const streamingClientUrl = asModule(
  (await compile("../lib/streaming-client.ts"))
    .replace(
      'from "./classroom-client"',
      "from " + JSON.stringify(classroomClientUrl),
    )
    .replace(
      'from "./translation-stream"',
      "from " + JSON.stringify(streamUrl),
    ),
);
const { executeSseJsonRequest } = await import(streamingClientUrl);
const { translationApi } = await import(
  asModule(
    (await compile("../lib/translation-client.ts"))
      .replace(
        'from "./classroom-client"',
        "from " + JSON.stringify(classroomClientUrl),
      )
      .replace(
        'from "./streaming-client"',
        "from " + JSON.stringify(streamingClientUrl),
      )
      .replace(
        'from "./translation-stream"',
        "from " + JSON.stringify(streamUrl),
      ),
  )
);

function withMockLocation(t, mockLocation) {
  const savedLocation = globalThis.location;
  t.after(() => {
    if (savedLocation === undefined) {
      delete globalThis.location;
    } else {
      globalThis.location = savedLocation;
    }
  });
  if (mockLocation === undefined) {
    delete globalThis.location;
  } else {
    globalThis.location = mockLocation;
  }
}

test("Browser stream client delivers the final result, rejects interrupted streams, and preserves key-failover status", async (t) => {
  const savedFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = savedFetch;
  });
  const progress = [];
  const final = { groups: [{ ids: ["a"], translation: "译文" }] };
  globalThis.fetch = async () =>
    packets(
      event({ type: "progress", characters: 2, thinking: false }) +
        event({ type: "result", data: final }),
    );
  assert.deepEqual(
    await translationApi("/translate", {}, true, (p) => progress.push(p)),
    final,
  );
  assert.equal(progress.length, 1);
  globalThis.fetch = async () => Response.json({ normal: true });
  assert.deepEqual(await translationApi("/translate", {}, false, () => {}), {
    normal: true,
  });
  globalThis.fetch = async () =>
    packets(event({ type: "progress", characters: 2, thinking: false }));
  await assert.rejects(
    translationApi("/translate", {}, true, () => {}),
    (e) => e instanceof ApiError && e.status === 502,
  );
  globalThis.fetch = async () =>
    packets(event({ type: "error", status: 429, error: "limited" }));
  await assert.rejects(
    translationApi("/translate", {}, true, () => {}),
    (e) => e instanceof ApiError && e.status === 429,
  );
  globalThis.fetch = async () =>
    Response.json({ error: "sign in" }, { status: 401 });
  await assert.rejects(
    translationApi("/translate", {}, true, () => {}),
    (e) => e instanceof ApiError && e.status === 401,
  );
});

test("Browser stream client parses valid upstream error metadata and drops invalid values for HTTP and SSE errors", async (t) => {
  const savedFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = savedFetch;
  });

  // HTTP non-OK response with valid metadata and Retry-After header
  globalThis.fetch = async () =>
    new Response(
      JSON.stringify({
        error: "upstream rate limited",
        upstreamCategory: "rate_limit",
        upstreamStatus: 429,
      }),
      {
        status: 429,
        headers: {
          "Content-Type": "application/json",
          "Retry-After": "12",
        },
      },
    );
  await assert.rejects(
    translationApi("/api/translate", {}, true, () => {}),
    (e) =>
      e instanceof ApiError &&
      e.status === 429 &&
      e.message === "upstream rate limited" &&
      e.retryAfter === "12" &&
      e.upstreamCategory === "rate_limit" &&
      e.upstreamStatus === 429,
  );

  // HTTP non-OK response with invalid metadata values
  globalThis.fetch = async () =>
    Response.json(
      {
        error: "bad metadata",
        upstreamCategory: "unknown_category",
        upstreamStatus: 600,
      },
      { status: 503 },
    );
  await assert.rejects(
    translationApi("/api/translate", {}, true, () => {}),
    (e) =>
      e instanceof ApiError &&
      e.status === 503 &&
      e.upstreamCategory === undefined &&
      e.upstreamStatus === undefined,
  );

  // SSE error event with valid metadata
  globalThis.fetch = async () =>
    packets(
      event({
        type: "error",
        status: 503,
        error: "transient failure",
        retryAfter: "5",
        upstreamCategory: "transient",
        upstreamStatus: 502,
      }),
    );
  await assert.rejects(
    translationApi("/api/translate", {}, true, () => {}),
    (e) =>
      e instanceof ApiError &&
      e.status === 503 &&
      e.retryAfter === "5" &&
      e.upstreamCategory === "transient" &&
      e.upstreamStatus === 502,
  );

  // SSE error event with invalid metadata
  globalThis.fetch = async () =>
    packets(
      event({
        type: "error",
        status: 500,
        error: "bad sse metadata",
        upstreamCategory: "bogus",
        upstreamStatus: 99,
      }),
    );
  await assert.rejects(
    translationApi("/api/translate", {}, true, () => {}),
    (e) =>
      e instanceof ApiError &&
      e.status === 500 &&
      e.upstreamCategory === undefined &&
      e.upstreamStatus === undefined,
  );
});

test("Browser stream client refreshes local session on 401 and skips reauth for non-local origins, protocol-relative paths, and failed refreshes", async (t) => {
  const savedFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = savedFetch;
  });

  // 1. Local origin + same-origin path -> refreshes session once and retries
  withMockLocation(t, { protocol: "http:", hostname: "127.0.0.1" });
  const final = { groups: [{ ids: ["a"], translation: "译文" }] };
  let translateCalls = 0;
  let reauthCalls = 0;
  globalThis.fetch = async (url) => {
    if (String(url) === "/signin-with-chatgpt?return_to=%2F") {
      reauthCalls++;
      return new Response(null, { status: 302 });
    }
    translateCalls++;
    if (translateCalls === 1) {
      return Response.json({ error: "sign in" }, { status: 401 });
    }
    return packets(event({ type: "result", data: final }));
  };
  assert.deepEqual(
    await translationApi("/api/translate", {}, true, () => {}),
    final,
  );
  assert.equal(reauthCalls, 1);
  assert.equal(translateCalls, 2);

  // 2. Failed refresh (500 or network error) -> does not retry performFetch()
  translateCalls = 0;
  reauthCalls = 0;
  globalThis.fetch = async (url) => {
    if (String(url) === "/signin-with-chatgpt?return_to=%2F") {
      reauthCalls++;
      return new Response(null, { status: 500 });
    }
    translateCalls++;
    return Response.json({ error: "sign in" }, { status: 401 });
  };
  await assert.rejects(
    translationApi("/api/translate", {}, true, () => {}),
    (e) => e instanceof ApiError && e.status === 401,
  );
  assert.equal(reauthCalls, 1);
  assert.equal(translateCalls, 1);

  translateCalls = 0;
  reauthCalls = 0;
  globalThis.fetch = async (url) => {
    if (String(url) === "/signin-with-chatgpt?return_to=%2F") {
      reauthCalls++;
      throw new DOMException("timed out", "TimeoutError");
    }
    translateCalls++;
    return Response.json({ error: "sign in" }, { status: 401 });
  };
  await assert.rejects(
    translationApi("/api/translate", {}, true, () => {}),
    (e) => e instanceof ApiError && e.status === 401,
  );
  assert.equal(reauthCalls, 1);
  assert.equal(translateCalls, 1);

  // 3. Protocol-relative path -> skips reauth and returns 401 directly
  translateCalls = 0;
  reauthCalls = 0;
  globalThis.fetch = async (url) => {
    if (String(url) === "/signin-with-chatgpt?return_to=%2F") {
      reauthCalls++;
      return new Response(null, { status: 200 });
    }
    translateCalls++;
    return Response.json({ error: "sign in" }, { status: 401 });
  };
  await assert.rejects(
    translationApi("//evil.example/translate", {}, true, () => {}),
    (e) => e instanceof ApiError && e.status === 401,
  );
  assert.equal(reauthCalls, 0);
  assert.equal(translateCalls, 1);

  // 4. Non-local origin -> skips reauth and returns 401 directly
  globalThis.location = { protocol: "https:", hostname: "lectureflow.example" };
  translateCalls = 0;
  reauthCalls = 0;
  await assert.rejects(
    translationApi("/api/translate", {}, true, () => {}),
    (e) => e instanceof ApiError && e.status === 401,
  );
  assert.equal(reauthCalls, 0);
  assert.equal(translateCalls, 1);
});

test("Concurrent 401 responses across api() and translationApi() share single-flight local session refresh", async (t) => {
  const savedFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = savedFetch;
  });
  withMockLocation(t, { protocol: "http:", hostname: "localhost" });

  let reauthCalls = 0;
  let releaseReauth;
  const reauthGate = new Promise((resolve) => {
    releaseReauth = resolve;
  });
  const callCounts = { api: 0, stream: 0 };
  const streamResult = { groups: [{ ids: ["b"], translation: "共享登录" }] };

  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u === "/signin-with-chatgpt?return_to=%2F") {
      reauthCalls++;
      await reauthGate;
      return new Response(null, { status: 200 });
    }
    if (u === "/api/classrooms") {
      callCounts.api++;
      if (callCounts.api === 1) {
        return Response.json({ error: "sign in" }, { status: 401 });
      }
      return Response.json({ ok: true });
    }
    if (u === "/api/translate") {
      callCounts.stream++;
      if (callCounts.stream === 1) {
        return Response.json({ error: "sign in" }, { status: 401 });
      }
      return packets(event({ type: "result", data: streamResult }));
    }
    throw new Error("unexpected url: " + u);
  };

  const apiPromise = api("/api/classrooms");
  const streamPromise = translationApi("/api/translate", {}, true, () => {});

  // Let both initial 401s resolve and enter refreshLocalSession()
  for (let i = 0; i < 10 && reauthCalls === 0; i++) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(
    reauthCalls,
    1,
    "expected a single shared /signin-with-chatgpt refresh request",
  );

  releaseReauth();
  const [apiRes, streamRes] = await Promise.all([apiPromise, streamPromise]);
  assert.deepEqual(apiRes, { ok: true });
  assert.deepEqual(streamRes, streamResult);
  assert.equal(reauthCalls, 1);
  assert.equal(callCounts.api, 2);
  assert.equal(callCounts.stream, 2);
});

test("translationApi forwards timeoutMs in non-streaming mode and strips/applies timeoutMs in streaming mode", async (t) => {
  const savedFetch = globalThis.fetch;
  const savedTimeout = AbortSignal.timeout;
  t.after(() => {
    globalThis.fetch = savedFetch;
    AbortSignal.timeout = savedTimeout;
  });

  const seenTimeouts = [];
  const seenInits = [];
  AbortSignal.timeout = (ms) => {
    seenTimeouts.push(ms);
    return savedTimeout.call(AbortSignal, ms);
  };
  globalThis.fetch = async (_url, init) => {
    seenInits.push(init);
    if (init.headers["x-mode"] === "stream") {
      return packets(event({ type: "result", data: { ok: "stream" } }));
    }
    return Response.json({ ok: "json" });
  };

  assert.deepEqual(
    await translationApi(
      "/api/translate",
      { method: "POST", timeoutMs: 180000, headers: { "x-mode": "json" } },
      false,
      () => {},
    ),
    { ok: "json" },
  );
  assert.deepEqual(
    await translationApi(
      "/api/translate",
      { method: "POST", timeoutMs: 45000, headers: { "x-mode": "stream" } },
      true,
      () => {},
    ),
    { ok: "stream" },
  );
  assert.deepEqual(
    await translationApi(
      "/api/translate",
      { method: "POST", timeoutMs: 0, headers: { "x-mode": "stream" } },
      true,
      () => {},
    ),
    { ok: "stream" },
  );

  assert.deepEqual(seenTimeouts, [180000, 45000, 180000]);
  for (const init of seenInits) {
    assert.equal(
      Object.prototype.hasOwnProperty.call(init, "timeoutMs"),
      false,
      "timeoutMs must not leak to fetch()",
    );
  }
});

test("translationApi streaming preserves caller cancellation as non-retryable without key rotation or cooldown, separately from budget expiry", async (t) => {
  const savedFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = savedFetch;
  });

  const retryAfterUrl = asModule(await compile("../lib/retry-after.ts"));
  const { TranslationKeyPool } = await import(
    asModule(
      (await compile("../lib/translation-key-pool.ts")).replace(
        'from "./retry-after"',
        "from " + JSON.stringify(retryAfterUrl),
      ),
    )
  );

  const waitForAbort = (signal) =>
    new Promise((_resolve, reject) => {
      if (signal.aborted) {
        reject(signal.reason);
        return;
      }
      const keepAlive = setTimeout(() => {}, 5000);
      signal.addEventListener(
        "abort",
        () => {
          clearTimeout(keepAlive);
          reject(signal.reason);
        },
        { once: true },
      );
    });

  // Verify neither key "a" nor "b" is on cooldown by leasing both concurrently with maxWaitMs: 0.
  const assertBothKeysImmediatelyAvailable = async (pool) => {
    assert.equal(pool.nextAvailableAt(), 0);
    let releaseFirst;
    const firstHeld = new Promise((resolve) => {
      releaseFirst = resolve;
    });
    let firstEntered;
    const waitFirstEntered = new Promise((resolve) => {
      firstEntered = resolve;
    });
    const leased = [];
    const first = pool.run(async (key) => {
      leased.push(key);
      firstEntered();
      await firstHeld;
      return key;
    });
    await waitFirstEntered;
    const second = await pool.run(async (key) => {
      leased.push(key);
      return key;
    });
    releaseFirst();
    const firstKey = await first;
    assert.deepEqual([firstKey, second].sort(), ["a", "b"]);
    assert.deepEqual(leased.slice().sort(), ["a", "b"]);
  };

  // 1. Pre-cancelled caller signal before fetch: throws AbortError, does not call fetch, no key rotation, no cooldown.
  const preCancelPool = new TranslationKeyPool(["a", "b"], 2, 30_000, {
    initialCooldownMs: 2_000,
    maxWaitMs: 0,
    backoffBaseMs: 0,
    backoffMaxMs: 0,
  });
  try {
    const preCancelled = new AbortController();
    preCancelled.abort();
    const seenKeys = [];
    let fetchCalls = 0;
    globalThis.fetch = async () => {
      fetchCalls++;
      return packets(event({ type: "result", data: { ok: true } }));
    };

    await assert.rejects(
      () =>
        preCancelPool.run((key) => {
          seenKeys.push(key);
          return translationApi(
            "/api/translate",
            {
              method: "POST",
              headers: { "x-translation-key": key },
              signal: preCancelled.signal,
            },
            true,
            () => {},
          );
        }),
      (err) => !(err instanceof ApiError) && err?.name === "AbortError",
    );
    assert.equal(fetchCalls, 0);
    assert.deepEqual(seenKeys, ["a"]);
    await assertBothKeysImmediatelyAvailable(preCancelPool);
  } finally {
    preCancelPool.dispose();
  }

  // 2. Caller cancellation during SSE body reading: throws AbortError, no key rotation, no cooldown.
  const bodyCancelPool = new TranslationKeyPool(["a", "b"], 2, 30_000, {
    initialCooldownMs: 2_000,
    maxWaitMs: 0,
    backoffBaseMs: 0,
    backoffMaxMs: 0,
  });
  try {
    const bodyController = new AbortController();
    const seenKeys = [];
    let progressCount = 0;
    globalThis.fetch = async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(
              new TextEncoder().encode(
                event({ type: "progress", characters: 4, thinking: false }),
              ),
            );
          },
        }),
        { headers: { "Content-Type": "text/event-stream" } },
      );

    await assert.rejects(
      () =>
        bodyCancelPool.run((key) => {
          seenKeys.push(key);
          return translationApi(
            "/api/translate",
            {
              method: "POST",
              headers: { "x-translation-key": key },
              signal: bodyController.signal,
              timeoutMs: 5_000,
            },
            true,
            () => {
              progressCount++;
              bodyController.abort();
            },
          );
        }),
      (err) => !(err instanceof ApiError) && err?.name === "AbortError",
    );
    assert.equal(progressCount, 1);
    assert.deepEqual(seenKeys, ["a"]);
    await assertBothKeysImmediatelyAvailable(bodyCancelPool);
  } finally {
    bodyCancelPool.dispose();
  }

  // 3. Single chunk containing progress, progress, error(status=429) aborted in first progress callback:
  //    delivers only 1 progress notification, throws AbortError, no retry, and no key cooldown.
  const multiEventCancelPool = new TranslationKeyPool(["a", "b"], 2, 30_000, {
    initialCooldownMs: 2_000,
    maxWaitMs: 0,
    backoffBaseMs: 0,
    backoffMaxMs: 0,
  });
  try {
    const multiEventController = new AbortController();
    const seenKeys = [];
    let fetchCalls = 0;
    let progressCount = 0;
    const singleChunkPayload =
      event({ type: "progress", characters: 4, thinking: false }) +
      event({ type: "progress", characters: 8, thinking: false }) +
      event({ type: "error", status: 429, error: "rate limited" });
    globalThis.fetch = async () => {
      fetchCalls++;
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(singleChunkPayload));
            controller.close();
          },
        }),
        { headers: { "Content-Type": "text/event-stream" } },
      );
    };

    await assert.rejects(
      () =>
        multiEventCancelPool.run((key) => {
          seenKeys.push(key);
          return translationApi(
            "/api/translate",
            {
              method: "POST",
              headers: { "x-translation-key": key },
              signal: multiEventController.signal,
              timeoutMs: 5_000,
            },
            true,
            () => {
              progressCount++;
              multiEventController.abort();
            },
          );
        }),
      (err) => !(err instanceof ApiError) && err?.name === "AbortError",
    );
    assert.equal(progressCount, 1);
    assert.equal(fetchCalls, 1);
    assert.deepEqual(seenKeys, ["a"]);
    await assertBothKeysImmediatelyAvailable(multiEventCancelPool);
  } finally {
    multiEventCancelPool.dispose();
  }

  // 4. Caller abort takes priority over ApiError in the streaming catch block.
  const abortOverApiErrorPool = new TranslationKeyPool(["a", "b"], 2, 30_000, {
    initialCooldownMs: 2_000,
    maxWaitMs: 0,
    backoffBaseMs: 0,
    backoffMaxMs: 0,
  });
  try {
    const controller = new AbortController();
    const seenKeys = [];
    let fetchCalls = 0;
    let progressCount = 0;
    globalThis.fetch = async () => {
      fetchCalls++;
      return packets(
        event({ type: "progress", characters: 4, thinking: false }),
        256,
      );
    };

    await assert.rejects(
      () =>
        abortOverApiErrorPool.run((key) => {
          seenKeys.push(key);
          return translationApi(
            "/api/translate",
            {
              method: "POST",
              headers: { "x-translation-key": key },
              signal: controller.signal,
              timeoutMs: 5_000,
            },
            true,
            () => {
              progressCount++;
              controller.abort();
              throw new ApiError(429, "rate limited");
            },
          );
        }),
      (err) => !(err instanceof ApiError) && err?.name === "AbortError",
    );
    assert.equal(progressCount, 1);
    assert.equal(fetchCalls, 1);
    assert.deepEqual(seenKeys, ["a"]);
    await assertBothKeysImmediatelyAvailable(abortOverApiErrorPool);
  } finally {
    abortOverApiErrorPool.dispose();
  }

  // 5. Budget expiry (timeoutMs) during fetch: throws retryable ApiError(0) and fails over to backup key.
  const fetchTimeoutPool = new TranslationKeyPool(["a", "b"], 2, 30_000, {
    initialCooldownMs: 2_000,
    backoffBaseMs: 0,
    backoffMaxMs: 0,
  });
  try {
    const seenKeys = [];
    globalThis.fetch = async (_url, init) => {
      const key = init.headers["x-translation-key"];
      seenKeys.push(key);
      if (key === "a") {
        return waitForAbort(init.signal);
      }
      return packets(event({ type: "result", data: { recovered: "fetch" } }));
    };

    const res = await fetchTimeoutPool.run((key) =>
      translationApi(
        "/api/translate",
        {
          method: "POST",
          headers: { "x-translation-key": key },
          timeoutMs: 25,
        },
        true,
        () => {},
      ),
    );
    assert.deepEqual(res, { recovered: "fetch" });
    assert.deepEqual(seenKeys, ["a", "b"]);
  } finally {
    fetchTimeoutPool.dispose();
  }

  // 6. Budget expiry (timeoutMs) during SSE body reading: throws retryable ApiError(0) and fails over to backup key.
  const bodyTimeoutPool = new TranslationKeyPool(["a", "b"], 2, 30_000, {
    initialCooldownMs: 2_000,
    backoffBaseMs: 0,
    backoffMaxMs: 0,
  });
  try {
    const seenKeys = [];
    globalThis.fetch = async (_url, init) => {
      const key = init.headers["x-translation-key"];
      seenKeys.push(key);
      if (key === "a") {
        // Keep the event loop alive while waiting for AbortSignal.timeout(25) to fire.
        const keepAlive = setTimeout(() => {}, 5000);
        init.signal.addEventListener("abort", () => clearTimeout(keepAlive), {
          once: true,
        });
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(
                new TextEncoder().encode(
                  event({ type: "progress", characters: 2, thinking: true }),
                ),
              );
            },
          }),
          { headers: { "Content-Type": "text/event-stream" } },
        );
      }
      return packets(event({ type: "result", data: { recovered: "body" } }));
    };

    const res = await bodyTimeoutPool.run((key) =>
      translationApi(
        "/api/translate",
        {
          method: "POST",
          headers: { "x-translation-key": key },
          timeoutMs: 25,
        },
        true,
        () => {},
      ),
    );
    assert.deepEqual(res, { recovered: "body" });
    assert.deepEqual(seenKeys, ["a", "b"]);
  } finally {
    bodyTimeoutPool.dispose();
  }
});

test("translationApi propagates ApiError.code on HTTP and SSE errors and readJsonResultStream validates progress frames", async (t) => {
  const savedFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = savedFetch;
  });

  // HTTP non-OK error propagates trimmed ApiError.code
  globalThis.fetch = async () =>
    Response.json(
      {
        error: "session expired",
        code: " LOCAL_SESSION_EXPIRED ",
        upstreamCategory: "permanent",
        upstreamStatus: 401,
      },
      { status: 401 },
    );
  await assert.rejects(
    translationApi("/api/translate", {}, true, () => {}),
    (e) =>
      e instanceof ApiError &&
      e.status === 401 &&
      e.code === "LOCAL_SESSION_EXPIRED" &&
      e.upstreamCategory === "permanent" &&
      e.upstreamStatus === 401,
  );

  // HTTP non-OK error drops blank or non-string code
  globalThis.fetch = async () =>
    Response.json({ error: "bad", code: "   " }, { status: 400 });
  await assert.rejects(
    translationApi("/api/translate", {}, true, () => {}),
    (e) => e instanceof ApiError && e.status === 400 && e.code === undefined,
  );

  // SSE error event propagates ApiError.code
  globalThis.fetch = async () =>
    packets(
      event({
        type: "error",
        status: 401,
        error: "auth required",
        code: "SESSION_EXPIRED",
        retryAfter: "3",
        upstreamCategory: "permanent",
        upstreamStatus: 401,
      }),
    );
  await assert.rejects(
    translationApi("/api/translate", {}, true, () => {}),
    (e) =>
      e instanceof ApiError &&
      e.status === 401 &&
      e.code === "SESSION_EXPIRED" &&
      e.retryAfter === "3" &&
      e.upstreamCategory === "permanent" &&
      e.upstreamStatus === 401,
  );

  // readJsonResultStream normalizes valid progress frames and ignores invalid ones
  const progressEvents = [];
  const res = await readJsonResultStream(
    packets(
      event({ type: "progress", characters: -5, thinking: false }) +
        event({ type: "progress", characters: "bad", thinking: true }) +
        event({
          type: "progress",
          characters: 12,
          thinking: 1,
          stage: "chunk",
          chunkIndex: 2,
          chunkTotal: 5,
        }) +
        event({
          type: "progress",
          characters: 20,
          thinking: false,
          stage: "unknown_stage",
          chunkIndex: "bad",
        }) +
        event({ type: "result", data: { done: true } }),
    ),
    {
      onProgress: (ev) => progressEvents.push(ev),
      onError: (ev) => {
        throw new Error(String(ev.error));
      },
    },
  );
  assert.deepEqual(res, { done: true });
  assert.deepEqual(progressEvents, [
    {
      type: "progress",
      characters: 12,
      thinking: true,
      stage: "chunk",
      chunkIndex: 2,
      chunkTotal: 5,
    },
    {
      type: "progress",
      characters: 20,
      thinking: false,
    },
  ]);

  // executeSseJsonRequest JSON fallback throws 502 instead of returning null
  // when response.json() fails or resolves to null even if parseResult is omitted.
  for (const body of ["not-valid-json", "null"]) {
    await assert.rejects(
      executeSseJsonRequest({
        path: "/api/fallback",
        request: {
          method: "POST",
          fetchImpl: async () =>
            new Response(body, {
              status: 200,
              headers: { "Content-Type": "application/json" },
            }),
        },
        jsonFallbackErrorMessage: "fallback invalid json",
        streamErrorMessage: "stream err",
        streamInterruptedMessage: "stream interrupted",
        streamEndedEarlyMessage: "stream ended early",
      }),
      (e) =>
        e instanceof ApiError &&
        e.status === 502 &&
        e.message === "fallback invalid json",
    );
  }
});

