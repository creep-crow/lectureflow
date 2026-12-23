import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import ts from "typescript";
async function moduleAt(path) {
  const source = await readFile(new URL(path, import.meta.url), "utf8");
  const code = ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ES2022,
    },
  }).outputText;
  return import(
    "data:text/javascript;base64," + Buffer.from(code).toString("base64")
  );
}
const { TranslationKeyPool } = await moduleAt("../lib/translation-key-pool.ts");
const {
  readConnectionSettings,
  saveConnectionSettings,
  clearConnectionSettings,
  translationKeys,
  missingConnectionKeys,
  applyTranslationPreset,
  applyTranslationProtocol,
} = await moduleAt("../lib/connection-preferences.ts");
const defaults = {
  geminiKey: "",
  deepseekKey: "",
  translationKeys: [],
  translationConcurrency: 2,
  translationStream: false,
  translationThinking: false,
  translationThinkingControl: false,
  translationUrl: "https://api.deepseek.com",
  translationProtocol: "deepseek",
  liveModel: "live",
  translationModel: "text",
  deviceId: "",
  mode: "live",
  chunkModel: "chunks",
};
function storage() {
  const values = new Map();
  return {
    getItem: (k) => values.get(k) || null,
    setItem: (k, v) => values.set(k, v),
    removeItem: (k) => values.delete(k),
  };
}
const delay = () => new Promise((resolve) => setTimeout(resolve, 2));

