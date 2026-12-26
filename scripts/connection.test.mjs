import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import ts from "typescript";
const asModule = (code) =>
  "data:text/javascript;base64," + Buffer.from(code).toString("base64");
async function compileAt(path) {
  const source = await readFile(new URL(path, import.meta.url), "utf8");
  return ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ES2022,
    },
  }).outputText;
}
async function moduleAt(path, replacements = {}) {
  let code = await compileAt(path);
  for (const [from, to] of Object.entries(replacements)) {
    code = code.replace(from, to);
  }
  return import(asModule(code));
}
const retryAfterUrl = asModule(await compileAt("../lib/retry-after.ts"));
const { parseRetryAfterMs } = await import(retryAfterUrl);
const { TranslationKeyPool } = await moduleAt(
  "../lib/translation-key-pool.ts",
  {
    'from "./retry-after"': "from " + JSON.stringify(retryAfterUrl),
  },
);
const zodUrl = import.meta.resolve("zod");
const translationConfigUrl = asModule(
  (await compileAt("../lib/translation-config.ts")).replace(
    'from "zod"',
    "from " + JSON.stringify(zodUrl),
  ),
);
const {
  readConnectionSettings,
  saveConnectionSettings,
  clearConnectionSettings,
  translationKeys,
  missingConnectionKeys,
  resolveMissingConnectionKeys,
  applyTranslationPreset,
  applyTranslationProtocol,
} = await moduleAt("../lib/connection-preferences.ts", {
  'from "./translation-config"': "from " + JSON.stringify(translationConfigUrl),
});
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
test("resolveMissingConnectionKeys combines usesDefaultTranslationKey and server credential status", () => {
  assert.equal(
    resolveMissingConnectionKeys(defaults, {
      gemini: true,
      deepseek: true,
    }),
    null,
  );
  // OpenAI or custom relay URL cannot use the default DeepSeek server key
  assert.deepEqual(
    resolveMissingConnectionKeys(
      {
        ...defaults,
        geminiKey: "gm-key",
        translationProtocol: "openai",
        translationUrl: "https://api.openai.com/v1",
      },
      { gemini: false, deepseek: true },
    ),
    { gemini: false, translation: true },
  );
  // Malformed translation URL safely falls back to requiring a browser translation key
  assert.deepEqual(
    resolveMissingConnectionKeys(
      {
        ...defaults,
        geminiKey: "gm-key",
        translationProtocol: "deepseek",
        translationUrl: "http://localhost:8080",
      },
      { gemini: false, deepseek: true },
    ),
    { gemini: false, translation: true },
  );
  // Explicit browser translation key satisfies translation requirement even on custom OpenAI endpoint
  assert.equal(
    resolveMissingConnectionKeys(
      {
        ...defaults,
        geminiKey: "gm-key",
        deepseekKey: "sk-custom",
        translationProtocol: "openai",
        translationUrl: "https://relay.example.com/v1/chat/completions",
      },
      { gemini: false, deepseek: false },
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

test("TranslationKeyPool enforces maxWaitMs deadline when backoff budget expires or single-key Retry-After exceeds maxWaitMs", async () => {
  // Multi-key pool where normal jittered backoff itself exceeds maxWaitMs fails promptly without trying key-b.
  const backoffPool = new TranslationKeyPool(["key-a", "key-b"], 2, 30_000, {
    maxWaitMs: 10,
    backoffBaseMs: 150,
    backoffMaxMs: 150,
    random: () => 1,
  });
  const startedKeys = [];
  const startedAt = Date.now();
  try {
    await assert.rejects(
      backoffPool.run(async (key) => {
        startedKeys.push(key);
        throw Object.assign(new Error("rate limited"), {
          status: 429,
          retryAfterMs: 150,
        });
      }),
      (err) =>
        err.status === 429 &&
        err.retryable === true &&
        typeof err.retryAt === "number" &&
        err.retryAt >= startedAt + 150,
    );
    const elapsed = Date.now() - startedAt;
    assert.deepEqual(
      startedKeys,
      ["key-a"],
      "key-b must not start when jittered backoff exceeds maxWaitMs",
    );
    assert.ok(
      elapsed < 100,
      `pool.run() must fail promptly within maxWaitMs instead of waiting for backoff/retryAfterMs, took ${elapsed}ms`,
    );
  } finally {
    backoffPool.dispose();
  }

  // Single-key pool where Retry-After exceeds maxWaitMs fails promptly with retryAt.
  let clock = 1_000_000;
  const singlePool = new TranslationKeyPool(["only-key"], 1, 30_000, {
    maxWaitMs: 500,
    backoffBaseMs: 0,
    backoffMaxMs: 0,
    now: () => clock,
  });
  try {
    let attempts = 0;
    await assert.rejects(
      singlePool.run(async () => {
        attempts++;
        throw Object.assign(new Error("rate limited"), {
          status: 429,
          retryAfterMs: 8_000,
        });
      }),
      (err) =>
        err.status === 429 &&
        err.retryable === true &&
        err.retryAt === clock + 8_000 &&
        err.retryAfterMs === 8_000,
    );
    assert.equal(attempts, 1);
  } finally {
    singlePool.dispose();
  }
});

test("TranslationKeyPool preserves idle-key failover when a failed key returns Retry-After exceeding maxWaitMs", async () => {
  let clock = 2_000_000;
  const sleepDelays = [];
  const pool = new TranslationKeyPool(["key-a", "key-b"], 2, 30_000, {
    maxWaitMs: 500,
    backoffBaseMs: 100,
    backoffMaxMs: 500,
    retryAfterMaxMs: 10_000,
    now: () => clock,
    random: () => 0.5, // factor = 0.75 -> jittered = 75ms <= 500ms
    sleep: async (ms) => {
      sleepDelays.push(ms);
      clock += ms;
    },
  });
  const startedKeys = [];
  try {
    const result = await pool.run(async (key) => {
      startedKeys.push(key);
      if (key === "key-a") {
        throw Object.assign(new Error("rate limited"), {
          status: 429,
          retryAfterMs: 8_000,
        });
      }
      return `translated:${key}`;
    });
    assert.equal(result, "translated:key-b");
    assert.deepEqual(startedKeys, ["key-a", "key-b"]);
    assert.deepEqual(sleepDelays, [75]);

    // key-a must remain cooled for its 8_000ms Retry-After, so the next call still routes to key-b.
    assert.equal(await pool.run(async (key) => key), "key-b");
  } finally {
    pool.dispose();
  }
});

test("TranslationKeyPool wakes queued waiter when cooling sibling recovers while another key stays active", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const pool = new TranslationKeyPool(["key-a", "key-b"], 2, 30_000, {
    maxWaitMs: 6_000,
    maxAttempts: 1,
    backoffBaseMs: 0,
    backoffMaxMs: 0,
  });
  let releaseKeyA;
  const keyAGate = new Promise((resolve) => {
    releaseKeyA = resolve;
  });
  try {
    // Hold key-a active indefinitely while key-b enters a 2_000ms cooldown.
    let keyAStarted = false;
    const activeJob = pool.run(async (key) => {
      assert.equal(key, "key-a");
      keyAStarted = true;
      await keyAGate;
      return "done-a";
    });
    await Promise.resolve();
    assert.equal(keyAStarted, true);

    await assert.rejects(
      pool.run(async (key) => {
        assert.equal(key, "key-b");
        throw Object.assign(new Error("429 on key-b"), {
          status: 429,
          retryAfterMs: 2_000,
        });
      }),
      /429 on key-b/,
    );

    // Queue a waiter while key-a is active and key-b is cooling for 2_000ms.
    let waiterKey = null;
    const queuedJob = pool.run(async (key) => {
      waiterKey = key;
      return `acquired:${key}@${Date.now()}`;
    });

    // Just before cooldown expiry, waiter is still queued.
    t.mock.timers.tick(1_999);
    await Promise.resolve();
    assert.equal(waiterKey, null);

    // At cooldown expiry (2_000ms), wake timer fires and waiter acquires key-b without waiting for key-a.
    t.mock.timers.tick(1);
    const queuedResult = await queuedJob;
    assert.equal(queuedResult, "acquired:key-b@1002000");

    releaseKeyA();
    assert.equal(await activeJob, "done-a");
  } finally {
    releaseKeyA();
    pool.dispose();
  }
});

test("TranslationKeyPool rejects mixed-state queued waiter promptly at maxWaitMs deadline when active key does not finish", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 2_000_000 });
  const pool = new TranslationKeyPool(["key-a", "key-b"], 2, 30_000, {
    maxWaitMs: 1_000,
    maxAttempts: 1,
    backoffBaseMs: 0,
    backoffMaxMs: 0,
  });
  let releaseKeyA;
  const keyAGate = new Promise((resolve) => {
    releaseKeyA = resolve;
  });
  try {
    const activeJob = pool.run(async (key) => {
      assert.equal(key, "key-a");
      await keyAGate;
      return "done-a";
    });

    await assert.rejects(
      pool.run(async (key) => {
        assert.equal(key, "key-b");
        throw Object.assign(new Error("429 on key-b"), {
          status: 429,
          retryAfterMs: 5_000,
        });
      }),
      /429 on key-b/,
    );

    // Queue a waiter whose deadline (1_000ms) is earlier than key-b's cooldown (5_000ms).
    let settled = false;
    const queuedJob = pool.run(async () => "should-not-run").catch((err) => {
      settled = true;
      throw err;
    });

    // Before deadline, waiter remains queued in case key-a finishes early.
    t.mock.timers.tick(999);
    await Promise.resolve();
    assert.equal(settled, false);

    // At deadline (1_000ms), waiter rejects promptly with retryAt pointing to key-b's cooldown.
    t.mock.timers.tick(1);
    await assert.rejects(
      queuedJob,
      (err) =>
        err.name === "TranslationKeyPoolError" &&
        err.status === 429 &&
        err.retryable === true &&
        err.retryAt === 2_005_000 &&
        err.retryAfterMs === 4_000,
    );
    assert.equal(Date.now(), 2_001_000);

    releaseKeyA();
    assert.equal(await activeJob, "done-a");
  } finally {
    releaseKeyA();
    pool.dispose();
  }
});

