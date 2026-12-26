import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import ts from "typescript";
const compiled = ts.transpileModule(
  await readFile(new URL("../lib/save-queue.ts", import.meta.url), "utf8"),
  { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } },
).outputText;
const { drainSaves, flushSegmentBatch, isSplittableSaveError } = await import(
  "data:text/javascript;base64," + Buffer.from(compiled).toString("base64")
);

test("Post-edit waits for a newer initial draft after joining an older raw-text save", async () => {
  const draft = { chinese: "初译", translation_group: [] };
  const queue = new Map([["a", draft]]);
  let inFlight = true, calls = 0;
  const saved = await drainSaves(
    () => queue,
    async () => {
      calls++;
      if (inFlight) {
        inFlight = false; // Old raw-text response cannot remove the queued draft.
        return true;
      }
      assert.equal(queue.get("a"), draft);
      queue.delete("a");
      return true;
    },
    () => inFlight,
    new Set(["a"]),
  );
  assert.equal(saved, true);
  assert.equal(calls, 2);
  assert.equal(queue.size, 0);
});

test("Draining handles multiple batches and does not drop a draft replaced during saving", async () => {
  const queue = new Map(Array.from({ length: 105 }, (_, i) => [String(i), { version: 1 }]));
  let calls = 0;
  const versions = [];
  const saved = await drainSaves(() => queue, async () => {
    const batch = [...queue].slice(0, 50);
    if (++calls === 1) queue.set("104", { version: 2 });
    for (const [id, value] of batch) {
      versions.push([id, value.version]);
      if (queue.get(id) === value) queue.delete(id);
    }
    return true;
  }, () => false, new Set(["104"]));
  assert.equal(saved, true);
  assert.equal(calls, 3);
  assert.deepEqual(versions.at(-1), ["104", 2]);
});

test("Failed saves retain drafts and stop draining without committing a post-edit", async () => {
  const draft = { chinese: "保留初译" };
  const queue = new Map([["a", draft]]);
  let calls = 0;
  assert.equal(await drainSaves(() => queue, async () => {
    calls++;
    return false;
  }, () => false), false);
  assert.equal(calls, 1);
  assert.equal(queue.get("a"), draft);
});

test("A fresh request without queue progress stops safely; unrelated pending saves do not block a target", async () => {
  const queue = new Map([["other", {}]]);
  let calls = 0;
  const flush = async () => { calls++; return true; };
  assert.equal(await drainSaves(() => queue, flush, () => false, new Set(["saved"])), true);
  assert.equal(calls, 0);
  assert.equal(await drainSaves(() => queue, flush, () => false), false);
  assert.equal(calls, 1);
});

test("flushSegmentBatch reports progressed: false and deferredClassrooms when single-segment onQuarantine returns false on 400/409/413/422", async () => {
  for (const status of [400, 409, 413, 422]) {
    const queue = new Map([
      [
        "s1",
        {
          classroomId: "cls-1",
          segment: {
            id: "s1",
            offset_ms: 1000,
            english: "Bad segment",
            chinese: "",
          },
          version: 1,
          seq: 1,
        },
      ],
    ]);

    const result = await flushSegmentBatch({
      queue,
      postBatch: async () => {
        const err = new Error(`HTTP ${status}`);
        err.status = status;
        throw err;
      },
      onAck: () => {
        throw new Error("should not ack");
      },
      onQuarantine: () => false,
    });

    assert.equal(result.ok, true, `status ${status} should return ok: true`);
    assert.equal(
      result.progressed,
      false,
      `status ${status} must report progressed: false when onQuarantine returns false`,
    );
    assert.equal(
      result.quarantinedCount,
      0,
      `status ${status} must report quarantinedCount: 0 when onQuarantine returns false`,
    );
    assert.deepEqual(result.deferredClassrooms, ["cls-1"]);
    assert.equal(queue.size, 1);
  }

  // Also cover 409 with translation_group whose stripped retry fails with a splittable status
  const groupedQueue = new Map([
    [
      "s2",
      {
        classroomId: "cls-1",
        segment: {
          id: "s2",
          offset_ms: 2000,
          english: "Grouped bad segment",
          chinese: "分组",
          translation_group: ["s2", "s3"],
        },
        version: 1,
        seq: 1,
      },
    ],
  ]);

  let attempts = 0;
  const groupedResult = await flushSegmentBatch({
    queue: groupedQueue,
    postBatch: async () => {
      attempts++;
      const err = new Error(attempts === 1 ? "HTTP 409" : "HTTP 422");
      err.status = attempts === 1 ? 409 : 422;
      throw err;
    },
    onAck: () => {
      throw new Error("should not ack");
    },
    onQuarantine: () => false,
  });

  assert.equal(attempts, 2);
  assert.equal(groupedResult.ok, true);
  assert.equal(groupedResult.progressed, false);
  assert.equal(groupedResult.quarantinedCount, 0);
  assert.deepEqual(groupedResult.deferredClassrooms, ["cls-1"]);

  // drainSaves must terminate without spinning when onQuarantine returns false
  let flushCalls = 0;
  const drained = await drainSaves(
    () => groupedQueue,
    async () => {
      flushCalls++;
      const res = await flushSegmentBatch({
        queue: groupedQueue,
        postBatch: async () => {
          const err = new Error("HTTP 422");
          err.status = 422;
          throw err;
        },
        onAck: () => {},
        onQuarantine: () => false,
      });
      return res.ok && res.progressed;
    },
    () => false,
  );
  assert.equal(drained, false);
  assert.equal(flushCalls, 1);
});

test("isSplittableSaveError matches only splittable 4xx statuses", () => {
  for (const status of [400, 409, 413, 422]) {
    assert.equal(
      isSplittableSaveError(Object.assign(new Error("bad"), { status })),
      true,
      `status ${status} should be splittable`,
    );
  }
  for (const status of [0, 401, 403, 404, 408, 429, 500, 503]) {
    assert.equal(
      isSplittableSaveError(Object.assign(new Error("other"), { status })),
      false,
      `status ${status} should not be splittable`,
    );
  }
  for (const value of [new Error("network"), null, undefined, "422", { status: "422" }]) {
    assert.equal(isSplittableSaveError(value), false);
  }
});