test("Browser preferences survive a fresh read, preserve OpenAI endpoint, and can clear all secrets", () => {
  const local = storage();
  const saved = {
    ...defaults,
    geminiKey: "gemini-test",
    deepseekKey: "first-test",
    translationKeys: ["second-test"],
    translationConcurrency: 4,
    translationProtocol: "openai",
    translationUrl: "https://relay.example.com/v1/chat/completions",
  };
  saveConnectionSettings(local, saved);
  assert.deepEqual(readConnectionSettings(local, defaults), saved);
  assert.deepEqual(
    translationKeys({
      ...saved,
      translationKeys: ["first-test", " second-test ", ""],
    }),
    ["first-test", "second-test"],
  );
  clearConnectionSettings(local);
  assert.deepEqual(readConnectionSettings(local, defaults), defaults);
});
test("Malformed stored preferences cannot add unknown fields, invalid protocols or unbounded concurrency", () => {
  const local = storage();
  saveConnectionSettings(local, {
    ...defaults,
    translationProtocol: "bad",
    mode: "bad",
    translationConcurrency: 999,
    translationKeys: [1, "ok", "bad\nkey"],
    unknown: "ignored",
  });
  const loaded = readConnectionSettings(local, defaults);
  assert.equal(loaded.translationProtocol, "deepseek");
  assert.equal(loaded.mode, "live");
  assert.equal(loaded.translationConcurrency, 2);
  assert.equal(loaded.unknown, undefined);
  assert.deepEqual(loaded.translationKeys, ["ok"]);
  const broken = { ...local, getItem: () => "{not-json" };
  assert.deepEqual(readConnectionSettings(broken, defaults), defaults);
  assert.throws(() =>
    saveConnectionSettings(
      {
        setItem() {
          throw new Error("blocked");
        },
      },
      defaults,
    ),
  );
});
test("Pasted newline, comma and Chinese comma keys survive refresh and are deduplicated before headers", () => {
  const local = storage();
  const settings = {
    ...defaults,
    deepseekKey: " first-key, second-key\r\nthird-key，first-key\n",
    translationKeys: [],
    translationStream: true,
    translationThinking: true,
    translationThinkingControl: true,
  };
  saveConnectionSettings(local, settings);
  const loaded = readConnectionSettings(local, defaults);
  assert.equal(loaded.deepseekKey, settings.deepseekKey);
  assert.equal(loaded.translationStream, true);
  assert.equal(loaded.translationThinking, true);
  assert.deepEqual(translationKeys(loaded), [
    "first-key",
    "second-key",
    "third-key",
  ]);
  assert.ok(translationKeys(loaded).every((k) => !/[\r\n,，]/.test(k)));
});
test("Idle keys rotate evenly and duplicate keys do not increase concurrency", async () => {
  const pool = new TranslationKeyPool(["a", "b", "c", "a"], 6);
  assert.equal(pool.concurrency, 3);
  const seen = [];
  for (let i = 0; i < 9; i++)
    await pool.run(async (key) => {
      seen.push(key);
    });
  for (const key of ["a", "b", "c"])
    assert.equal(seen.filter((k) => k === key).length, 3);
  assert.equal(new TranslationKeyPool(["same", "same"], 6).concurrency, 1);
  assert.equal(await new TranslationKeyPool([], 6).run(async (key) => key), "");
});
test("Queued jobs respect the configured global limit and never share an active key", async () => {
  const pool = new TranslationKeyPool(["a", "b", "c"], 2);
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const active = new Set();
  let peak = 0;
  let started = 0;
  const jobs = Array.from({ length: 6 }, () =>
    pool.run(async (key) => {
      assert.ok(!active.has(key));
      active.add(key);
      started++;
      peak = Math.max(peak, active.size);
      await gate;
      await delay();
      active.delete(key);
      return key;
    }),
  );
  await delay();
  assert.equal(started, 2);
  release();
  await Promise.all(jobs);
  assert.equal(peak, 2);
  assert.equal(started, 6);
});
test("Rate-limit failure switches keys, cools the failed key, and does not retry permanent app errors", async () => {
  const pool = new TranslationKeyPool(["bad", "good"], 2);
  const seen = [];
  const result = await pool.run(async (key) => {
    seen.push(key);
    if (key === "bad")
      throw Object.assign(new Error("limited"), { status: 429 });
    return "translated";
  });
  assert.equal(result, "translated");
  assert.deepEqual(seen, ["bad", "good"]);
  assert.equal(await pool.run(async (key) => key), "good");
  let tries = 0;
  await assert.rejects(
    pool.run(async () => {
      tries++;
      throw Object.assign(new Error("sign in"), { status: 401 });
    }),
    /sign in/,
  );
  assert.equal(tries, 1);
});
test("All-key failure is bounded and cooled keys exceeding wait budget fail promptly with retryAt", async () => {
  const pool = new TranslationKeyPool(["a", "b", "c", "d"], 4, 30_000, {
    initialCooldownMs: 5_000,
    maxWaitMs: 50,
    backoffBaseMs: 0,
    backoffMaxMs: 0,
  });
  try {
    let attempts = 0;
    await assert.rejects(
      pool.run(async () => {
        attempts++;
        throw Object.assign(new Error("offline"), { status: 502 });
      }),
      /offline/,
    );
    assert.equal(attempts, 3);
    await assert.rejects(
      pool.run(async () => {
        throw Object.assign(new Error("last key"), { status: 429 });
      }),
      /last key/,
    );
    await assert.rejects(
      pool.run(async () => "never"),
      (err) =>
        /密钥/.test(err.message) &&
        err.retryable === true &&
        typeof err.retryAt === "number" &&
        err.retryAt > Date.now(),
    );
  } finally {
    pool.dispose();
  }
});
test("TranslationKeyPool applies bounded exponential backoff with jitter between failover attempts and respects Retry-After", async () => {
  // Exponential backoff with deterministic jitter across 3 failing keys; no sleep after final attempt.
  const delays = [];
  const pool = new TranslationKeyPool(["k1", "k2", "k3"], 3, 30_000, {
    backoffBaseMs: 200,
    backoffMaxMs: 1_000,
    sleep: async (ms) => {
      delays.push(ms);
    },
    random: () => 0.5, // factor = 0.75 -> 150ms, 300ms
  });
  await assert.rejects(
    pool.run(async () => {
      throw Object.assign(new Error("unavailable"), { status: 503 });
    }),
    /unavailable/,
  );
  assert.deepEqual(delays, [150, 300]);

  // 429 with numeric Retry-After header overrides shorter backoff and is bounded by retryAfterMaxMs.
  const retryDelays = [];
  let clock = 1_000_000;
  const retryPool = new TranslationKeyPool(["r1", "r2", "r3"], 3, 1_000, {
    backoffBaseMs: 100,
    backoffMaxMs: 500,
    retryAfterMaxMs: 5_000,
    now: () => clock,
    random: () => 1,
    sleep: async (ms) => {
      retryDelays.push(ms);
    },
  });
  const seen = [];
  const result = await retryPool.run(async (key) => {
    seen.push(key);
    if (key === "r1") {
      throw Object.assign(new Error("limited"), {
        status: 429,
        headers: new Headers({ "Retry-After": "2" }),
      });
    }
    if (key === "r2") {
      throw Object.assign(new Error("limited date"), {
        status: 429,
        retryAfter: new Date(clock + 15_000).toUTCString(),
      });
    }
    return "ok";
  });
  assert.equal(result, "ok");
  assert.deepEqual(seen, ["r1", "r2", "r3"]);
  // r1 requested 2s (2000ms); r2 requested 15s -> capped at retryAfterMaxMs (5000ms).
  assert.deepEqual(retryDelays, [2000, 5000]);

  // Permanent 4xx fails fast with zero backoff.
  const fastDelays = [];
  const fastPool = new TranslationKeyPool(["f1", "f2"], 2, 30_000, {
    backoffBaseMs: 200,
    sleep: async (ms) => {
      fastDelays.push(ms);
    },
  });
  await assert.rejects(
    fastPool.run(async () => {
      throw Object.assign(new Error("forbidden"), { status: 403 });
    }),
    /forbidden/,
  );
  assert.deepEqual(fastDelays, []);
});
test("missingConnectionKeys identifies missing Gemini and translation keys accurately", () => {
  assert.deepEqual(
    missingConnectionKeys(defaults, {
      gemini: false,
      hasServerTranslationKey: false,
    }),
    { gemini: true, translation: true },
  );
  assert.deepEqual(
    missingConnectionKeys(
      { ...defaults, geminiKey: "   ", deepseekKey: "sk-trans" },
      { gemini: false, hasServerTranslationKey: false },
    ),
    { gemini: true, translation: false },
  );
  assert.deepEqual(
    missingConnectionKeys(
      { ...defaults, geminiKey: "gm-key" },
      { gemini: false, hasServerTranslationKey: false },
    ),
    { gemini: false, translation: true },
  );
  assert.equal(
    missingConnectionKeys(defaults, {
      gemini: true,
      hasServerTranslationKey: true,
    }),
    null,
  );
  assert.equal(
    missingConnectionKeys(
      { ...defaults, geminiKey: "gm-key", translationKeys: ["sk-2"] },
      { gemini: false, hasServerTranslationKey: false },
    ),
    null,
  );
});
test("Switching translation presets or protocols preserves entered API keys", () => {
  const urls = {
    deepseek: "https://api.deepseek.com",
    openai: "https://api.openai.com/v1",
  };
  const draft = {
    ...defaults,
    geminiKey: "gm-secret",
    deepseekKey: "sk-primary\nsk-backup",
    translationKeys: ["sk-extra"],
    translationProtocol: "deepseek",
    translationUrl: urls.deepseek,
    translationModel: "deepseek-flash",
  };
  const openai = applyTranslationPreset(draft, "openai", urls);
  assert.equal(openai.translationProtocol, "openai");
  assert.equal(openai.translationUrl, urls.openai);
  assert.equal(openai.translationModel, "gpt-4o-mini");
  assert.equal(openai.deepseekKey, draft.deepseekKey);
  assert.deepEqual(openai.translationKeys, draft.translationKeys);
  assert.equal(openai.geminiKey, draft.geminiKey);

  const customOpenAiModel = { ...openai, translationModel: "gpt-4.1-mini" };
  const backToDeepSeek = applyTranslationProtocol(
    customOpenAiModel,
    "deepseek",
    urls,
  );
  assert.equal(backToDeepSeek.translationProtocol, "deepseek");
  assert.equal(backToDeepSeek.translationUrl, urls.deepseek);
  assert.equal(backToDeepSeek.translationModel, "deepseek-flash");
  assert.equal(backToDeepSeek.deepseekKey, draft.deepseekKey);
  assert.deepEqual(backToDeepSeek.translationKeys, draft.translationKeys);

  const customRelay = {
    ...draft,
    translationUrl: "https://relay.example.com/v1",
    translationModel: "custom-model",
  };
  const switchedProtocol = applyTranslationProtocol(
    customRelay,
    "openai",
    urls,
  );
  assert.equal(switchedProtocol.translationProtocol, "openai");
  assert.equal(switchedProtocol.translationUrl, "https://relay.example.com/v1");
  assert.equal(switchedProtocol.translationModel, "custom-model");
  assert.equal(switchedProtocol.deepseekKey, draft.deepseekKey);
  assert.deepEqual(switchedProtocol.translationKeys, draft.translationKeys);
});