test("parseRetryAfterMs parses retryAfterMs, numeric retryAfter, Headers, plain-object headers, HTTP dates, and invalid values", () => {
  const now = 1_700_000_000_000;

  // retryAfterMs (ms) takes precedence when finite and non-negative
  assert.equal(
    parseRetryAfterMs(
      { retryAfterMs: 1250, retryAfter: 99, headers: { "Retry-After": "60" } },
      now,
    ),
    1250,
  );
  assert.equal(parseRetryAfterMs({ retryAfterMs: 0 }, now), 0);
  assert.equal(
    parseRetryAfterMs({ retryAfterMs: -5, retryAfter: 2 }, now),
    2000,
  );
  assert.equal(
    parseRetryAfterMs({ retryAfterMs: Number.NaN, retryAfter: 1.5 }, now),
    1500,
  );
  assert.equal(
    parseRetryAfterMs({ retryAfterMs: Number.POSITIVE_INFINITY }, now),
    undefined,
  );

  // Numeric and string-numeric retryAfter (seconds -> ms)
  assert.equal(parseRetryAfterMs({ retryAfter: 0 }, now), 0);
  assert.equal(parseRetryAfterMs({ retryAfter: 2.3456 }, now), 2346);
  assert.equal(parseRetryAfterMs({ retryAfter: " 3.5 " }, now), 3500);
  assert.equal(parseRetryAfterMs({ retryAfter: -1 }, now), undefined);
  assert.equal(parseRetryAfterMs({ retryAfter: Number.NaN }, now), undefined);
  assert.equal(parseRetryAfterMs({ retryAfter: "   " }, now), undefined);

  // Headers instance (case-insensitive)
  assert.equal(
    parseRetryAfterMs({ headers: new Headers({ "Retry-After": "4" }) }, now),
    4000,
  );
  assert.equal(
    parseRetryAfterMs({ headers: new Headers({ "x-other": "1" }) }, now),
    undefined,
  );

  // Plain-object headers (case-insensitive)
  assert.equal(
    parseRetryAfterMs({ headers: { "RETRY-AFTER": "2.5" } }, now),
    2500,
  );
  assert.equal(
    parseRetryAfterMs({ headers: { "Retry-After": "0" } }, now),
    0,
  );
  assert.equal(
    parseRetryAfterMs({ headers: { "retry-after": undefined } }, now),
    undefined,
  );

  // HTTP dates (future relative to now, past clamped to 0)
  const futureDate = new Date(now + 12_000).toUTCString();
  const pastDate = new Date(now - 5_000).toUTCString();
  assert.equal(parseRetryAfterMs({ retryAfter: futureDate }, now), 12_000);
  assert.equal(
    parseRetryAfterMs({ headers: new Headers({ "Retry-After": pastDate }) }, now),
    0,
  );
  assert.equal(
    parseRetryAfterMs({ headers: { "Retry-After": futureDate } }, now),
    12_000,
  );

  // Invalid values
  assert.equal(parseRetryAfterMs(null, now), undefined);
  assert.equal(parseRetryAfterMs(undefined, now), undefined);
  assert.equal(parseRetryAfterMs("429", now), undefined);
  assert.equal(parseRetryAfterMs(429, now), undefined);
  assert.equal(parseRetryAfterMs({}, now), undefined);
  assert.equal(parseRetryAfterMs({ retryAfter: "not-a-date" }, now), undefined);
  assert.equal(parseRetryAfterMs({ retryAfter: "abc123" }, now), undefined);
  assert.equal(parseRetryAfterMs({ retryAfter: {} }, now), undefined);
});

