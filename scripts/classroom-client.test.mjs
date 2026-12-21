import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import ts from "typescript";

const asModule = (code) =>
  "data:text/javascript;base64," + Buffer.from(code).toString("base64");

async function compileTs(relativePath) {
  const source = await readFile(new URL(relativePath, import.meta.url), "utf8");
  return ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ES2022,
    },
  }).outputText;
}

const typesUrl = asModule(await compileTs("../lib/classroom-types.ts"));
const semanticUrl = asModule(await compileTs("../lib/semantic-translation.ts"));
const clientCode = (await compileTs("../lib/classroom-client.ts"))
  .replace('from "./classroom-types"', "from " + JSON.stringify(typesUrl))
  .replace(
    'from "./semantic-translation"',
    "from " + JSON.stringify(semanticUrl),
  );
const { readFullClassroom, ApiError } = await import(asModule(clientCode));

function makeClassroom() {
  return {
    id: "cls-1",
    title: "Algorithms 101",
    notes: "Review notes",
    created_at: "2026-01-01T00:00:00Z",
    revision: 1,
  };
}

function makeSegment(i) {
  return {
    id: `seg-${i}`,
    offset_ms: i * 1000,
    english: `Line ${i}`,
    chinese: `第 ${i} 行`,
  };
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

test("readFullClassroom emits incremental pages and retries transient 5xx and network errors", async () => {
  const origFetch = globalThis.fetch;
  let page1Attempts = 0;
  let page2Attempts = 0;

  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("cursor=0")) {
      return jsonResponse({
        classroom: makeClassroom(),
        analyses: [],
        segments: [makeSegment(0), makeSegment(1)],
        nextCursor: 2,
      });
    }
    if (u.includes("cursor=2")) {
      page1Attempts++;
      if (page1Attempts === 1) {
        return jsonResponse({ error: "Service Unavailable" }, 503);
      }
      return jsonResponse({
        segments: [makeSegment(2), makeSegment(3)],
        nextCursor: 4,
      });
    }
    if (u.includes("cursor=4")) {
      page2Attempts++;
      if (page2Attempts === 1) {
        throw new TypeError("network down");
      }
      return jsonResponse({
        segments: [makeSegment(4)],
        nextCursor: null,
      });
    }
    throw new Error("unexpected url: " + u);
  };

  try {
    const progress = [];
    const result = await readFullClassroom("cls-1", undefined, {
      maxRetries: 2,
      retryBaseDelayMs: 5,
      retryMaxDelayMs: 20,
      onProgress: (partial, info) => {
        progress.push({
          count: partial.segments.length,
          pagesLoaded: info.pagesLoaded,
          complete: info.complete,
        });
      },
    });

    assert.equal(page1Attempts, 2, "expected 1 retry after 503");
    assert.equal(page2Attempts, 2, "expected 1 retry after network failure");
    assert.deepEqual(progress, [
      { count: 2, pagesLoaded: 1, complete: false },
      { count: 4, pagesLoaded: 2, complete: false },
      { count: 5, pagesLoaded: 3, complete: true },
    ]);
    assert.equal(result.segments.length, 5);
    assert.equal(result.nextCursor, null);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("readFullClassroom fails immediately on 4xx and preserves partial progress on unrecoverable error or abort", async () => {
  const origFetch = globalThis.fetch;

  // 1. Non-retryable 401 fails immediately without retries
  let authAttempts = 0;
  globalThis.fetch = async () => {
    authAttempts++;
    return jsonResponse({ error: "请先登录" }, 401);
  };
  try {
    await assert.rejects(
      readFullClassroom("cls-1", undefined, {
        maxRetries: 3,
        retryBaseDelayMs: 5,
      }),
      (err) => err instanceof ApiError && err.status === 401,
    );
    assert.equal(authAttempts, 1, "401 must not be retried");
  } finally {
    globalThis.fetch = origFetch;
  }

  // 2. Unrecoverable 500 on page 2 preserves page 1 progress via onProgress and error.partial
  let page2Attempts = 0;
  globalThis.fetch = async (url) => {
    if (String(url).includes("cursor=0")) {
      return jsonResponse({
        classroom: makeClassroom(),
        analyses: [],
        segments: [makeSegment(0), makeSegment(1)],
        nextCursor: 2,
      });
    }
    page2Attempts++;
    return jsonResponse({ error: "Internal Error" }, 500);
  };
  try {
    const progressSnapshots = [];
    let caught;
    try {
      await readFullClassroom("cls-1", undefined, {
        maxRetries: 2,
        retryBaseDelayMs: 5,
        retryMaxDelayMs: 10,
        onProgress: (partial) => progressSnapshots.push(partial),
      });
    } catch (err) {
      caught = err;
    }
    assert.ok(caught instanceof ApiError);
    assert.equal(caught.status, 500);
    assert.equal(page2Attempts, 3, "initial attempt + 2 retries");
    assert.equal(progressSnapshots.length, 1);
    assert.equal(progressSnapshots[0].segments.length, 2);
    assert.equal(caught.partial?.segments.length, 2);
    assert.equal(caught.partial?.nextCursor, 2);
  } finally {
    globalThis.fetch = origFetch;
  }

  // 3. Abort mid-load preserves partial progress from page 1
  const abort = new AbortController();
  globalThis.fetch = async (url, init) => {
    if (String(url).includes("cursor=0")) {
      return jsonResponse({
        classroom: makeClassroom(),
        analyses: [],
        segments: [makeSegment(0)],
        nextCursor: 1,
      });
    }
    abort.abort();
    if (init?.signal?.aborted) {
      const err = new Error("Aborted");
      err.name = "AbortError";
      throw err;
    }
    return jsonResponse({ segments: [], nextCursor: null });
  };
  try {
    const seen = [];
    let caught;
    try {
      await readFullClassroom("cls-1", abort.signal, {
        maxRetries: 2,
        retryBaseDelayMs: 5,
        onProgress: (partial) => seen.push(partial),
      });
    } catch (err) {
      caught = err;
    }
    assert.equal(caught?.name, "AbortError");
    assert.equal(seen.length, 1);
    assert.equal(seen[0].segments.length, 1);
    assert.equal(caught?.partial?.segments.length, 1);
  } finally {
    globalThis.fetch = origFetch;
  }
});