test("TranslationKeyPool honors Retry-After below 30s without imposing a 30s floor", async () => {
  let clock = 100_000;
  const pool = new TranslationKeyPool(["only"], 1, 30_000, {
    maxWaitMs: 0,
    now: () => clock,
    backoffBaseMs: 0,
    backoffMaxMs: 0,
  });
  try {
    await assert.rejects(
      pool.run(async () => {
        throw Object.assign(new Error("rate limited"), {
          status: 429,
          headers: new Headers({ "Retry-After": "2" }),
        });
      }),
      (err) => err.status === 429 && err.retryAt === clock + 2_000,
    );
    assert.equal(pool.nextAvailableAt(), clock + 2_000);

    // After 2s (well below 30s), the slot is immediately available again.
    clock += 2_000;
    assert.equal(pool.nextAvailableAt(), 0);
    assert.equal(await pool.run(async (key) => "ok:" + key), "ok:only");
  } finally {
    pool.dispose();
  }
});

test("TranslationKeyPool escalates progressive cooldown on consecutive failures up to 30s cap and resets on success", async () => {
  let clock = 500_000;
  const pool = new TranslationKeyPool(["k1"], 1, 30_000, {
    maxAttempts: 1,
    maxWaitMs: 0,
    now: () => clock,
    backoffBaseMs: 0,
    backoffMaxMs: 0,
  });
  try {
    const expectedCooldowns = [2_000, 4_000, 8_000, 16_000, 30_000, 30_000];
    for (const expected of expectedCooldowns) {
      await assert.rejects(
        pool.run(async () => {
          throw Object.assign(new Error("blip"), { status: 503 });
        }),
        /blip/,
      );
      assert.equal(pool.nextAvailableAt(), clock + expected);
      clock += expected;
    }

    // A successful call resets the failure counter back to 0 (next failure starts at 2s again).
    assert.equal(await pool.run(async () => "recovered"), "recovered");
    await assert.rejects(
      pool.run(async () => {
        throw Object.assign(new Error("blip again"), { status: 503 });
      }),
      /blip again/,
    );
    assert.equal(pool.nextAvailableAt(), clock + 2_000);
  } finally {
    pool.dispose();
  }
});