test("TranslationKeyPool fails over to backup key when api() hits caller timeout or timeoutMs, but aborts fast on user cancel", async () => {
  const abortableSleepUrl = asModule(
    await compileAt("../lib/abortable-sleep.ts"),
  );
  const typesUrl = asModule(await compileAt("../lib/classroom-types.ts"));
  const pollingUrl = asModule(await compileAt("../lib/classroom-polling.ts"));
  const semanticUrl = asModule(
    await compileAt("../lib/semantic-translation.ts"),
  );
  const { api, ApiError } = await moduleAt("../lib/classroom-client.ts", {
    'from "./abortable-sleep"': "from " + JSON.stringify(abortableSleepUrl),
    'from "./classroom-types"': "from " + JSON.stringify(typesUrl),
    'from "./classroom-polling"': "from " + JSON.stringify(pollingUrl),
    'from "./semantic-translation"': "from " + JSON.stringify(semanticUrl),
  });

  const waitForAbort = (signal) =>
    new Promise((_resolve, reject) => {
      if (signal.aborted) {
        reject(signal.reason);
        return;
      }
      // AbortSignal.timeout() timers are unref'd in Node.js; keep the event loop alive until abort fires.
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

  const origFetch = globalThis.fetch;
  try {
    // 1. Caller AbortSignal.timeout() on first key fails over to healthy backup key.
    const seenCallerTimeout = [];
    globalThis.fetch = async (_url, init) => {
      const key = init.headers["x-translation-key"];
      seenCallerTimeout.push(key);
      if (key === "slow-key") {
        return waitForAbort(init.signal);
      }
      return new Response(JSON.stringify({ models: ["deepseek-chat"] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    const callerTimeoutPool = new TranslationKeyPool(
      ["slow-key", "healthy-key"],
      2,
      30_000,
      { backoffBaseMs: 0, backoffMaxMs: 0 },
    );
    try {
      const res = await callerTimeoutPool.run((key) =>
        api("/api/translate/models", {
          method: "POST",
          headers: { "x-translation-key": key },
          signal: AbortSignal.timeout(20),
        }),
      );
      assert.deepEqual(res, { models: ["deepseek-chat"] });
      assert.deepEqual(seenCallerTimeout, ["slow-key", "healthy-key"]);
    } finally {
      callerTimeoutPool.dispose();
    }

    // 2. timeoutMs budget expiring on first key fails over to healthy backup key.
    const seenBudgetTimeout = [];
    globalThis.fetch = async (_url, init) => {
      const key = init.headers["x-translation-key"];
      seenBudgetTimeout.push(key);
      assert.equal(
        Object.prototype.hasOwnProperty.call(init, "timeoutMs"),
        false,
      );
      if (key === "slow-key") {
        return waitForAbort(init.signal);
      }
      return new Response(JSON.stringify({ translation: "已恢复" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    const budgetPool = new TranslationKeyPool(
      ["slow-key", "healthy-key"],
      2,
      30_000,
      { backoffBaseMs: 0, backoffMaxMs: 0 },
    );
    try {
      const res = await budgetPool.run((key) =>
        api("/api/translate", {
          method: "POST",
          headers: { "x-translation-key": key },
          timeoutMs: 20,
        }),
      );
      assert.deepEqual(res, { translation: "已恢复" });
      assert.deepEqual(seenBudgetTimeout, ["slow-key", "healthy-key"]);
    } finally {
      budgetPool.dispose();
    }

    // 3. User AbortController.abort() throws AbortError and does not fail over to backup key.
    const seenUserAbort = [];
    const userController = new AbortController();
    globalThis.fetch = async (_url, init) => {
      const key = init.headers["x-translation-key"];
      seenUserAbort.push(key);
      setTimeout(() => userController.abort(), 10);
      return waitForAbort(init.signal);
    };

    const abortPool = new TranslationKeyPool(
      ["first-key", "backup-key"],
      2,
      30_000,
      { backoffBaseMs: 0, backoffMaxMs: 0 },
    );
    try {
      await assert.rejects(
        () =>
          abortPool.run((key) =>
            api("/api/translate", {
              method: "POST",
              headers: { "x-translation-key": key },
              signal: userController.signal,
            }),
          ),
        (err) => !(err instanceof ApiError) && err?.name === "AbortError",
      );
      assert.deepEqual(seenUserAbort, ["first-key"]);
    } finally {
      abortPool.dispose();
    }
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("readConnectionSettings persists multiline customVocabulary up to 1024 chars and rejects oversized values", () => {
  const local = storage();
  const defaultsWithVocab = { ...defaults, customVocabulary: "" };
  const multiline = "CUDA, backpropagation = 反向传播\neigenvalue = 特征值";
  saveConnectionSettings(local, {
    ...defaultsWithVocab,
    customVocabulary: multiline,
  });
  const loaded = readConnectionSettings(local, defaultsWithVocab);
  assert.equal(loaded.customVocabulary, multiline);

  // Exact 1024-character boundary is accepted
  const exactLimit = "a".repeat(1024);
  saveConnectionSettings(local, {
    ...defaultsWithVocab,
    customVocabulary: exactLimit,
  });
  assert.equal(
    readConnectionSettings(local, defaultsWithVocab).customVocabulary,
    exactLimit,
  );

  // 1025-character value is rejected back to default empty string
  saveConnectionSettings(local, {
    ...defaultsWithVocab,
    customVocabulary: "a".repeat(1025),
  });
  assert.equal(
    readConnectionSettings(local, defaultsWithVocab).customVocabulary,
    "",
  );

  // Clearing settings resets customVocabulary
  clearConnectionSettings(local);
  assert.equal(
    readConnectionSettings(local, defaultsWithVocab).customVocabulary,
    "",
  );
});