test("TranslationKeyPool supports bounded retries on single-key pools and recovers after short cooldown", async () => {
  const pool = new TranslationKeyPool(["single"], 1, 30_000, {
    initialCooldownMs: 30,
    maxWaitMs: 500,
    backoffBaseMs: 0,
    backoffMaxMs: 0,
  });
  try {
    let attempts = 0;
    const result = await pool.run(async (key) => {
      attempts++;
      if (attempts === 1) {
        throw Object.assign(new Error("429"), {
          status: 429,
          headers: new Headers({ "Retry-After": "0.03" }),
        });
      }
      return "translated:" + key;
    });
    assert.equal(result, "translated:single");
    assert.equal(attempts, 2);
  } finally {
    pool.dispose();
  }
});

test("TranslationKeyPool drain() queues waiters during cooldown and dispose() cancels timers and rejects waiters immediately", async () => {
  const pool = new TranslationKeyPool(["k1"], 1, 30_000, {
    initialCooldownMs: 10_000,
    maxWaitMs: 20_000,
    maxAttempts: 1,
    backoffBaseMs: 0,
    backoffMaxMs: 0,
  });
  await assert.rejects(
    pool.run(async () => {
      throw Object.assign(new Error("503"), { status: 503 });
    }),
    /503/,
  );

  // Queue two waiters while slot is in 10s cooldown (within 20s wait budget).
  const startedAt = Date.now();
  const w1 = pool.run(async () => "should-not-run-1");
  const w2 = pool.run(async () => "should-not-run-2");

  // Disposing immediately clears wake-up timer and rejects queued waiters without waiting 10s.
  pool.dispose();
  await assert.rejects(
    w1,
    (err) => err.disposed === true && err.retryable === true && typeof err.retryAt === "number",
  );
  await assert.rejects(
    w2,
    (err) => err.disposed === true && err.retryable === true && typeof err.retryAt === "number",
  );
  assert.ok(Date.now() - startedAt < 1_000, "dispose must reject waiters promptly");

  // Non-retryable 400/401/403 errors fail fast with zero cooldown or retries even on single-key pool.
  const fastFailPool = new TranslationKeyPool(["k1"], 1, 30_000, {
    initialCooldownMs: 50,
    maxWaitMs: 500,
  });
  try {
    for (const status of [400, 401, 403]) {
      let calls = 0;
      await assert.rejects(
        fastFailPool.run(async () => {
          calls++;
          throw Object.assign(new Error(`http ${status}`), { status });
        }),
        new RegExp(`http ${status}`),
      );
      assert.equal(calls, 1);
      assert.equal(fastFailPool.nextAvailableAt(), 0);
    }
  } finally {
    fastFailPool.dispose();
  }
});

