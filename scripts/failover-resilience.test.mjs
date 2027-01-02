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

const micUrl = asModule(await compile("../lib/mic-capture.ts"));
const abortableSleepUrl = asModule(await compile("../lib/abortable-sleep.ts"));
const retryAfterUrl = asModule(await compile("../lib/retry-after.ts"));
const providerUsageUrl = asModule(await compile("../lib/provider-usage.ts"));
const semanticTranslationUrl = asModule(
  await compile("../lib/semantic-translation.ts"),
);
const liveUrl = asModule(
  (await compile("../lib/gemini-live.ts"))
    .replace('from "./mic-capture"', "from " + JSON.stringify(micUrl))
    .replace(
      'from "./provider-usage"',
      "from " + JSON.stringify(providerUsageUrl),
    )
    .replace(
      'from "./semantic-translation"',
      "from " + JSON.stringify(semanticTranslationUrl),
    ),
);
const classroomTypesUrl = asModule(await compile("../lib/classroom-types.ts"));
const chunksUrl = asModule(
  (await compile("../lib/gemini-chunks.ts"))
    .replace(
      'from "./abortable-sleep"',
      "from " + JSON.stringify(abortableSleepUrl),
    )
    .replace(
      'from "./classroom-types"',
      "from " + JSON.stringify(classroomTypesUrl),
    )
    .replace('from "./mic-capture"', "from " + JSON.stringify(micUrl))
    .replace('from "./retry-after"', "from " + JSON.stringify(retryAfterUrl)),
);
const failoverUrl = asModule(
  (await compile("../lib/gemini-failover.ts"))
    .replace(
      'from "./abortable-sleep"',
      "from " + JSON.stringify(abortableSleepUrl),
    )
    .replace('from "./gemini-chunks"', "from " + JSON.stringify(chunksUrl))
    .replace('from "./gemini-live"', "from " + JSON.stringify(liveUrl))
    .replace('from "./mic-capture"', "from " + JSON.stringify(micUrl)),
);
const resilienceUrl = asModule(
  (await compile("../lib/gemini-resilience.ts")).replace(
    'from "./classroom-types"',
    "from " + JSON.stringify(classroomTypesUrl),
  ),
);
const cloudflareWorkersStubUrl = asModule("export const env = {};");
const zodUrl = import.meta.resolve("zod");
const serverUrl = asModule(
  (await compile("../lib/server.ts"))
    .replace(
      'from "cloudflare:workers"',
      "from " + JSON.stringify(cloudflareWorkersStubUrl),
    )
    .replace('from "zod"', "from " + JSON.stringify(zodUrl)),
);
const usageStoreStubUrl = asModule(`
  export const recordedUsage = [];
  export async function recordProviderUsage(input) {
    recordedUsage.push(input);
    return true;
  }
  export function scheduleProviderUsage(input) {
    void recordProviderUsage(input);
  }
`);
const { recordedUsage } = await import(usageStoreStubUrl);
const { POST: transcribePost } = await import(
  asModule(
    (await compile("../app/api/gemini/transcribe/route.ts"))
      .replace('from "@/lib/server"', "from " + JSON.stringify(serverUrl))
      .replace(
        'from "@/lib/classroom-types"',
        "from " + JSON.stringify(classroomTypesUrl),
      )
      .replace(
        'from "@/lib/gemini-resilience"',
        "from " + JSON.stringify(resilienceUrl),
      )
      .replace(
        'from "@/lib/provider-usage"',
        "from " + JSON.stringify(providerUsageUrl),
      )
      .replace(
        'from "@/lib/usage-store"',
        "from " + JSON.stringify(usageStoreStubUrl),
      )
      .replace('from "zod"', "from " + JSON.stringify(zodUrl)),
  )
);

const {
  computeBackoffDelay,
  isAuthFailure,
  isRetryableGeminiError,
} = await import(micUrl);
const { GeminiChunks } = await import(chunksUrl);
const { GeminiFailoverController } = await import(failoverUrl);
const { parseTranscribeResponse } = await import(resilienceUrl);

const tick = () => new Promise((r) => setImmediate(r));

function setupFakeBrowser({ wsMode = "ok" } = {}) {
  let getUserMediaCalls = 0;
  const track = {
    stopped: false,
    onended: null,
    stop() {
      this.stopped = true;
    },
  };
  const stream = { getTracks: () => [track], getAudioTracks: () => [track] };
  let audio;
  let capture;
  class AudioContext {
    constructor() {
      audio = this; // eslint-disable-line @typescript-eslint/no-this-alias -- Capture fake browser instance.
      this.state = "running";
      this.sampleRate = 16000;
      this.destination = {};
      this.audioWorklet = { addModule: async () => {} };
    }
    createMediaStreamSource() {
      return { connect() {} };
    }
    createGain() {
      return { gain: { value: 0 }, connect() {} };
    }
    async resume() {}
    async close() {
      this.state = "closed";
    }
  }
  class AudioWorkletNode {
    constructor() {
      capture = this; // eslint-disable-line @typescript-eslint/no-this-alias -- Capture fake browser instance.
      this.port = { postMessage() {}, onmessage: null };
    }
    connect() {}
    disconnect() {}
  }
  let currentWsMode = wsMode;
  const sockets = [];
  class WebSocket {
    static OPEN = 1;
    constructor(url) {
      this.url = url;
      this.readyState = 1;
      this.sent = [];
      sockets.push(this);
      if (currentWsMode === "fail-connect") {
        queueMicrotask(() => {
          this.readyState = 3;
          this.onerror?.();
        });
      } else {
        queueMicrotask(() => this.onopen?.());
      }
    }
    send(data) {
      const parsed = JSON.parse(data);
      this.sent.push(parsed);
      if (parsed.setup) {
        queueMicrotask(() =>
          this.onmessage?.({ data: JSON.stringify({ setupComplete: {} }) }),
        );
      }
    }
    close() {
      this.readyState = 3;
      this.onclose?.();
    }
    message(data) {
      this.onmessage?.({ data: JSON.stringify(data) });
    }
  }

  const originals = {
    AudioContext: globalThis.AudioContext,
    AudioWorkletNode: globalThis.AudioWorkletNode,
    WebSocket: globalThis.WebSocket,
    navigator: Object.getOwnPropertyDescriptor(globalThis, "navigator"),
  };
  Object.assign(globalThis, { AudioContext, AudioWorkletNode, WebSocket });
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      mediaDevices: {
        getUserMedia: async () => {
          getUserMediaCalls++;
          return stream;
        },
      },
    },
  });

  return {
    track,
    sockets,
    get getUserMediaCalls() {
      return getUserMediaCalls;
    },
    get capture() {
      return capture;
    },
    get audio() {
      return audio;
    },
    setWsMode(mode) {
      currentWsMode = mode;
    },
    sendSpeechFrames(count, fillByte = 1) {
      for (let i = 0; i < count; i++) {
        const buf = new Uint8Array(3200);
        buf.fill(fillByte);
        capture.port.onmessage({
          data: { buffer: buf.buffer, rate: 16000, level: 0.02 },
        });
      }
    },
    sendSilenceFrames(count) {
      for (let i = 0; i < count; i++) {
        capture.port.onmessage({
          data: { buffer: new ArrayBuffer(3200), rate: 16000, level: 0 },
        });
      }
    },
    restore() {
      Object.assign(globalThis, {
        AudioContext: originals.AudioContext,
        AudioWorkletNode: originals.AudioWorkletNode,
        WebSocket: originals.WebSocket,
      });
      if (originals.navigator)
        Object.defineProperty(globalThis, "navigator", originals.navigator);
      else delete globalThis.navigator;
    },
  };
}

test("Synthetic 503 endurance probe: GeminiChunks retries with non-zero exponential backoff, preserves remaining queued chunks, and saves subsequent finals", async () => {
  const fake = setupFakeBrowser();
  const delays = [];
  const finals = [];
  const errors = [];
  let firstJobAttempts = 0;
  let originalCalls = 0;
  let releaseFirstJob;
  const firstJobStarted = new Promise((r) => {
    releaseFirstJob = r;
  });

  const chunks = new GeminiChunks(
    {
      transcribe: async () => {
        originalCalls++;
        if (originalCalls <= 4) {
          firstJobAttempts++;
          if (firstJobAttempts === 1) releaseFirstJob();
          const err = new Error("Gemini：服务暂时不可用（503）。");
          err.status = 503;
          throw err;
        }
        return `Saved chunk ${originalCalls - 4}`;
      },
      onFinal: (text) => finals.push(text),
      onInterim() {},
      onState() {},
      onLevel() {},
      onError: (msg) => {
        if (msg) errors.push(msg);
      },
    },
    {
      maxRetries: 3,
      baseDelayMs: 100,
      maxDelayMs: 1000,
      jitterRatio: 0.25,
      overlapMs: 0,
      coalesce: false,
      random: () => 0.5,
      sleep: async (ms) => {
        delays.push(ms);
        await tick();
      },
    },
  );

  try {
    await chunks.start();
    // Queue 4 speech chunks while chunk 1 is failing with 503
    fake.sendSpeechFrames(60, 1);
    await firstJobStarted;
    fake.sendSpeechFrames(60, 2);
    fake.sendSpeechFrames(60, 3);
    fake.sendSpeechFrames(60, 4);

    assert.equal(chunks.queuedCount, 4, "all 4 chunks should be queued");
    await chunks.stop();

    assert.equal(firstJobAttempts, 4, "first chunk should attempt 1 + 3 retries");
    assert.deepEqual(
      delays,
      [113, 225, 450],
      "backoff delays must be non-zero exponential with jitter",
    );
    assert.deepEqual(
      finals,
      ["Saved chunk 1", "Saved chunk 2", "Saved chunk 3"],
      "remaining 3 queued chunks must be preserved and saved",
    );
    assert.ok(errors.length >= 1, "failed chunk gap should be reported");
  } finally {
    await chunks.cleanup();
    fake.restore();
  }
});

test("Auth failures (401/403/invalid key) fail fast in GeminiChunks without backoff retries", async () => {
  for (const failure of [
    Object.assign(new Error("Unauthorized"), { status: 401 }),
    Object.assign(new Error("Forbidden"), { status: 403 }),
    Object.assign(new Error("Gemini：密钥无效或没有模型访问权限（401）。"), {
      status: 502,
    }),
    Object.assign(new Error("请在连接设置中填写 Google AI Studio API Key。"), {
      status: 400,
    }),
  ]) {
    assert.equal(isAuthFailure(failure), true);
    assert.equal(isRetryableGeminiError(failure), false);

    const fake = setupFakeBrowser();
    let attempts = 0;
    const delays = [];
    const errors = [];
    const chunks = new GeminiChunks(
      {
        transcribe: async () => {
          attempts++;
          throw failure;
        },
        onFinal() {},
        onInterim() {},
        onState() {},
        onLevel() {},
        onError: (e) => errors.push(e),
      },
      {
        sleep: async (ms) => {
          delays.push(ms);
        },
      },
    );
    try {
      await chunks.start();
      fake.sendSpeechFrames(60, 1);
      await tick();
      await tick();
      assert.equal(attempts, 1, "auth failure must not retry");
      assert.equal(delays.length, 0, "auth failure must not sleep/backoff");
      assert.equal(fake.track.stopped, true, "mic should stop on auth failure");
      assert.ok(errors.length >= 1);
    } finally {
      await chunks.cleanup();
      fake.restore();
    }
  }
});

test("Bounded queue backpressure allows > 5 queued chunks temporarily, pauses at ceiling, and auto-resumes below low-water mark", async () => {
  const fake = setupFakeBrowser();
  const finals = [];
  const resolvers = [];
  const chunks = new GeminiChunks(
    {
      transcribe: () =>
        new Promise((resolve) => {
          resolvers.push(resolve);
        }),
      onFinal: (text) => finals.push(text),
      onInterim() {},
      onState() {},
      onLevel() {},
      onError() {},
    },
    {
      maxQueuedChunks: 8,
      resumeLowWaterChunks: 4,
      overlapMs: 0,
      coalesce: false,
    },
  );

  try {
    await chunks.start();
    // Temporarily exceed 5 queued chunks (queue 6 chunks): must NOT halt or pause
    for (let i = 0; i < 6; i++) fake.sendSpeechFrames(60, i + 1);
    assert.equal(chunks.queuedCount, 6);
    assert.equal(chunks.isBackpressurePaused, false);
    assert.equal(fake.track.stopped, false, "mic must stay active above 5 chunks");

    // Push to ceiling (8 chunks): backpressure pauses intake without releasing mic
    fake.sendSpeechFrames(60, 7);
    fake.sendSpeechFrames(60, 8);
    assert.equal(chunks.queuedCount, 8);
    assert.equal(chunks.isBackpressurePaused, true);
    assert.equal(fake.track.stopped, false, "mic stays alive during backpressure pause");

    // Additional frames while paused must not grow queue beyond upper bound
    fake.sendSpeechFrames(60, 9);
    assert.equal(chunks.queuedCount, 8);

    // Drain 4 jobs -> queue drops to 4 (<= low-water mark) -> auto-resumes!
    for (let i = 0; i < 4; i++) {
      resolvers.shift()(`Chunk ${i + 1}`);
      await tick();
    }
    assert.equal(chunks.queuedCount, 4);
    assert.equal(
      chunks.isBackpressurePaused,
      false,
      "capture must auto-resume once queue drains to low-water mark",
    );

    // New speech after resume is captured and queued
    fake.sendSpeechFrames(60, 10);
    assert.equal(chunks.queuedCount, 5);

    // Finish draining remaining chunks
    while (resolvers.length > 0) {
      resolvers.shift()(`Chunk ${finals.length + 1}`);
      await tick();
    }
    await chunks.stop();
    assert.equal(finals.length, 9);
  } finally {
    await chunks.cleanup();
    fake.restore();
  }
});

test("6-second continuous speech slice retains 400ms trailing PCM overlap and deduplicates boundary words", async () => {
  const fake = setupFakeBrowser();
  const wavPayloads = [];
  const finals = [];
  const transcriptResponses = [
    "In supervised learning we use gradient descent",
    "gradient descent to minimize the loss function",
  ];
  const chunks = new GeminiChunks(
    {
      transcribe: async (audio) => {
        wavPayloads.push(Buffer.from(audio, "base64"));
        return transcriptResponses.shift() || "";
      },
      onFinal: (text) => finals.push(text),
      onInterim() {},
      onState() {},
      onLevel() {},
      onError: (e) => {
        throw new Error(e);
      },
    },
    { overlapMs: 400 },
  );

  try {
    await chunks.start();
    // 60 frames * 3200 bytes = 192,000 bytes (6.0 seconds).
    // Fill frames 0..55 with 0x11 and the final 4 frames (400ms = 12,800 bytes) with 0x22.
    fake.sendSpeechFrames(56, 0x11);
    fake.sendSpeechFrames(4, 0x22);
    await tick();

    // Continue speech across boundary with 0x33 bytes, then stop.
    fake.sendSpeechFrames(10, 0x33);
    await chunks.stop();

    assert.equal(wavPayloads.length, 2);
    const pcm1 = wavPayloads[0].subarray(44);
    const pcm2 = wavPayloads[1].subarray(44);
    assert.equal(pcm1.length, 192000);
    // Chunk 2 must begin with the exact 12,800-byte (400ms) trailing overlap (0x22) from chunk 1,
    // followed by the 10 new frames (32,000 bytes of 0x33).
    assert.equal(pcm2.length, 12800 + 32000);
    assert.ok(
      pcm2.subarray(0, 12800).every((b) => b === 0x22),
      "chunk 2 must begin with 400ms trailing PCM from chunk 1",
    );
    assert.ok(
      pcm2.subarray(12800).every((b) => b === 0x33),
      "new speech frames must follow the overlap cleanly",
    );
    assert.deepEqual(finals, [
      "In supervised learning we use gradient descent",
      "to minimize the loss function",
    ]);
  } finally {
    await chunks.cleanup();
    fake.restore();
  }
});

test("parseTranscribeResponse distinguishes normal silence from blocked and abnormal empty responses", () => {
  // Normal silence
  assert.deepEqual(
    parseTranscribeResponse({
      candidates: [{ finishReason: "STOP", content: { parts: [{ text: "" }] } }],
    }),
    { ok: true, text: "" },
  );

  // Normal transcript via audioTranscription
  assert.deepEqual(
    parseTranscribeResponse({
      candidates: [
        {
          finishReason: "STOP",
          content: { parts: [{ audioTranscription: { text: "Hello class" } }] },
        },
      ],
    }),
    { ok: true, text: "Hello class" },
  );

  // Prompt blocked by safety -> 422 non-retryable
  const promptBlocked = parseTranscribeResponse({
    promptFeedback: { blockReason: "SAFETY" },
    candidates: [],
  });
  assert.equal(promptBlocked.ok, false);
  assert.equal(promptBlocked.status, 422);
  assert.equal(promptBlocked.retryable, false);

  // Candidate blocked by safety / recitation -> 422 non-retryable
  for (const reason of ["SAFETY", "RECITATION", "PROHIBITED_CONTENT"]) {
    const blocked = parseTranscribeResponse({
      candidates: [{ finishReason: reason }],
    });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.status, 422);
    assert.equal(blocked.retryable, false);
  }

  // MAX_TOKENS / OTHER / missing candidate / empty malformed -> 502 retryable
  for (const payload of [
    { candidates: [] },
    { candidates: [{ finishReason: "MAX_TOKENS" }] },
    { candidates: [{ finishReason: "OTHER" }] },
    { candidates: [{}] },
  ]) {
    const abnormal = parseTranscribeResponse(payload);
    assert.equal(abnormal.ok, false);
    assert.equal(abnormal.status, 502);
    assert.equal(abnormal.retryable, true);
  }
});

test("GeminiFailoverController switches from Live to Chunked on token 503 without losing mic capture, then recovers to Live via bounded probe in strict segment order", async () => {
  const fake = setupFakeBrowser();
  const modeEvents = [];
  const finals = [];
  const probeDelays = [];
  let tokenCalls = 0;
  let allowLiveRecovery = false;
  let resolveSlowChunk;
  const slowChunkStarted = new Promise((r) => {
    resolveSlowChunk = r;
  });
  let finishSlowChunk;

  const controller = new GeminiFailoverController(
    {
      token: async () => {
        tokenCalls++;
        if (!allowLiveRecovery) {
          const err = new Error("Gemini：服务暂时不可用（503）。");
          err.status = 503;
          throw err;
        }
        return {
          token: "recovered-token",
          model: "gemini-3.5-transcribe-live",
          config: {},
        };
      },
      transcribe: () =>
        new Promise((resolve) => {
          resolveSlowChunk();
          finishSlowChunk = resolve;
        }),
      onFinal: (text) => finals.push(text),
      onInterim() {},
      onState() {},
      onLevel() {},
      onError() {},
      onModeChange: (m) => modeEvents.push(m),
    },
    {
      preferredMode: "live",
      probeIntervalsMs: [10, 20, 40],
      maxProbes: 3,
      sleep: async (ms, signal) => {
        probeDelays.push(ms);
        await new Promise((resolve) => {
          const t = setTimeout(resolve, 15);
          signal.addEventListener(
            "abort",
            () => {
              clearTimeout(t);
              resolve();
            },
            { once: true },
          );
        });
      },
    },
  );

  try {
    await controller.start();
    assert.equal(fake.getUserMediaCalls, 1, "mic should only be opened once on startup failover");
    assert.equal(fake.track.stopped, false, "mic stays active across failover");
    assert.equal(controller.isFallbackActive, true);
    assert.equal(modeEvents.at(-1).activeMode, "chunks");
    assert.equal(modeEvents.at(-1).fallbackActive, true);

    // Emit speech in fallback Chunked mode so a chunk is in-flight when recovery happens
    fake.sendSpeechFrames(60, 0x11);
    await slowChunkStarted;

    // Now allow Live probe to succeed on the next probe attempt
    allowLiveRecovery = true;
    await new Promise((r) => setTimeout(r, 60));

    assert.equal(controller.isFallbackActive, false, "should recover to Live");
    assert.equal(modeEvents.at(-1).activeMode, "live");
    assert.equal(modeEvents.at(-1).fallbackActive, false);
    assert.ok(probeDelays.length >= 1 && probeDelays.length <= 3);
    assert.equal(fake.getUserMediaCalls, 1, "mic must be handed back without reopening");
    assert.equal(fake.track.stopped, false);

    // Emit a Live final WHILE the previous chunked job is still draining
    const recoveredSocket = fake.sockets.at(-1);
    recoveredSocket.message({
      serverContent: { inputTranscription: { text: "Live segment after recovery" } },
    });
    await tick();
    assert.deepEqual(
      finals,
      [],
      "Live final must wait until pending chunked job drains to preserve order",
    );

    // Finish draining the chunked job -> chunked final emits FIRST, then Live final
    finishSlowChunk("Chunked segment before recovery");
    await tick();
    await tick();

    assert.deepEqual(finals, [
      "Chunked segment before recovery",
      "Live segment after recovery",
    ]);
    assert.ok(tokenCalls >= 2);
  } finally {
    await controller.cleanup();
    fake.restore();
  }
});

test("GeminiFailoverController fails over on Live reconnect exhaustion and preserves buffered PCM frames", async () => {
  const fake = setupFakeBrowser();
  const modeEvents = [];
  const finals = [];
  let tokenCalls = 0;

  const controller = new GeminiFailoverController(
    {
      token: async () => {
        tokenCalls++;
        if (tokenCalls === 1) {
          return {
            token: "initial-token",
            model: "gemini-3.5-transcribe-live",
            config: {},
          };
        }
        const err = new Error("Gemini：服务暂时不可用（503）。");
        err.status = 503;
        throw err;
      },
      transcribe: async (audio) => {
        assert.ok(Buffer.from(audio, "base64").length > 44);
        return "Buffered speech during reconnect";
      },
      onFinal: (text) => finals.push(text),
      onInterim() {},
      onState() {},
      onLevel() {},
      onError() {},
      onModeChange: (m) => modeEvents.push(m),
    },
    {
      preferredMode: "live",
      maxProbes: 0,
    },
  );

  try {
    await controller.start();
    // Trigger unexpected WebSocket drop -> Live enters reconnect loop (3 attempts)
    fake.sockets[0].close();
    // Send speech frames during the reconnect window
    fake.sendSpeechFrames(15, 0x44);

    // Wait for reconnect attempts (0ms + 1000ms + 2000ms = ~3s) to exhaust and hand off
    const deadline = Date.now() + 5000;
    while (!controller.isFallbackActive && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }

    assert.equal(controller.isFallbackActive, true);
    assert.equal(fake.getUserMediaCalls, 1, "switching to Chunked must not reopen microphone");
    assert.equal(fake.track.stopped, false, "mic must remain active on reconnect failover");
    assert.equal(modeEvents.at(-1).activeMode, "chunks");

    // Stop flushes the buffered speech from the reconnect window into Chunked transcription
    await controller.stop();
    assert.deepEqual(finals, ["Buffered speech during reconnect"]);
  } finally {
    await controller.cleanup();
    fake.restore();
  }
});

test("GeminiFailoverController fails fast on Live auth error without fallback and never probes in manual Chunked mode", async () => {
  const fake = setupFakeBrowser();
  const modeEvents = [];
  let transcribeCalls = 0;
  let probeSleeps = 0;

  const authController = new GeminiFailoverController(
    {
      token: async () => {
        const err = new Error("Gemini：密钥无效或没有模型访问权限（401）。");
        err.status = 401;
        throw err;
      },
      transcribe: async () => {
        transcribeCalls++;
        return "should not run";
      },
      onFinal() {},
      onInterim() {},
      onState() {},
      onLevel() {},
      onError() {},
      onModeChange: (m) => modeEvents.push(m),
    },
    {
      preferredMode: "live",
      sleep: async () => {
        probeSleeps++;
      },
    },
  );

  try {
    await assert.rejects(() => authController.start(), /401|密钥无效/);
    assert.equal(authController.isFallbackActive, false);
    assert.equal(transcribeCalls, 0);
    assert.equal(probeSleeps, 0);
    assert.equal(
      fake.getUserMediaCalls,
      0,
      "mic must not be opened when initial token fails with auth error",
    );
    assert.equal(fake.audio, undefined);
  } finally {
    await authController.cleanup();
    fake.restore();
  }

  // Manual Chunked mode must never invoke token() or Live probes
  const fakeManual = setupFakeBrowser();
  let tokenCalls = 0;
  let manualProbeSleeps = 0;
  const manualController = new GeminiFailoverController(
    {
      token: async () => {
        tokenCalls++;
        return { token: "x", model: "m", config: {} };
      },
      transcribe: async () => "Manual chunk",
      onFinal() {},
      onInterim() {},
      onState() {},
      onLevel() {},
      onError() {},
    },
    {
      preferredMode: "chunks",
      sleep: async () => {
        manualProbeSleeps++;
      },
    },
  );
  try {
    await manualController.start();
    await tick();
    assert.equal(tokenCalls, 0);
    assert.equal(manualProbeSleeps, 0);
    assert.equal(manualController.isFallbackActive, false);
    await manualController.stop();
  } finally {
    await manualController.cleanup();
    fakeManual.restore();
  }
});

test("GeminiFailoverController aborts in-flight token on cleanup without fallback and deduplicates concurrent stop()", async (t) => {
  // 1. Cleanup during slow token() aborts AbortSignal, does not open mic, and does not trigger fallback.
  const fakeAbort = setupFakeBrowser();
  let capturedSignal;
  const modeEvents = [];
  const abortController = new GeminiFailoverController(
    {
      token: (signal) => {
        capturedSignal = signal;
        return new Promise(() => {});
      },
      transcribe: async () => "should not run",
      onFinal() {},
      onInterim() {},
      onState() {},
      onLevel() {},
      onError() {},
      onModeChange: (m) => modeEvents.push(m),
    },
    { preferredMode: "live", maxProbes: 0 },
  );
  try {
    const startPromise = abortController.start();
    await tick();
    assert.ok(capturedSignal instanceof AbortSignal);
    assert.equal(capturedSignal.aborted, false);
    assert.equal(fakeAbort.getUserMediaCalls, 0);

    await abortController.cleanup();
    await assert.rejects(startPromise, /连接已取消/);

    assert.equal(capturedSignal.aborted, true);
    assert.equal(abortController.isFallbackActive, false);
    assert.equal(fakeAbort.getUserMediaCalls, 0);
    assert.equal(modeEvents.at(-1).activeMode, "live");
  } finally {
    await abortController.cleanup();
    fakeAbort.restore();
  }

  // 2. Concurrent stop() calls share a single in-flight stop promise and emit "stopped" once.
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const fakeStop = setupFakeBrowser();
  const states = [];
  const stopController = new GeminiFailoverController(
    {
      token: async () => ({
        token: "concurrent-stop-token",
        model: "gemini-3.5-transcribe-live",
        config: {},
      }),
      transcribe: async () => "",
      onFinal() {},
      onInterim() {},
      onState: (s) => states.push(s),
      onLevel() {},
      onError() {},
    },
    { preferredMode: "live", maxProbes: 0 },
  );
  try {
    await stopController.start();
    let firstDone = false;
    let secondDone = false;
    const stop1 = stopController.stop().then(() => {
      firstDone = true;
    });
    const stop2 = stopController.stop().then(() => {
      secondDone = true;
    });

    t.mock.timers.tick(80);
    await tick();
    t.mock.timers.tick(1000);
    await tick();
    assert.equal(firstDone, false);
    assert.equal(secondDone, false);

    t.mock.timers.tick(500);
    await Promise.all([stop1, stop2]);
    assert.equal(firstDone, true);
    assert.equal(secondDone, true);
    assert.equal(
      states.filter((s) => s === "stopped").length,
      1,
      "concurrent stop() must only emit stopped once",
    );
  } finally {
    await stopController.cleanup();
    fakeStop.restore();
  }
});

test("GeminiFailoverController ignores late malformed and error frames from draining old socket after goAway handoff without falling back or reopening mic", async () => {
  const fake = setupFakeBrowser();
  const modeEvents = [];
  const finals = [];
  const errors = [];
  let tokenCalls = 0;
  let transcribeCalls = 0;

  const controller = new GeminiFailoverController(
    {
      token: async () => {
        tokenCalls++;
        return {
          token: `handoff-token-${tokenCalls}`,
          model: "gemini-3.5-transcribe-live",
          config: {},
        };
      },
      transcribe: async () => {
        transcribeCalls++;
        return "should not fall back";
      },
      onFinal: (text) => finals.push(text),
      onInterim() {},
      onState() {},
      onLevel() {},
      onError: (msg) => {
        if (msg) errors.push(msg);
      },
      onModeChange: (m) => modeEvents.push(m),
    },
    { preferredMode: "live", maxProbes: 0 },
  );

  try {
    await controller.start();
    assert.equal(fake.sockets.length, 1);
    assert.equal(fake.getUserMediaCalls, 1);
    const oldSocket = fake.sockets[0];

    // Trigger goAway handoff to establish a new Live socket while oldSocket enters draining.
    oldSocket.message({ goAway: { timeLeft: "5s" } });
    await tick();
    await tick();
    assert.equal(fake.sockets.length, 2, "goAway must open a replacement Live socket");
    const newSocket = fake.sockets[1];
    assert.equal(controller.isFallbackActive, false);
    assert.ok(
      oldSocket.sent.some((m) => m.realtimeInput?.audioStreamEnd === true),
      "old socket should enter draining state after handoff",
    );

    // Late malformed frame and server error frame arrive on the draining old socket.
    oldSocket.onmessage?.({ data: "{not-valid-json" });
    oldSocket.message({ error: { message: "late draining socket error" } });
    await tick();
    await tick();

    assert.equal(
      controller.isFallbackActive,
      false,
      "draining old socket errors must not trigger fallback on the healthy new socket",
    );
    assert.equal(transcribeCalls, 0, "chunked transcription must not start");
    assert.equal(
      fake.getUserMediaCalls,
      1,
      "microphone must not be reopened or re-acquired",
    );
    assert.equal(fake.track.stopped, false, "microphone track must stay active");
    assert.deepEqual(errors, [], "no error should be surfaced to the user");
    assert.equal(newSocket.readyState, 1, "new Live socket must remain open");
    assert.equal(modeEvents.at(-1).activeMode, "live");

    // Verify new Live socket continues receiving audio and emitting finals normally.
    const sentBefore = newSocket.sent.length;
    fake.sendSpeechFrames(3, 0x22);
    assert.ok(
      newSocket.sent.length > sentBefore,
      "audio frames must continue flowing to the new Live socket",
    );
    newSocket.message({
      serverContent: {
        inputTranscription: { text: "New connection continues normally." },
      },
    });
    await tick();
    assert.deepEqual(
      finals,
      [],
      "new socket final stays queued while draining old socket remains open",
    );

    // Closing old draining socket afterward flushes deferred finals without disrupting the new socket.
    oldSocket.close();
    await tick();
    assert.deepEqual(finals, ["New connection continues normally."]);
    oldSocket.onmessage?.({ data: "{late-after-close" });
    await tick();
    assert.equal(controller.isFallbackActive, false);
    assert.equal(fake.getUserMediaCalls, 1);
    assert.equal(newSocket.readyState, 1);
    assert.deepEqual(errors, []);

    await controller.stop();
  } finally {
    await controller.cleanup();
    fake.restore();
  }
});

test("Unified 480-frame ring buffer does not fall back at >80 frames during standby handoff, and triggers fallback only when ringBufferCapacity is exceeded without dropping PCM", async () => {
  // 1. Default 480-frame capacity: 100 offline speech frames (>80) must NOT trigger fallback;
  //    standby socket takes over and flushes all 100 frames to Live.
  const fake = setupFakeBrowser();
  let tokenCalls = 0;
  let releaseStandbyToken;
  let transcribeCalls = 0;
  const controller = new GeminiFailoverController(
    {
      token: async () => {
        tokenCalls++;
        if (tokenCalls === 2) {
          await new Promise((r) => {
            releaseStandbyToken = r;
          });
        }
        return {
          token: `ring-tok-${tokenCalls}`,
          model: "gemini-3.5-transcribe-live",
          config: {},
        };
      },
      transcribe: async () => {
        transcribeCalls++;
        return "should not fall back";
      },
      onFinal() {},
      onInterim() {},
      onState() {},
      onLevel() {},
      onError() {},
    },
    { preferredMode: "live", maxProbes: 0 },
  );

  try {
    await controller.start();
    const primary = fake.sockets[0];
    primary.message({ goAway: { timeLeft: "5s" } });
    await tick();
    primary.close();
    await tick();

    // Buffer 100 speech frames (> old 80-frame threshold, < 480-frame ring buffer).
    fake.sendSpeechFrames(100, 0x33);
    assert.equal(
      controller.isFallbackActive,
      false,
      "100 buffered frames (< 480) must not prematurely trigger fallback",
    );
    assert.equal(transcribeCalls, 0);

    // Standby completes setup and flushes all 100 buffered frames.
    releaseStandbyToken();
    await tick();
    await tick();
    const standby = fake.sockets[1];
    assert.ok(standby, "standby socket must be established");
    const flushedAudio = standby.sent.filter((m) => m.realtimeInput?.audio);
    assert.equal(
      flushedAudio.length,
      100,
      "all 100 buffered frames must flush to standby without fallback",
    );
    assert.equal(controller.isFallbackActive, false);
    assert.equal(transcribeCalls, 0);
    await controller.stop();
  } finally {
    releaseStandbyToken?.();
    await controller.cleanup();
    fake.restore();
  }

  // 2. Exceeding ringBufferCapacity while offline triggers fallback and hands off all unsent PCM frames.
  const fakeOverflow = setupFakeBrowser();
  let overflowTokenCalls = 0;
  let standbySignal;
  const wavPayloads = [];
  const overflowController = new GeminiFailoverController(
    {
      token: async (signal) => {
        overflowTokenCalls++;
        if (overflowTokenCalls >= 2) {
          standbySignal = signal;
          await new Promise(() => {});
        }
        return {
          token: "overflow-tok-1",
          model: "gemini-3.5-transcribe-live",
          config: {},
        };
      },
      transcribe: async (audio) => {
        wavPayloads.push(Buffer.from(audio, "base64"));
        return "Overflow handoff speech";
      },
      onFinal() {},
      onInterim() {},
      onState() {},
      onLevel() {},
      onError() {},
    },
    {
      preferredMode: "live",
      maxProbes: 0,
      liveOptions: { ringBufferCapacity: 10 },
      chunkOptions: { overlapMs: 0 },
    },
  );

  try {
    await overflowController.start();
    const primary = fakeOverflow.sockets[0];
    primary.message({ goAway: { timeLeft: "5s" } });
    await tick();
    primary.close();
    await tick();

    // Push exactly capacity (10 frames) -> stays buffered, no fallback yet.
    fakeOverflow.sendSpeechFrames(10, 0x55);
    assert.equal(overflowController.isFallbackActive, false);

    // 11th frame exceeds capacity -> aborts standby and hands off all 11 unsent frames to Chunked.
    fakeOverflow.sendSpeechFrames(1, 0x66);
    assert.equal(overflowController.isFallbackActive, true);
    assert.equal(
      standbySignal?.aborted,
      true,
      "in-flight standby must be aborted when buffer capacity triggers fallback",
    );

    await overflowController.stop();
    const totalPcmBytes = wavPayloads.reduce(
      (sum, wav) => sum + Math.max(0, wav.length - 44),
      0,
    );
    assert.equal(
      totalPcmBytes,
      11 * 3200,
      "all 11 unsent PCM frames must be handed off to Chunked without loss",
    );
  } finally {
    await overflowController.cleanup();
    fakeOverflow.restore();
  }
});

test("Fallback after standby handoff or partial flush hands off only unsent PCM frames without duplicating audio sent to standby", async () => {
  // Case A: Standby flushes 5 buffered frames successfully, then drops and falls back with 3 new frames.
  const fakeA = setupFakeBrowser();
  let tokenCallsA = 0;
  let releaseStandbyA;
  const wavPayloadsA = [];
  const controllerA = new GeminiFailoverController(
    {
      token: async () => {
        tokenCallsA++;
        if (tokenCallsA === 1) {
          return {
            token: "tok-a-1",
            model: "gemini-3.5-transcribe-live",
            config: {},
          };
        }
        if (tokenCallsA === 2) {
          await new Promise((r) => {
            releaseStandbyA = r;
          });
          return {
            token: "tok-a-2",
            model: "gemini-3.5-transcribe-live",
            config: {},
          };
        }
        const err = new Error("Gemini：服务暂时不可用（503）。");
        err.status = 503;
        throw err;
      },
      transcribe: async (audio) => {
        wavPayloadsA.push(Buffer.from(audio, "base64"));
        return "Unsent tail only";
      },
      onFinal() {},
      onInterim() {},
      onState() {},
      onLevel() {},
      onError() {},
    },
    {
      preferredMode: "live",
      maxProbes: 0,
      liveOptions: {
        reconnectBaseDelayMs: 0,
        reconnectMaxDelayMs: 0,
        sleep: async () => tick(),
      },
      chunkOptions: { overlapMs: 0 },
    },
  );

  try {
    await controllerA.start();
    const primary = fakeA.sockets[0];
    primary.message({ goAway: { timeLeft: "5s" } });
    await tick();
    primary.close();
    await tick();

    // 5 frames with marker 0x11 buffered while standby is establishing.
    fakeA.sendSpeechFrames(5, 0x11);
    releaseStandbyA();
    await tick();
    await tick();

    const standby = fakeA.sockets[1];
    assert.equal(
      standby.sent.filter((m) => m.realtimeInput?.audio).length,
      5,
      "standby must flush the 5 buffered 0x11 frames",
    );

    // Standby disconnects; 3 NEW frames with marker 0x22 arrive while offline; reconnect fails -> fallback.
    standby.close();
    await tick();
    fakeA.sendSpeechFrames(3, 0x22);

    const deadline = Date.now() + 2000;
    while (!controllerA.isFallbackActive && Date.now() < deadline) {
      await tick();
    }
    assert.equal(controllerA.isFallbackActive, true);

    await controllerA.stop();
    assert.equal(wavPayloadsA.length, 1);
    const pcmA = wavPayloadsA[0].subarray(44);
    assert.equal(
      pcmA.length,
      3 * 3200,
      "Chunked queue must receive only the 3 unsent frames, not the 5 already sent to standby",
    );
    assert.ok(
      pcmA.every((b) => b === 0x22),
      "handed-off PCM must contain exclusively the 0x22 unsent frames",
    );
  } finally {
    releaseStandbyA?.();
    await controllerA.cleanup();
    fakeA.restore();
  }

  // Case B: Standby fails partway through flushing 6 buffered frames (2 sent, 4 failed) ->
  //         fallback hands off ONLY the 4 unsent frames.
  const fakeB = setupFakeBrowser();
  let tokenCallsB = 0;
  let releaseStandbyB;
  const wavPayloadsB = [];
  const controllerB = new GeminiFailoverController(
    {
      token: async () => {
        tokenCallsB++;
        if (tokenCallsB === 1) {
          return {
            token: "tok-b-1",
            model: "gemini-3.5-transcribe-live",
            config: {},
          };
        }
        if (tokenCallsB === 2) {
          await new Promise((r) => {
            releaseStandbyB = r;
          });
          return {
            token: "tok-b-2",
            model: "gemini-3.5-transcribe-live",
            config: {},
          };
        }
        const err = new Error("Gemini：服务暂时不可用（503）。");
        err.status = 503;
        throw err;
      },
      transcribe: async (audio) => {
        wavPayloadsB.push(Buffer.from(audio, "base64"));
        return "Unsent remainder";
      },
      onFinal() {},
      onInterim() {},
      onState() {},
      onLevel() {},
      onError() {},
    },
    {
      preferredMode: "live",
      maxProbes: 0,
      liveOptions: {
        reconnectBaseDelayMs: 0,
        reconnectMaxDelayMs: 0,
        sleep: async () => tick(),
      },
      chunkOptions: { overlapMs: 0 },
    },
  );

  try {
    await controllerB.start();
    const primary = fakeB.sockets[0];
    primary.message({ goAway: { timeLeft: "5s" } });
    await tick();
    primary.close();
    await tick();

    // Buffer 6 frames with distinct byte markers 0x31..0x36.
    for (let i = 0; i < 6; i++) {
      fakeB.sendSpeechFrames(1, 0x31 + i);
    }

    // Intercept standby WebSocket send so setup + first 2 audio packets succeed, then 3rd throws.
    const OriginalWS = globalThis.WebSocket;
    let audioSends = 0;
    globalThis.WebSocket = class PartialFailWebSocket extends OriginalWS {
      send(data) {
        const parsed = JSON.parse(data);
        if (parsed.realtimeInput?.audio) {
          audioSends++;
          if (audioSends > 2) {
            throw new Error("socket write failed mid-flush");
          }
        }
        return super.send(data);
      }
    };

    releaseStandbyB();
    await tick();
    await tick();
    globalThis.WebSocket = OriginalWS;

    const standby = fakeB.sockets[1];
    assert.equal(
      standby.sent.filter((m) => m.realtimeInput?.audio).length,
      2,
      "only first 2 frames should have been sent to standby",
    );

    // Standby closes -> reconnect fails -> fallback must hand off ONLY the 4 unsent frames (0x33..0x36).
    standby.close();
    const deadline = Date.now() + 2000;
    while (!controllerB.isFallbackActive && Date.now() < deadline) {
      await tick();
    }
    assert.equal(controllerB.isFallbackActive, true);

    await controllerB.stop();
    assert.equal(wavPayloadsB.length, 1);
    const pcmB = wavPayloadsB[0].subarray(44);
    assert.equal(
      pcmB.length,
      4 * 3200,
      "only the 4 unsent frames should be handed off to Chunked",
    );
    const markers = [0, 1, 2, 3].map((idx) => pcmB[idx * 3200]);
    assert.deepEqual(
      markers,
      [0x33, 0x34, 0x35, 0x36],
      "handed-off frames must exclude 0x31 and 0x32 already sent to standby",
    );
  } finally {
    releaseStandbyB?.();
    await controllerB.cleanup();
    fakeB.restore();
  }
});

test("GeminiFailoverController.stop() when primary is offline and standby is establishing handles both timely flush and timeout while clearing interim and resetting fallback state", async () => {
  // Subcase A: Standby finishes in time during stop() -> flushes buffered audio, delivers final, clears interim.
  const fakeFlush = setupFakeBrowser();
  let tokenCountA = 0;
  let releaseStandbyA;
  let transcribeCallsA = 0;
  const finalsA = [];
  const interimsA = [];
  const statesA = [];
  const errorsA = [];
  const modeEventsA = [];

  const controllerA = new GeminiFailoverController(
    {
      token: async () => {
        tokenCountA++;
        if (tokenCountA === 2) {
          await new Promise((r) => {
            releaseStandbyA = r;
          });
        }
        return {
          token: `stop-standby-a-${tokenCountA}`,
          model: "gemini-3.5-transcribe-live",
          config: {},
        };
      },
      transcribe: async () => {
        transcribeCallsA++;
        return "should not fall back during stop";
      },
      onFinal: (text) => finalsA.push(text),
      onInterim: (text) => interimsA.push(text),
      onState: (s) => statesA.push(s),
      onLevel() {},
      onError: (e) => {
        if (e) errorsA.push(e);
      },
      onModeChange: (m) => modeEventsA.push(m),
    },
    {
      preferredMode: "live",
      maxProbes: 0,
      liveOptions: { finalizationTimeoutMs: 120, reconnectFlushTimeoutMs: 500 },
    },
  );

  try {
    await controllerA.start();
    const primary = fakeFlush.sockets[0];
    primary.message({
      serverContent: { interimInputTranscription: { text: "partial before drop" } },
    });
    await tick();

    primary.message({ goAway: { timeLeft: "5s" } });
    await tick();
    primary.close();
    await tick();

    fakeFlush.sendSpeechFrames(4, 0x41);
    const stopPromise = controllerA.stop();
    await new Promise((r) => setTimeout(r, 90));
    assert.equal(fakeFlush.track.stopped, true);

    releaseStandbyA();
    await tick();
    await tick();
    const standby = fakeFlush.sockets[1];
    assert.ok(standby, "standby socket must complete during stop()");
    standby.message({
      serverContent: {
        inputTranscription: { text: "Flushed standby final", finished: true },
        turnComplete: true,
      },
    });

    await stopPromise;
    assert.equal(
      standby.sent.filter((m) => m.realtimeInput?.audio).length,
      4,
      "all 4 buffered frames must flush to standby before stop",
    );
    assert.ok(
      finalsA.includes("Flushed standby final"),
      "final emitted from standby during stop() must be delivered through controller",
    );
    assert.equal(interimsA.at(-1), "", "interim must be cleared on stop");
    assert.equal(controllerA.isFallbackActive, false);
    assert.equal(modeEventsA.at(-1).fallbackActive, false);
    assert.equal(
      statesA.filter((s) => s === "stopped").length,
      1,
      "stopped must be emitted once",
    );
    assert.equal(transcribeCallsA, 0, "stop() must not trigger chunked fallback");
    assert.deepEqual(errorsA, []);
  } finally {
    releaseStandbyA?.();
    await controllerA.cleanup();
    fakeFlush.restore();
  }

  // Subcase B: Standby times out during stop() -> aborts standby, surfaces error, clears interim, resets fallback state.
  const fakeTimeout = setupFakeBrowser();
  let tokenCountB = 0;
  let standbySignalB;
  let transcribeCallsB = 0;
  const interimsB = [];
  const statesB = [];
  const errorsB = [];
  const modeEventsB = [];

  const controllerB = new GeminiFailoverController(
    {
      token: async (signal) => {
        tokenCountB++;
        if (tokenCountB >= 2) {
          standbySignalB = signal;
          await new Promise(() => {});
        }
        return {
          token: "stop-standby-b-1",
          model: "gemini-3.5-transcribe-live",
          config: {},
        };
      },
      transcribe: async () => {
        transcribeCallsB++;
        return "should not fall back during stop";
      },
      onFinal() {},
      onInterim: (text) => interimsB.push(text),
      onState: (s) => statesB.push(s),
      onLevel() {},
      onError: (e) => {
        if (e) errorsB.push(e);
      },
      onModeChange: (m) => modeEventsB.push(m),
    },
    {
      preferredMode: "live",
      maxProbes: 0,
      liveOptions: { finalizationTimeoutMs: 50, reconnectFlushTimeoutMs: 80 },
    },
  );

  try {
    await controllerB.start();
    const primary = fakeTimeout.sockets[0];
    primary.message({ goAway: { timeLeft: "5s" } });
    await tick();
    primary.close();
    await tick();

    fakeTimeout.sendSpeechFrames(4, 0x42);
    await controllerB.stop();

    assert.equal(
      standbySignalB?.aborted,
      true,
      "standby token fetch must be aborted on stop timeout",
    );
    assert.equal(fakeTimeout.track.stopped, true);
    assert.equal(
      errorsB.length,
      1,
      "controller must surface error when buffered speech cannot flush on stop timeout",
    );
    assert.match(errorsB[0], /语音/);
    assert.equal(interimsB.at(-1), "", "interim must be cleared on stop timeout");
    assert.equal(controllerB.isFallbackActive, false);
    assert.equal(modeEventsB.at(-1).fallbackActive, false);
    assert.equal(
      statesB.filter((s) => s === "stopped").length,
      1,
      "stopped must be emitted once",
    );
    assert.equal(transcribeCallsB, 0, "stop timeout must not trigger chunked fallback");
  } finally {
    await controllerB.cleanup();
    fakeTimeout.restore();
  }
});

test("computeBackoffDelay grows exponentially with non-zero jitter", () => {
  const d0 = computeBackoffDelay(0, {
    baseDelayMs: 200,
    maxDelayMs: 5000,
    jitterRatio: 0.25,
    random: () => 0.5,
  });
  const d1 = computeBackoffDelay(1, {
    baseDelayMs: 200,
    maxDelayMs: 5000,
    jitterRatio: 0.25,
    random: () => 0.5,
  });
  const d2 = computeBackoffDelay(2, {
    baseDelayMs: 200,
    maxDelayMs: 5000,
    jitterRatio: 0.25,
    random: () => 0.5,
  });
  assert.ok(d0 > 0 && d1 > d0 && d2 > d1);
});

test("UI wiring decouples ConnectionSettings mode switching from translationPending and shows fallback badge", async () => {
  const [pageSource, settingsSource, hookSource] = await Promise.all([
    readFile(new URL("../app/page.tsx", import.meta.url), "utf8"),
    readFile(
      new URL("../components/connection-settings.tsx", import.meta.url),
      "utf8",
    ),
    readFile(new URL("../hooks/use-classroom.ts", import.meta.url), "utf8"),
  ]);

  // ConnectionSettings receives locked={recording} and typed providerLockReason
  assert.match(
    pageSource,
    /<ConnectionSettings[\s\S]*locked=\{recording\}[\s\S]*providerLockReason=\{[\s\S]*c\.translationPending > 0[\s\S]*\}/,
  );
  // Recording mode select uses disabled={locked}, NOT translationDisabled
  assert.match(
    settingsSource,
    /id=\{modeId\}\s+disabled=\{locked\}/,
  );
  // Session badge renders fallback state
  assert.match(pageSource, /badge-fallback/);
  assert.match(pageSource, /自动降级 · 分段/);
  // useClassroom wires GeminiFailoverController, usage callbacks, classroomId, and cancels probes on manual chunks selection
  assert.match(hookSource, /new GeminiFailoverController\(/);
  assert.match(hookSource, /onUsage:\s*\(usageEvent\)\s*=>/);
  assert.match(hookSource, /classroomId:\s*id/);
  assert.match(hookSource, /cancelProbes\(\)/);
});

test("GeminiFailoverController attributes and deduplicates usage across Live -> Chunked failover -> Live recovery and transcribe route", async () => {
  const fake = setupFakeBrowser();
  const classroomId = "11111111-1111-4111-8111-111111111111";
  const liveModelInitial = "gemini-live-initial";
  const liveModelRecovered = "gemini-live-recovered";
  const chunkModel = "gemini-2.5-flash-chunked";
  const timeline = [];
  const liveUsageReports = [];
  const finals = [];
  const modeEvents = [];
  let tokenCalls = 0;
  let releaseProbeSleep;
  const probeSleepReady = new Promise((r) => {
    releaseProbeSleep = r;
  });
  let continueProbe;
  const probeGate = new Promise((r) => {
    continueProbe = r;
  });

  recordedUsage.length = 0;
  const originalFetch = globalThis.fetch;
  let upstreamTranscribeCalls = 0;
  globalThis.fetch = async (url, init) => {
    const urlStr = String(url);
    assert.match(urlStr, /generativelanguage\.googleapis\.com\/v1beta\/models\//);
    upstreamTranscribeCalls++;
    assert.ok(init?.body, "transcribe request must send upstream payload");
    return new Response(
      JSON.stringify({
        candidates: [
          {
            finishReason: "STOP",
            content: { parts: [{ text: "Chunked fallback sentence." }] },
          },
        ],
        usageMetadata: {
          promptTokenCount: 200,
          candidatesTokenCount: 25,
          totalTokenCount: 225,
          promptTokensDetails: [{ modality: "AUDIO", tokenCount: 150 }],
        },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  };

  const controller = new GeminiFailoverController(
    {
      token: async () => {
        tokenCalls++;
        if (tokenCalls === 1) {
          return { token: "tok-live-1", model: liveModelInitial, config: {} };
        }
        return { token: "tok-live-2", model: liveModelRecovered, config: {} };
      },
      transcribe: async (audio, previousTranscript) => {
        const req = new Request("http://127.0.0.1:5173/api/gemini/transcribe", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "http://127.0.0.1:5173",
            "oai-authenticated-user-id": "test-user",
            "x-gemini-key": "test-key-1234",
          },
          body: JSON.stringify({
            audio,
            model: chunkModel,
            classroomId,
            ...(previousTranscript ? { previousTranscript } : {}),
          }),
        });
        const res = await transcribePost(req);
        assert.equal(res.status, 200);
        const body = await res.json();
        return body.text;
      },
      onFinal: (text) => finals.push(text),
      onInterim: () => {},
      onState: () => {},
      onLevel: () => {},
      onError: () => {},
      onModeChange: (state) => {
        modeEvents.push(state);
        timeline.push(`mode:${state.activeMode}:${state.fallbackActive}`);
      },
      onUsage: (event) => {
        liveUsageReports.push({ classroomId, ...event });
        timeline.push(`usage:${event.model}:${event.promptTokens}`);
      },
    },
    {
      preferredMode: "live",
      probeIntervalsMs: [10],
      maxProbes: 2,
      liveOptions: { finalizationTimeoutMs: 40 },
      chunkOptions: { maxRetries: 0, sleep: async () => {} },
      sleep: async (_ms, signal) => {
        releaseProbeSleep();
        await Promise.race([
          probeGate,
          new Promise((resolve) =>
            signal.addEventListener("abort", resolve, { once: true }),
          ),
        ]);
      },
    },
  );

  try {
    // Phase 1: Initial Live connection accumulates unreported usage before failover.
    await controller.start();
    const initialSocket = fake.sockets[0];
    assert.ok(initialSocket);

    initialSocket.message({
      usageMetadata: {
        promptTokenCount: 100,
        candidatesTokenCount: 20,
        totalTokenCount: 120,
        promptTokensDetails: [{ modality: "AUDIO", tokenCount: 80 }],
      },
    });
    initialSocket.message({
      usageMetadata: {
        promptTokenCount: 60,
        candidatesTokenCount: 10,
        totalTokenCount: 70,
        promptTokensDetails: [{ modality: "AUDIO", tokenCount: 50 }],
      },
    });
    await tick();
    assert.equal(
      liveUsageReports.length,
      0,
      "unreported usage should stay buffered until flush/failover",
    );

    // Trigger direct failover via server error frame on active socket.
    initialSocket.message({ error: { message: "transient backend error" } });
    await tick();
    await probeSleepReady;

    assert.equal(controller.isFallbackActive, true);
    assert.equal(
      liveUsageReports.length,
      1,
      "failover must flush unreported usage from old Live connection once",
    );
    assert.equal(liveUsageReports[0].classroomId, classroomId);
    assert.equal(liveUsageReports[0].endpoint, "gemini_live");
    assert.equal(liveUsageReports[0].model, liveModelInitial);
    assert.equal(liveUsageReports[0].promptTokens, 160);
    assert.equal(liveUsageReports[0].completionTokens, 30);
    assert.equal(liveUsageReports[0].totalTokens, 190);
    assert.equal(liveUsageReports[0].audioTokens, 130);

    // Verify usage was flushed BEFORE mode switched to chunks.
    const flushIdx = timeline.indexOf(`usage:${liveModelInitial}:160`);
    const fallbackModeIdx = timeline.indexOf("mode:chunks:true");
    assert.ok(
      flushIdx !== -1 && fallbackModeIdx !== -1 && flushIdx < fallbackModeIdx,
      `expected old Live usage flush before fallback mode switch, got timeline=${JSON.stringify(timeline)}`,
    );

    // Phase 2: Chunked fallback transcribes speech and records gemini_transcribe usage with classroomId.
    fake.sendSpeechFrames(5, 0x33);
    fake.sendSilenceFrames(12);
    for (let i = 0; i < 20 && recordedUsage.length === 0; i++) {
      await tick();
    }
    assert.equal(upstreamTranscribeCalls, 1);
    assert.equal(recordedUsage.length, 1);
    assert.equal(recordedUsage[0].classroomId, classroomId);
    assert.equal(recordedUsage[0].endpoint, "gemini_transcribe");
    assert.equal(recordedUsage[0].provider, "gemini");
    assert.equal(recordedUsage[0].model, chunkModel);
    assert.deepEqual(recordedUsage[0].usage, {
      promptTokens: 200,
      completionTokens: 25,
      totalTokens: 225,
      reasoningTokens: null,
      audioTokens: 150,
    });
    assert.deepEqual(finals, ["Chunked fallback sentence."]);

    // Phase 3: Background probe succeeds and recovers Live mode.
    continueProbe();
    for (let i = 0; i < 30 && controller.isFallbackActive; i++) {
      await tick();
    }
    assert.equal(controller.isFallbackActive, false);
    assert.equal(
      liveUsageReports.length,
      1,
      "recovery handoff must not duplicate old Live usage",
    );

    const recoveredSocket = fake.sockets[1];
    assert.ok(recoveredSocket);
    recoveredSocket.message({
      usageMetadata: {
        promptTokenCount: 90,
        candidatesTokenCount: 15,
        totalTokenCount: 105,
        promptTokensDetails: [{ modality: "AUDIO", tokenCount: 70 }],
      },
    });
    recoveredSocket.message({
      usageMetadata: {
        promptTokenCount: 40,
        candidatesTokenCount: 5,
        totalTokenCount: 45,
        promptTokensDetails: [{ modality: "AUDIO", tokenCount: 30 }],
      },
    });
    await tick();

    // Stop and cleanup must flush recovered Live usage exactly once (no double-counting).
    await controller.stop();
    await controller.cleanup();

    assert.equal(
      liveUsageReports.length,
      2,
      "must record exactly two Live usage reports (pre-failover and post-recovery)",
    );
    assert.equal(liveUsageReports[1].classroomId, classroomId);
    assert.equal(liveUsageReports[1].endpoint, "gemini_live");
    assert.equal(liveUsageReports[1].model, liveModelRecovered);
    assert.equal(liveUsageReports[1].promptTokens, 130);
    assert.equal(liveUsageReports[1].completionTokens, 20);
    assert.equal(liveUsageReports[1].totalTokens, 150);
    assert.equal(liveUsageReports[1].audioTokens, 100);
    assert.equal(
      recordedUsage.length,
      1,
      "chunked transcribe usage must not be duplicated on recovery or stop",
    );
  } finally {
    globalThis.fetch = originalFetch;
    await controller.cleanup();
    fake.restore();
  }
});

test("app/api/gemini/transcribe preserves parseTranscribeResponse and recordProviderUsage with classroomId on the same parsed response", async () => {
  recordedUsage.length = 0;
  const originalFetch = globalThis.fetch;
  const validAudio = "A".repeat(128);
  const classroomId = "22222222-2222-4222-8222-222222222222";

  const makeReq = () =>
    new Request("http://127.0.0.1:5173/api/gemini/transcribe", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "http://127.0.0.1:5173",
        "oai-authenticated-user-id": "test-user",
        "x-gemini-key": "test-key-1234",
      },
      body: JSON.stringify({
        audio: validAudio,
        model: "gemini-2.5-flash-chunked",
        classroomId,
      }),
    });

  try {
    // 1. Blocked SAFETY response -> 422 from parseTranscribeResponse, no usage recorded.
    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          candidates: [{ finishReason: "SAFETY" }],
          usageMetadata: { promptTokenCount: 50, totalTokenCount: 50 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    const safetyRes = await transcribePost(makeReq());
    assert.equal(safetyRes.status, 422);
    assert.equal(recordedUsage.length, 0);

    // 2. MAX_TOKENS response -> 502 retryable from parseTranscribeResponse, no usage recorded.
    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          candidates: [
            {
              finishReason: "MAX_TOKENS",
              content: { parts: [{ text: "truncated" }] },
            },
          ],
          usageMetadata: { promptTokenCount: 50, totalTokenCount: 50 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    const maxTokRes = await transcribePost(makeReq());
    assert.equal(maxTokRes.status, 502);
    assert.equal(recordedUsage.length, 0);

    // 3. Normal silence (finishReason STOP, empty text) -> 200 { text: "" } and records usage with classroomId.
    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          candidates: [{ finishReason: "STOP", content: { parts: [] } }],
          usageMetadata: {
            promptTokenCount: 40,
            candidatesTokenCount: 0,
            totalTokenCount: 40,
            promptTokensDetails: [{ modality: "AUDIO", tokenCount: 32 }],
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    const silenceRes = await transcribePost(makeReq());
    assert.equal(silenceRes.status, 200);
    assert.deepEqual(await silenceRes.json(), { text: "" });
    assert.equal(recordedUsage.length, 1);
    assert.equal(recordedUsage[0].classroomId, classroomId);
    assert.equal(recordedUsage[0].endpoint, "gemini_transcribe");
    assert.equal(recordedUsage[0].usage.audioTokens, 32);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("GeminiFailoverController does not call onError on enterFallback, emits exhausted after 5 failed probes, and allows manual retryLiveNow handoff without losing buffered audio", async () => {
  const fake = setupFakeBrowser();
  const modeEvents = [];
  const errors = [];
  const finals = [];
  let tokenCalls = 0;
  let allowLiveRecovery = false;
  let slowChunkStartedResolve;
  const slowChunkStarted = new Promise((r) => {
    slowChunkStartedResolve = r;
  });
  let finishSlowChunk;

  const controller = new GeminiFailoverController(
    {
      token: async () => {
        tokenCalls++;
        if (!allowLiveRecovery) {
          const err = new Error("Gemini：服务暂时不可用（503）。");
          err.status = 503;
          throw err;
        }
        return {
          token: "manual-recovered-token",
          model: "gemini-3.5-transcribe-live",
          config: {},
        };
      },
      transcribe: () =>
        new Promise((resolve) => {
          slowChunkStartedResolve();
          finishSlowChunk = resolve;
        }),
      onFinal: (text) => finals.push(text),
      onInterim() {},
      onState() {},
      onLevel() {},
      onError: (msg) => {
        if (msg) errors.push(msg);
      },
      onModeChange: (m) => modeEvents.push(m),
    },
    {
      preferredMode: "live",
      probeIntervalsMs: [1, 1, 1, 1, 1],
      maxProbes: 5,
      sleep: async () => {
        await tick();
      },
    },
  );

  try {
    await controller.start();
    assert.equal(controller.isFallbackActive, true);
    assert.equal(
      errors.length,
      0,
      "automatic failover must not route notice through onError",
    );
    assert.ok(
      modeEvents.some(
        (m) =>
          m.activeMode === "chunks" &&
          m.fallbackActive === true &&
          m.probeState === "probing",
      ),
      "enterFallback should emit probeState: probing",
    );

    // Wait for all 5 background probes to exhaust.
    const deadline = Date.now() + 2000;
    while (
      controller.currentProbeState !== "exhausted" &&
      Date.now() < deadline
    ) {
      await new Promise((r) => setTimeout(r, 10));
    }

    assert.equal(controller.currentProbeState, "exhausted");
    assert.equal(controller.isFallbackActive, true);
    assert.equal(
      errors.length,
      0,
      "probe exhaustion must not emit destructive onError",
    );
    assert.equal(modeEvents.at(-1).probeState, "exhausted");
    assert.equal(modeEvents.at(-1).probeAttempt, 5);
    assert.equal(tokenCalls, 6, "1 initial + 5 background probe attempts");

    // Emit speech in chunked mode so a chunk is draining during manual retry handoff.
    fake.sendSpeechFrames(60, 0x11);
    await slowChunkStarted;

    // Trigger concurrent manual retryLiveNow calls once Live recovers.
    allowLiveRecovery = true;
    const [okA, okB] = await Promise.all([
      controller.retryLiveNow(),
      controller.retryLiveNow(),
    ]);
    assert.equal(okA, true);
    assert.equal(okB, true);
    assert.equal(
      tokenCalls,
      7,
      "concurrent retryLiveNow calls must share a single Live connection check",
    );
    assert.equal(controller.isFallbackActive, false);
    assert.equal(controller.currentProbeState, "idle");
    assert.equal(
      fake.getUserMediaCalls,
      1,
      "manual retryLiveNow must hand off existing mic without reopening",
    );
    assert.ok(
      modeEvents.some((m) => m.probeState === "manual_retrying"),
      "manual retry must emit manual_retrying while connecting",
    );
    assert.equal(modeEvents.at(-1).activeMode, "live");
    assert.equal(modeEvents.at(-1).probeState, "idle");

    // Live final emitted while chunked job drains must preserve segment order.
    const recoveredSocket = fake.sockets.at(-1);
    recoveredSocket.message({
      serverContent: {
        inputTranscription: { text: "Live segment after manual retry" },
      },
    });
    await tick();
    assert.deepEqual(finals, []);

    finishSlowChunk("Chunked segment before manual retry");
    await tick();
    await tick();
    assert.deepEqual(finals, [
      "Chunked segment before manual retry",
      "Live segment after manual retry",
    ]);
  } finally {
    await controller.cleanup();
    fake.restore();
  }
});

test("GeminiFailoverController emits auth_failed when background probe or manual retry hits isAuthFailure", async () => {
  const fake = setupFakeBrowser();
  const modeEvents = [];
  const errors = [];
  let tokenCalls = 0;

  const controller = new GeminiFailoverController(
    {
      token: async () => {
        tokenCalls++;
        if (tokenCalls === 1) {
          const err = new Error("Gemini：服务暂时不可用（503）。");
          err.status = 503;
          throw err;
        }
        const authErr = new Error("Gemini：密钥无效或没有模型访问权限（401）。");
        authErr.status = 401;
        throw authErr;
      },
      transcribe: async () => "Chunked fallback",
      onFinal() {},
      onInterim() {},
      onState() {},
      onLevel() {},
      onError: (msg) => {
        if (msg) errors.push(msg);
      },
      onModeChange: (m) => modeEvents.push(m),
    },
    {
      preferredMode: "live",
      probeIntervalsMs: [1, 1, 1, 1, 1],
      maxProbes: 5,
      sleep: async () => {
        await tick();
      },
    },
  );

  try {
    await controller.start();
    const deadline = Date.now() + 2000;
    while (
      controller.currentProbeState !== "auth_failed" &&
      Date.now() < deadline
    ) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(controller.currentProbeState, "auth_failed");
    assert.equal(controller.isFallbackActive, true);
    assert.equal(
      tokenCalls,
      2,
      "probing must stop immediately after first auth failure",
    );
    assert.equal(errors.length, 0);
    assert.equal(modeEvents.at(-1).probeState, "auth_failed");
  } finally {
    await controller.cleanup();
    fake.restore();
  }
});

test("GeminiFailoverController guards retryLiveNow during an in-flight background probe and aborts sleeping probe timers", async () => {
  const fake = setupFakeBrowser();
  let tokenCalls = 0;
  let releaseInFlightProbe;
  const inFlightProbeStarted = new Promise((r) => {
    releaseInFlightProbe = r;
  });
  let finishInFlightProbe;
  let sleepAbortCount = 0;

  const controller = new GeminiFailoverController(
    {
      token: async () => {
        tokenCalls++;
        if (tokenCalls === 1) {
          const err = new Error("503");
          err.status = 503;
          throw err;
        }
        if (tokenCalls === 2) {
          releaseInFlightProbe();
          return await new Promise((_, reject) => {
            finishInFlightProbe = () => {
              const err = new Error("503");
              err.status = 503;
              reject(err);
            };
          });
        }
        return {
          token: "manual-ok",
          model: "gemini-3.5-transcribe-live",
          config: {},
        };
      },
      transcribe: async () => "",
      onFinal() {},
      onInterim() {},
      onState() {},
      onLevel() {},
      onError() {},
    },
    {
      preferredMode: "live",
      probeIntervalsMs: [1, 60000],
      maxProbes: 2,
      sleep: (ms, signal) => {
        if (ms <= 1) return tick();
        return new Promise((resolve) => {
          const onAbort = () => {
            sleepAbortCount++;
            resolve();
          };
          if (signal.aborted) {
            onAbort();
            return;
          }
          signal.addEventListener("abort", onAbort, { once: true });
        });
      },
    },
  );

  try {
    await controller.start();
    await inFlightProbeStarted;

    // While background probe connectOnly() is in flight, retryLiveNow must return false without starting a second connection.
    const blocked = await controller.retryLiveNow();
    assert.equal(blocked, false);
    assert.equal(tokenCalls, 2);

    // Finish the in-flight probe with 503 -> loop enters second sleep (60s).
    finishInFlightProbe();
    await tick();
    await tick();

    // Now manual retryLiveNow aborts the sleeping probe timer and connects cleanly.
    const recovered = await controller.retryLiveNow();
    assert.equal(recovered, true);
    assert.equal(sleepAbortCount, 1, "pending probe timer must be aborted");
    assert.equal(controller.isFallbackActive, false);
    assert.equal(controller.currentProbeState, "idle");
  } finally {
    await controller.cleanup();
    fake.restore();
  }
});

test("GeminiFailoverController guards retryLiveNow until delayed chunks.start() mic permission resolves", async () => {
  const fake = setupFakeBrowser();
  const states = [];
  const modeEvents = [];
  let tokenCalls = 0;
  let releaseGetUserMedia;
  const originalGetUserMedia = navigator.mediaDevices.getUserMedia;
  let getUserMediaStartedResolve;
  const getUserMediaStarted = new Promise((r) => {
    getUserMediaStartedResolve = r;
  });
  navigator.mediaDevices.getUserMedia = async () => {
    getUserMediaStartedResolve();
    await new Promise((resolve) => {
      releaseGetUserMedia = resolve;
    });
    return originalGetUserMedia();
  };

  const controller = new GeminiFailoverController(
    {
      token: async () => {
        tokenCalls++;
        if (tokenCalls === 1) {
          const err = new Error("Gemini：服务暂时不可用（503）。");
          err.status = 503;
          throw err;
        }
        return {
          token: "recovered-after-mic-ready",
          model: "gemini-3.5-transcribe-live",
          config: {},
        };
      },
      transcribe: async () => "Chunked fallback",
      onFinal() {},
      onInterim() {},
      onState: (s) => states.push(s),
      onLevel() {},
      onError() {},
      onModeChange: (m) => modeEvents.push(m),
    },
    {
      preferredMode: "live",
      maxProbes: 0,
    },
  );

  try {
    const startPromise = controller.start();
    await getUserMediaStarted;

    // Fallback mode is active, but chunks.start() is still awaiting mic permission.
    assert.equal(controller.isFallbackActive, true);
    assert.equal(states.at(-1), "connecting");

    // Manual retry MUST be rejected while mic startup is still pending.
    const earlyRetry = await controller.retryLiveNow();
    assert.equal(
      earlyRetry,
      false,
      "retryLiveNow must return false before chunks.start() finishes",
    );
    assert.equal(
      tokenCalls,
      1,
      "early retry must not attempt a Live connection while mic permission is pending",
    );
    assert.equal(fake.sockets.length, 0);

    // Resolve mic permission -> chunks.start() completes and capture becomes live.
    releaseGetUserMedia();
    await startPromise;
    assert.equal(fake.getUserMediaCalls, 1);
    assert.equal(fake.track.stopped, false, "mic must stay running after startup");
    assert.equal(states.at(-1), "live");

    // Now manual retry succeeds and hands off the active mic to Live without releasing it.
    const recovered = await controller.retryLiveNow();
    assert.equal(recovered, true);
    assert.equal(controller.isFallbackActive, false);
    assert.equal(fake.getUserMediaCalls, 1, "mic must be handed off without reopening");
    assert.equal(
      fake.track.stopped,
      false,
      "mic must remain active after handoff to Live",
    );

    const liveSocket = fake.sockets.at(-1);
    assert.ok(liveSocket);
    const sentBefore = liveSocket.sent.length;
    fake.sendSpeechFrames(3, 0x22);
    assert.ok(
      liveSocket.sent.length > sentBefore,
      "speech frames after handoff must stream into active Live socket",
    );
  } finally {
    await controller.cleanup();
    fake.restore();
  }
});

test("GeminiFailoverController preserves strict segment order across repeated failovers and retries during a slow drain", async () => {
  const fake = setupFakeBrowser();
  const finals = [];
  let tokenCalls = 0;
  let allowLive = false;
  const transcribeResolvers = [];

  const controller = new GeminiFailoverController(
    {
      token: async () => {
        tokenCalls++;
        if (!allowLive) {
          const err = new Error("Gemini：服务暂时不可用（503）。");
          err.status = 503;
          throw err;
        }
        return {
          token: `live-token-${tokenCalls}`,
          model: "gemini-3.5-transcribe-live",
          config: {},
        };
      },
      transcribe: () =>
        new Promise((resolve) => {
          transcribeResolvers.push(resolve);
        }),
      onFinal: (text) => finals.push(text),
      onInterim() {},
      onState() {},
      onLevel() {},
      onError() {},
    },
    {
      preferredMode: "live",
      maxProbes: 0,
      liveOptions: { finalizationTimeoutMs: 20 },
    },
  );

  try {
    // Fallback 1 starts and queues slow chunk A.
    await controller.start();
    assert.equal(controller.isFallbackActive, true);
    fake.sendSpeechFrames(60, 0x11);
    await tick();
    assert.equal(transcribeResolvers.length, 1, "chunk A should be in flight");
    const resolveA = transcribeResolvers[0];

    // Manual retry 1 succeeds while A is still pending; Live 1 emits final B (deferred).
    allowLive = true;
    assert.equal(await controller.retryLiveNow(), true);
    const liveSocket1 = fake.sockets.at(-1);
    liveSocket1.message({
      serverContent: { inputTranscription: { text: "B: live after retry 1" } },
    });
    await tick();
    assert.deepEqual(finals, [], "B must remain deferred behind slow chunk A");

    // Second fallback while A is STILL pending -> chunks2 queues chunk C.
    liveSocket1.message({ error: { message: "transient error 2" } });
    await tick();
    assert.equal(controller.isFallbackActive, true);
    fake.sendSpeechFrames(60, 0x22);
    await tick();
    assert.equal(transcribeResolvers.length, 2, "chunk C should be in flight");
    const resolveC = transcribeResolvers[1];

    // Manual retry 2 succeeds while A and C are pending; Live 2 emits final D (deferred).
    assert.equal(await controller.retryLiveNow(), true);
    const liveSocket2 = fake.sockets.at(-1);
    liveSocket2.message({
      serverContent: { inputTranscription: { text: "D: live after retry 2" } },
    });
    await tick();
    assert.deepEqual(finals, [], "D must remain deferred behind A, B, and C");

    // Chunk C finishes BEFORE chunk A -> must NOT emit out of order ahead of A and B.
    resolveC("C: chunked fallback 2");
    await tick();
    await tick();
    assert.deepEqual(
      finals,
      [],
      "C must stay buffered behind slow chunk A and deferred Live final B",
    );

    // Chunk A finishes -> A, B, C, D must flush in strict chronological order.
    resolveA("A: chunked fallback 1");
    await tick();
    await tick();
    assert.deepEqual(finals, [
      "A: chunked fallback 1",
      "B: live after retry 1",
      "C: chunked fallback 2",
      "D: live after retry 2",
    ]);
  } finally {
    await controller.cleanup();
    fake.restore();
  }
});

test("GeminiFailoverController stop() awaits all overlapping drains across repeated failovers and emits no late finals after stopped", async () => {
  const fake = setupFakeBrowser();
  const timeline = [];
  let tokenCalls = 0;
  let allowLive = false;
  const transcribeResolvers = [];

  const controller = new GeminiFailoverController(
    {
      token: async () => {
        tokenCalls++;
        if (!allowLive) {
          const err = new Error("503");
          err.status = 503;
          throw err;
        }
        return {
          token: `live-token-${tokenCalls}`,
          model: "gemini-3.5-transcribe-live",
          config: {},
        };
      },
      transcribe: () =>
        new Promise((resolve) => {
          transcribeResolvers.push(resolve);
        }),
      onFinal: (text) => timeline.push(`final:${text}`),
      onInterim() {},
      onState: (s) => {
        if (s === "stopped") timeline.push("state:stopped");
      },
      onLevel() {},
      onError() {},
    },
    {
      preferredMode: "live",
      maxProbes: 0,
      liveOptions: { finalizationTimeoutMs: 20 },
    },
  );

  try {
    // Fallback 1 -> slow chunk A
    await controller.start();
    fake.sendSpeechFrames(60, 0x11);
    await tick();
    const resolveA = transcribeResolvers[0];

    // Retry 1 -> Live final B deferred
    allowLive = true;
    assert.equal(await controller.retryLiveNow(), true);
    const liveSocket1 = fake.sockets.at(-1);
    liveSocket1.message({
      serverContent: { inputTranscription: { text: "B" } },
    });
    await tick();

    // Fallback 2 -> slow chunk C
    liveSocket1.message({ error: { message: "transient error 2" } });
    await tick();
    fake.sendSpeechFrames(60, 0x22);
    await tick();
    const resolveC = transcribeResolvers[1];

    // Retry 2 -> Live final D deferred
    assert.equal(await controller.retryLiveNow(), true);
    const liveSocket2 = fake.sockets.at(-1);
    liveSocket2.message({
      serverContent: { inputTranscription: { text: "D" } },
    });
    await tick();

    // Call stop() while BOTH A (older drain) and C (newer drain) are still pending.
    let stopResolved = false;
    const stopPromise = controller.stop().then(() => {
      stopResolved = true;
    });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(
      stopResolved,
      false,
      "stop() must wait for all earlier and newer draining chunks",
    );
    assert.deepEqual(timeline, []);

    // Resolve C first: still waiting for A.
    resolveC("C");
    await tick();
    await tick();
    assert.equal(stopResolved, false, "stop() must still wait for older drain A");
    assert.deepEqual(timeline, []);

    // Resolve A: A, B, C, D must all emit in order BEFORE state:stopped, and stop() resolves.
    resolveA("A");
    await stopPromise;
    assert.equal(stopResolved, true);
    assert.deepEqual(timeline, [
      "final:A",
      "final:B",
      "final:C",
      "final:D",
      "state:stopped",
    ]);
  } finally {
    await controller.cleanup();
    fake.restore();
  }
});

test("Failover UI wiring renders calm info bar retry/settings controls and keeps mobile fallback badge visible", async () => {
  const [pageSource, cssSource] = await Promise.all([
    readFile(new URL("../app/page.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/globals.css", import.meta.url), "utf8"),
  ]);

  assert.match(pageSource, /自动降级 · 分段转写（后台恢复已停止）/);
  assert.match(pageSource, /自动降级 · 分段转写（Live 认证失败，恢复已停止）/);
  assert.match(pageSource, /重试实时转写/);
  assert.match(pageSource, /打开连接设置/);
  assert.match(pageSource, /c\.retryLiveNow\(\)/);
  assert.match(
    pageSource,
    /c\.status === "live" \?\s*\(\s*<button[\s\S]*?capture-retry-btn/,
    "info bar manual retry button must be gated on c.status === 'live'",
  );
  assert.match(
    cssSource,
    /\.session-badges\s*>\s*span:last-child:not\(\.badge-fallback\)/,
  );
});

test("GeminiFailoverController queues new fallback chunk finals behind an active drain, preserves live finals, and discards queued finals on cleanup", async () => {
  const fake = setupFakeBrowser();
  const finals = [];
  let tokenCalls = 0;
  let allowLive = false;
  const transcribeResolvers = [];

  const controller = new GeminiFailoverController(
    {
      token: async () => {
        tokenCalls++;
        if (!allowLive) {
          const err = new Error("Gemini：服务暂时不可用（503）。");
          err.status = 503;
          throw err;
        }
        return {
          token: `live-token-${tokenCalls}`,
          model: "gemini-3.5-transcribe-live",
          config: {},
        };
      },
      transcribe: () =>
        new Promise((resolve) => {
          transcribeResolvers.push(resolve);
        }),
      onFinal: (text) => finals.push(text),
      onInterim() {},
      onState() {},
      onLevel() {},
      onError() {},
    },
    {
      preferredMode: "live",
      maxProbes: 0,
      liveOptions: { finalizationTimeoutMs: 20 },
    },
  );

  try {
    // 1. Initial fallback -> slow chunk A in flight.
    await controller.start();
    assert.equal(controller.isFallbackActive, true);
    fake.sendSpeechFrames(60, 0x11);
    await tick();
    assert.equal(transcribeResolvers.length, 1);
    const resolveA = transcribeResolvers[0];

    // 2. Recover to Live while chunk A is draining -> Live emits final B (queued behind A).
    allowLive = true;
    assert.equal(await controller.retryLiveNow(), true);
    const liveSocket = fake.sockets.at(-1);
    liveSocket.message({
      serverContent: { inputTranscription: { text: "B: live final", finished: true } },
    });
    await tick();
    assert.deepEqual(finals, []);

    // 3. Immediate re-fallback while chunk A is STILL draining -> chunks2 queues chunk C.
    liveSocket.message({ error: { message: "rapid drop" } });
    await tick();
    assert.equal(controller.isFallbackActive, true);
    fake.sendSpeechFrames(60, 0x22);
    await tick();
    assert.equal(transcribeResolvers.length, 2);
    const resolveC = transcribeResolvers[1];

    // 4. Chunk C from newer chunks2 resolves BEFORE draining chunk A -> must stay queued behind A and B.
    resolveC("C: rapid re-fallback chunk");
    await tick();
    await tick();
    assert.deepEqual(finals, []);

    // 5. Draining chunk A resolves -> A, B, C flush in strict chronological order.
    resolveA("A: draining chunk");
    await tick();
    await tick();
    assert.deepEqual(finals, [
      "A: draining chunk",
      "B: live final",
      "C: rapid re-fallback chunk",
    ]);

    // 6. Subsequent chunk D from active chunks2 emits directly once drain barrier clears.
    fake.sendSpeechFrames(60, 0x33);
    await tick();
    assert.equal(transcribeResolvers.length, 3);
    transcribeResolvers[2]("D: steady fallback chunk");
    await tick();
    await tick();
    assert.deepEqual(finals, [
      "A: draining chunk",
      "B: live final",
      "C: rapid re-fallback chunk",
      "D: steady fallback chunk",
    ]);
  } finally {
    await controller.cleanup();
    fake.restore();
  }

  // 7. Verify cleanup() discards all queued finals when disposed mid-drain.
  const fake2 = setupFakeBrowser();
  const finalsAfterCleanup = [];
  const resolvers2 = [];
  let allowLive2 = false;
  const controller2 = new GeminiFailoverController(
    {
      token: async () => {
        if (!allowLive2) {
          const err = new Error("503");
          err.status = 503;
          throw err;
        }
        return {
          token: "live-cleanup-token",
          model: "gemini-3.5-transcribe-live",
          config: {},
        };
      },
      transcribe: () =>
        new Promise((resolve) => {
          resolvers2.push(resolve);
        }),
      onFinal: (text) => finalsAfterCleanup.push(text),
      onInterim() {},
      onState() {},
      onLevel() {},
      onError() {},
    },
    {
      preferredMode: "live",
      maxProbes: 0,
      liveOptions: { finalizationTimeoutMs: 20 },
    },
  );
  try {
    await controller2.start();
    fake2.sendSpeechFrames(60, 0x44);
    await tick();
    allowLive2 = true;
    assert.equal(await controller2.retryLiveNow(), true);
    fake2.sockets.at(-1).message({
      serverContent: { inputTranscription: { text: "Queued live final", finished: true } },
    });
    await tick();
    assert.deepEqual(finalsAfterCleanup, []);

    await controller2.cleanup();
    resolvers2[0]("Late draining chunk after cleanup");
    await tick();
    await tick();
    assert.deepEqual(finalsAfterCleanup, []);
  } finally {
    await controller2.cleanup();
    fake2.restore();
  }
});

test("ConnectionSettings unlocks only Gemini API key, visibility toggle, and retry submit button during auth_failed recovery", async () => {
  const React = (await import("react")).default;
  const { renderToStaticMarkup } = await import("react-dom/server");
  const reactUrl = import.meta.resolve("react");
  const lucideUrl = import.meta.resolve("lucide-react");

  const uiStubUrl = asModule(`
    import React from ${JSON.stringify(reactUrl)};
    const pass = (tag) => ({ children, asChild, ...props }) =>
      asChild ? children : React.createElement(tag, props, children);
    export const DialogTitle = pass("h2");
    export const DialogDescription = pass("p");
    export const Collapsible = ({ children, ...props }) => React.createElement("div", props, children);
    export const CollapsibleTrigger = ({ children, asChild }) => asChild ? children : React.createElement("div", null, children);
    export const CollapsibleContent = ({ children, ...props }) => React.createElement("div", props, children);
    export const AlertDialog = ({ children }) => React.createElement("div", null, children);
    export const AlertDialogTrigger = ({ children, asChild }) => asChild ? children : React.createElement("div", null, children);
    export const AlertDialogContent = ({ children }) => React.createElement("div", null, children);
    export const AlertDialogHeader = pass("div");
    export const AlertDialogTitle = pass("h3");
    export const AlertDialogDescription = pass("p");
    export const AlertDialogFooter = pass("div");
    export const AlertDialogCancel = pass("button");
    export const AlertDialogAction = pass("button");
    export const Button = pass("button");
    export const buttonVariants = () => "btn";
    export const Field = pass("div");
    export const FieldLabel = pass("label");
    export const FieldDescription = pass("p");
    export const FieldError = ({ children, ...props }) => children ? React.createElement("p", props, children) : null;
  `);

  const translationConfigUrl = asModule(
    (await compile("../lib/translation-config.ts")).replace(
      'from "zod"',
      "from " + JSON.stringify(zodUrl),
    ),
  );
  const connectionPrefsUrl = asModule(
    (await compile("../lib/connection-preferences.ts")).replace(
      'from "./translation-config"',
      "from " + JSON.stringify(translationConfigUrl),
    ),
  );
  const keyPoolUrl = asModule(
    (await compile("../lib/translation-key-pool.ts")).replace(
      'from "./retry-after"',
      "from " + JSON.stringify(retryAfterUrl),
    ),
  );
  const clientStubUrl = asModule(`export async function api() { return { models: [] }; }`);

  let settingsSrc = await readFile(
    new URL("../components/connection-settings.tsx", import.meta.url),
    "utf8",
  );
  settingsSrc = settingsSrc
    .replace(/^"use client";\s*/m, "")
    .replaceAll('"react"', JSON.stringify(reactUrl))
    .replaceAll('"lucide-react"', JSON.stringify(lucideUrl))
    .replaceAll('"@/components/ui/dialog"', JSON.stringify(uiStubUrl))
    .replaceAll('"@/components/ui/collapsible"', JSON.stringify(uiStubUrl))
    .replaceAll('"@/components/ui/alert-dialog"', JSON.stringify(uiStubUrl))
    .replaceAll('"@/components/ui/button"', JSON.stringify(uiStubUrl))
    .replaceAll('"@/components/ui/field"', JSON.stringify(uiStubUrl))
    .replaceAll('"@/lib/connection-preferences"', JSON.stringify(connectionPrefsUrl))
    .replaceAll('"@/lib/translation-key-pool"', JSON.stringify(keyPoolUrl))
    .replaceAll('"@/lib/classroom-client"', JSON.stringify(clientStubUrl))
    .replaceAll('"@/lib/translation-config"', JSON.stringify(translationConfigUrl));

  const compiledSettings = ts.transpileModule(settingsSrc, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ES2022,
      jsx: ts.JsxEmit.React,
    },
  }).outputText;
  const { ConnectionSettings } = await import(
    asModule(`import React from ${JSON.stringify(reactUrl)};\n${compiledSettings}`)
  );

  const baseSettings = {
    geminiKey: "expired-key",
    deepseekKey: "sk-live-translation",
    translationKeys: ["sk-backup"],
    translationConcurrency: 2,
    translationStream: false,
    translationThinking: false,
    translationThinkingControl: false,
    translationUrl: "https://api.deepseek.com",
    translationProtocol: "deepseek",
    liveModel: "gemini-3.5-transcribe-live",
    translationModel: "deepseek-chat",
    deviceId: "mic-1",
    mode: "live",
    chunkModel: "gemini-3.5-transcribe",
  };

  // 1. Recovery mode (locked=true, geminiKeyRecovery=true)
  const recoveryHtml = renderToStaticMarkup(
    React.createElement(ConnectionSettings, {
      settings: baseSettings,
      configured: { gemini: false, deepseek: false },
      missingKeys: null,
      devices: [{ deviceId: "mic-1", label: "USB Mic" }],
      locked: true,
      translationLocked: true,
      geminiKeyRecovery: true,
      onApply: () => {},
      onClear: () => baseSettings,
    }),
  );

  assert.match(recoveryHtml, /当前正在分段转写录音中。可在此更新 Google AI Studio API Key，保存后将立即重试 Gemini Live 实时转写，无需停止听讲。/);
  assert.doesNotMatch(recoveryHtml, /请先停止听讲后再更改连接设置。/);
  assert.match(recoveryHtml, /其他连接设置与录音参数在听讲期间已锁定，如需修改请先停止听讲。/);
  // Gemini API key input is enabled
  const geminiInputMatch = recoveryHtml.match(/<input[^>]*id="[^"]*-gemini-key"[^>]*>/);
  assert.ok(geminiInputMatch, "Gemini API key input should render");
  assert.doesNotMatch(geminiInputMatch[0], /\bdisabled\b/);
  // Key visibility toggle button is enabled
  const toggleBtnMatch = recoveryHtml.match(/<button[^>]*class="key-visibility-btn"[^>]*>/);
  assert.ok(toggleBtnMatch, "Gemini key visibility toggle should render");
  assert.doesNotMatch(toggleBtnMatch[0], /\bdisabled\b/);
  // Translation fieldset, device selector, mode selector, and clear button remain disabled
  assert.match(recoveryHtml, /<fieldset class="translation-settings" disabled="">/);
  assert.match(recoveryHtml, /已锁定/);
  const deviceSelectMatch = recoveryHtml.match(/<select[^>]*id="[^"]*-device"[^>]*>/);
  assert.ok(deviceSelectMatch && /\bdisabled=""/.test(deviceSelectMatch[0]));
  const modeSelectMatch = recoveryHtml.match(/<select[^>]*id="[^"]*-mode"[^>]*>/);
  assert.ok(modeSelectMatch && /\bdisabled=""/.test(modeSelectMatch[0]));
  const clearBtnMatch = recoveryHtml.match(/<button[^>]*class="clear-settings-btn"[^>]*>/);
  assert.ok(clearBtnMatch && /\bdisabled=""/.test(clearBtnMatch[0]));
  // Primary submit button is enabled and relabeled
  const submitBtnMatch = recoveryHtml.match(/<button type="submit"[^>]*>[\s\S]*?<\/button>/);
  assert.ok(submitBtnMatch);
  assert.doesNotMatch(submitBtnMatch[0], /\bdisabled\b/);
  assert.match(submitBtnMatch[0], /保存密钥并重试实时转写/);

  // 2. Normal locked mode (locked=true, geminiKeyRecovery=false)
  const lockedHtml = renderToStaticMarkup(
    React.createElement(ConnectionSettings, {
      settings: baseSettings,
      configured: { gemini: false, deepseek: false },
      missingKeys: null,
      devices: [],
      locked: true,
      translationLocked: true,
      geminiKeyRecovery: false,
      onApply: () => {},
      onClear: () => baseSettings,
    }),
  );
  assert.doesNotMatch(lockedHtml, /当前正在分段转写录音中/);
  assert.match(lockedHtml, /请先停止听讲后再更改连接设置。/);
  const lockedGeminiInput = lockedHtml.match(/<input[^>]*id="[^"]*-gemini-key"[^>]*>/);
  assert.ok(lockedGeminiInput && /\bdisabled=""/.test(lockedGeminiInput[0]));
  const lockedToggleBtn = lockedHtml.match(/<button[^>]*class="key-visibility-btn"[^>]*>/);
  assert.ok(lockedToggleBtn && /\bdisabled=""/.test(lockedToggleBtn[0]));
  const lockedSubmitBtn = lockedHtml.match(/<button type="submit"[^>]*>[\s\S]*?<\/button>/);
  assert.ok(lockedSubmitBtn && /\bdisabled=""/.test(lockedSubmitBtn[0]));
  assert.match(lockedSubmitBtn[0], /保存并应用/);

  // 3. Unlocked mode ignores geminiKeyRecovery when recording is false
  const unlockedHtml = renderToStaticMarkup(
    React.createElement(ConnectionSettings, {
      settings: baseSettings,
      configured: { gemini: false, deepseek: false },
      missingKeys: null,
      devices: [],
      locked: false,
      translationLocked: false,
      geminiKeyRecovery: true,
      onApply: () => {},
      onClear: () => baseSettings,
    }),
  );
  assert.doesNotMatch(unlockedHtml, /当前正在分段转写录音中/);
  assert.doesNotMatch(unlockedHtml, /保存密钥并重试实时转写/);
  assert.match(unlockedHtml, /保存并应用/);
});

test("app/page.tsx wires geminiKeyRecovery, shared openConnectionSettings helper, and retryLiveNow on recovery apply", async () => {
  const pageSource = await readFile(
    new URL("../app/page.tsx", import.meta.url),
    "utf8",
  );

  // Scoped recovery flag computed from status === "live", fallbackActive, and auth_failed
  assert.match(
    pageSource,
    /geminiKeyRecovery\s*=\s*c\.status === "live"\s*&&\s*c\.fallbackActive\s*&&\s*c\.failoverProbeState === "auth_failed"/,
  );
  // Shared helper clears startPrompt, opens settings, and refreshes devices
  assert.match(
    pageSource,
    /function openConnectionSettings\(\)\s*\{\s*setStartPrompt\(null\);(?:\s*setSummarySettingsIntent\(false\);)?\s*setSettingsOpen\(true\);\s*void c\.refreshDevices\(\);\s*\}/,
  );
  // Header settings button and both failover recovery buttons use openConnectionSettings
  const openHelperMatches = pageSource.match(/onClick=\{openConnectionSettings\}/g) || [];
  assert.equal(
    openHelperMatches.length,
    3,
    "Header settings button and both failover recovery buttons must call openConnectionSettings",
  );
  // ConnectionSettings receives geminiKeyRecovery and recovery submit updates only geminiKey + retries Live
  assert.match(
    pageSource,
    /<ConnectionSettings[\s\S]*geminiKeyRecovery=\{geminiKeyRecovery\}[\s\S]*if \(geminiKeyRecovery\)\s*\{\s*c\.setSettings\(\{\s*\.\.\.c\.settings,\s*geminiKey:\s*nextSettings\.geminiKey,\s*\}\);\s*setSettingsOpen\(false\);\s*setStartPrompt\(null\);\s*void c\.retryLiveNow\(\);\s*return;\s*\}/,
  );
});

test("GeminiFailoverController retries Live with updated key after auth_failed without stopping chunked capture", async () => {
  const fake = setupFakeBrowser();
  const states = [];
  const modeEvents = [];
  const finals = [];
  const settingsRef = { current: { geminiKey: "expired-key" } };
  let tokenCalls = 0;

  const controller = new GeminiFailoverController(
    {
      token: async () => {
        tokenCalls++;
        if (tokenCalls === 1) {
          const err = new Error("Gemini: temporarily unavailable (503)");
          err.status = 503;
          throw err;
        }
        if (settingsRef.current.geminiKey !== "valid-recovered-key") {
          const err = new Error("API key invalid");
          err.status = 401;
          throw err;
        }
        return {
          token: "recovered-live-token",
          model: "gemini-3.5-transcribe-live",
          config: {},
        };
      },
      transcribe: async () => "Chunked speech while recovering.",
      onFinal: (text) => finals.push(text),
      onInterim() {},
      onState: (s) => states.push(s),
      onLevel() {},
      onError() {},
      onModeChange: (e) => modeEvents.push(e),
    },
    {
      preferredMode: "live",
      maxProbes: 3,
      probeBackoffBaseMs: 5,
      probeBackoffMaxMs: 10,
      probeJitterRatio: 0,
      sleep: async () => {},
      liveOptions: { finalizationTimeoutMs: 20 },
    },
  );

  try {
    await controller.start();
    const deadline = Date.now() + 2000;
    while (controller.currentProbeState !== "auth_failed" && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(controller.currentProbeState, "auth_failed");
    assert.equal(controller.isFallbackActive, true);
    assert.ok(!states.includes("stopped"));

    // Submitting another invalid key keeps chunked recording active and returns auth_failed
    settingsRef.current = { geminiKey: "still-invalid-key" };
    const failedRetry = await controller.retryLiveNow();
    assert.equal(failedRetry, false);
    assert.equal(controller.isFallbackActive, true);
    assert.equal(controller.currentProbeState, "auth_failed");
    assert.ok(!states.includes("stopped"));

    // Submitting a valid key completes Live handoff without stopping recording
    settingsRef.current = { geminiKey: "valid-recovered-key" };
    const recovered = await controller.retryLiveNow();
    assert.equal(recovered, true);
    assert.equal(controller.isFallbackActive, false);
    assert.equal(controller.currentProbeState, "idle");
    assert.ok(!states.includes("stopped"));
    assert.equal(modeEvents.at(-1).activeMode, "live");
    assert.equal(modeEvents.at(-1).fallbackActive, false);
  } finally {
    await controller.cleanup();
    fake.restore();
  }
});

test("GeminiFailoverController recovery probes time out stalled token requests within connectTimeoutMs, clean up candidate, and retry on next interval", async () => {
  const fake = setupFakeBrowser();
  const modeStates = [];
  const probeSignals = [];
  let tokenAttempts = 0;

  const controller = new GeminiFailoverController(
    {
      token: (signal) => {
        tokenAttempts++;
        if (tokenAttempts === 1) {
          // Initial live start fails transiently to enter chunked fallback.
          const err = new Error("503 Service Unavailable");
          err.status = 503;
          return Promise.reject(err);
        }
        probeSignals.push(signal);
        if (tokenAttempts === 2) {
          // First recovery probe stalls indefinitely; must time out within connectTimeoutMs.
          return new Promise(() => {});
        }
        // Second recovery probe succeeds.
        return Promise.resolve({
          token: "recovered-live-token",
          model: "gemini-3.5-transcribe-live",
          config: {},
        });
      },
      transcribe: async () => "fallback chunk",
      onFinal() {},
      onInterim() {},
      onState() {},
      onLevel() {},
      onError() {},
      onModeChange: (state) => modeStates.push(state),
    },
    {
      preferredMode: "live",
      probeIntervalsMs: [10, 10],
      maxProbes: 2,
      liveOptions: {
        connectTimeoutMs: 35,
        finalizationTimeoutMs: 20,
      },
      sleep: async () => {},
    },
  );

  try {
    await controller.start();
    assert.equal(controller.isFallbackActive, true);

    const deadline = performance.now() + 2000;
    while (controller.isFallbackActive && performance.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }

    assert.equal(
      controller.isFallbackActive,
      false,
      "expected second probe to recover to Live mode after first probe timed out",
    );
    assert.equal(tokenAttempts, 3);
    assert.equal(
      probeSignals[0]?.aborted,
      true,
      "stalled probe token signal must be aborted on connectTimeoutMs",
    );
    assert.equal(
      modeStates.some((s) => s.probeState === "auth_failed"),
      false,
      "token timeout must not be classified as auth_failed",
    );
    assert.equal(modeStates.at(-1)?.activeMode, "live");
  } finally {
    await controller.cleanup();
    fake.restore();
  }
});



test("Stopping during Live reconnect 80ms mic.flush() window blocks tryFallback, releases AudioContext/worklet/listeners/watchdogs, and reports unsent buffered PCM via onError", async () => {
  const windowListeners = new Map();
  const docListeners = new Map();
  let audioCloseCalls = 0;
  let workletDisconnectCalls = 0;
  let getUserMediaCalls = 0;

  const track = {
    stopped: false,
    onended: null,
    onmute: null,
    onunmute: null,
    stop() {
      this.stopped = true;
    },
  };
  const stream = { getTracks: () => [track], getAudioTracks: () => [track] };
  let audio;
  let capture;
  const sockets = [];
  let wsMode = "ok";

  class AudioContext {
    constructor() {
      audio = this; // eslint-disable-line @typescript-eslint/no-this-alias -- Capture fake browser instance.
      this.state = "running";
      this.sampleRate = 16000;
      this.destination = {};
      this.audioWorklet = { addModule: async () => {} };
    }
    createMediaStreamSource() {
      return { connect() {}, disconnect() {} };
    }
    createGain() {
      return { gain: { value: 0 }, connect() {}, disconnect() {} };
    }
    async resume() {}
    async close() {
      audioCloseCalls++;
      this.state = "closed";
    }
  }
  class AudioWorkletNode {
    constructor() {
      capture = this; // eslint-disable-line @typescript-eslint/no-this-alias -- Capture fake browser instance.
      this.port = {
        onmessage: null,
        postMessage(msg) {
          if (msg === "flush" && this.onmessage) {
            // Simulate trailing worklet PCM frames arriving during the 80ms flush window.
            const buf = new Uint8Array(3200);
            buf.fill(0x22);
            this.onmessage({
              data: { buffer: buf.buffer, rate: 16000, level: 0.03 },
            });
          }
        },
      };
    }
    connect() {}
    disconnect() {
      workletDisconnectCalls++;
    }
  }
  class WebSocket {
    static OPEN = 1;
    constructor(url) {
      this.url = url;
      this.readyState = 1;
      this.sent = [];
      sockets.push(this);
      if (wsMode === "fail-connect") {
        queueMicrotask(() => {
          this.readyState = 3;
          this.onerror?.();
        });
      } else {
        queueMicrotask(() => this.onopen?.());
      }
    }
    send(data) {
      const parsed = JSON.parse(data);
      this.sent.push(parsed);
      if (parsed.setup) {
        queueMicrotask(() =>
          this.onmessage?.({ data: JSON.stringify({ setupComplete: {} }) }),
        );
      }
    }
    close() {
      this.readyState = 3;
      this.onclose?.();
    }
  }

  const originals = {
    AudioContext: globalThis.AudioContext,
    AudioWorkletNode: globalThis.AudioWorkletNode,
    WebSocket: globalThis.WebSocket,
    window: globalThis.window,
    document: globalThis.document,
    navigator: Object.getOwnPropertyDescriptor(globalThis, "navigator"),
  };
  Object.assign(globalThis, {
    AudioContext,
    AudioWorkletNode,
    WebSocket,
    window: {
      addEventListener(type, fn) {
        if (!windowListeners.has(type)) windowListeners.set(type, new Set());
        windowListeners.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        windowListeners.get(type)?.delete(fn);
      },
    },
    document: {
      visibilityState: "visible",
      addEventListener(type, fn) {
        if (!docListeners.has(type)) docListeners.set(type, new Set());
        docListeners.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        docListeners.get(type)?.delete(fn);
      },
    },
  });
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      mediaDevices: {
        getUserMedia: async () => {
          getUserMediaCalls++;
          return stream;
        },
        addEventListener() {},
        removeEventListener() {},
      },
    },
  });

  const states = [];
  const errors = [];
  const healthEvents = [];
  let tokenCalls = 0;

  const controller = new GeminiFailoverController(
    {
      token: async () => {
        tokenCalls++;
        if (tokenCalls > 1) {
          const err = new Error("503 Service Unavailable");
          err.status = 503;
          throw err;
        }
        return {
          token: "live-token-1",
          model: "gemini-3.5-transcribe-live",
          config: {},
        };
      },
      transcribe: async () => "should-not-run",
      onFinal() {},
      onInterim() {},
      onState: (s) => states.push(s),
      onLevel() {},
      onError: (e) => errors.push(e),
      onCaptureHealth: (ev) => healthEvents.push(ev),
    },
    {
      preferredMode: "live",
      maxProbes: 3,
      probeIntervalsMs: [10],
      liveOptions: {
        ringBufferCapacity: 2,
        reconnectBaseDelayMs: 5,
        reconnectMaxDelayMs: 10,
        reconnectFlushTimeoutMs: 30,
        finalizationTimeoutMs: 20,
        micOptions: {
          stallThresholdMs: 20,
          stallCheckIntervalMs: 15,
        },
      },
    },
  );

  try {
    await controller.start();
    assert.equal(controller.lifecycleState, "live");
    assert.equal(getUserMediaCalls, 1);

    // Drop the active Live WebSocket so reconnect loop begins while offline.
    wsMode = "fail-connect";
    sockets[0].close();
    await tick();

    // Buffer offline PCM frames while reconnecting.
    const buf = new Uint8Array(3200);
    buf.fill(0x11);
    capture.port.onmessage({
      data: { buffer: buf.buffer, rate: 16000, level: 0.03 },
    });

    // Call stop() — during the 80ms mic.flush() window, extra frames exceed ringBufferCapacity
    // and reconnect attempts exhaust. tryFallback() MUST NOT fire.
    const stopPromise = controller.stop();
    assert.equal(controller.lifecycleState, "stopping");
    for (let i = 0; i < 4; i++) {
      const extra = new Uint8Array(3200);
      extra.fill(0x33);
      capture.port.onmessage({
        data: { buffer: extra.buffer, rate: 16000, level: 0.03 },
      });
    }
    await stopPromise;

    assert.equal(controller.lifecycleState, "stopped");
    assert.equal(controller.isFallbackActive, false);
    assert.equal(audioCloseCalls, 1, "AudioContext.close() must be called once");
    assert.equal(audio.state, "closed");
    assert.ok(
      workletDisconnectCalls >= 1,
      "AudioWorkletNode.disconnect() must be called",
    );
    assert.equal(track.stopped, true);
    const leakedWindowListeners = [...windowListeners.values()].reduce(
      (n, set) => n + set.size,
      0,
    );
    const leakedDocListeners = [...docListeners.values()].reduce(
      (n, set) => n + set.size,
      0,
    );
    assert.equal(leakedWindowListeners, 0, "no leaked window listeners");
    assert.equal(leakedDocListeners, 0, "no leaked document listeners");
    assert.ok(
      errors.some((msg) => msg.includes("未能发送")),
      `expected unsent-audio error warning, got: ${JSON.stringify(errors)}`,
    );
    assert.equal(
      states.filter((s) => s === "stopped").length,
      1,
      "stopped must be emitted exactly once",
    );

    // Calling stop() again after stopped must be a no-op without duplicate stopped emissions.
    await controller.stop();
    assert.equal(
      states.filter((s) => s === "stopped").length,
      1,
      "second stop() must not emit duplicate stopped",
    );

    // Verify zero post-stop watchdog health events after waiting > stallCheckIntervalMs.
    const healthCountAfterStop = healthEvents.length;
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(
      healthEvents.length,
      healthCountAfterStop,
      "zero post-stop watchdog callbacks expected",
    );
  } finally {
    await controller.cleanup();
    Object.assign(globalThis, {
      AudioContext: originals.AudioContext,
      AudioWorkletNode: originals.AudioWorkletNode,
      WebSocket: originals.WebSocket,
      window: originals.window,
      document: originals.document,
    });
    if (originals.navigator) {
      Object.defineProperty(globalThis, "navigator", originals.navigator);
    } else {
      delete globalThis.navigator;
    }
  }
});

test("Rejected onFallback handoff during stopping releases handoff.mic immediately and emits unsent bufferedPcm error", async () => {
  const errors = [];
  let micReleased = 0;
  const controller = new GeminiFailoverController(
    {
      token: async () => ({
        token: "unused",
        model: "gemini-3.5-transcribe-live",
        config: {},
      }),
      transcribe: async () => "",
      onFinal() {},
      onInterim() {},
      onState() {},
      onLevel() {},
      onError: (e) => errors.push(e),
    },
    { preferredMode: "live" },
  );

  // Move controller into stopping state and invoke rejectFallbackHandoff path via enterFallback.
  controller.state = "stopping";
  const fakeMic = {
    isRunning: () => true,
    async release() {
      micReleased++;
    },
  };
  await controller.enterFallback({
    mic: fakeMic,
    bufferedPcm: [{ bytes: new Uint8Array(3200), rawLevel: 0.05, at: 100 }],
    reason: "offline",
  });

  assert.equal(micReleased, 1, "rejected handoff must release handoff.mic immediately");
  assert.ok(
    errors.some((msg) => msg.includes("未能发送")),
    "rejected handoff with bufferedPcm must report unsent audio via onError",
  );
  await controller.cleanup();
});

test("Internal chunked stop during fallback (mic disconnect, 180s MAX_BUFFERED_BYTES ceiling, and chunk auth failure) cancels pending probes immediately and never emits live after stopped", async () => {
  // Scenario 1: Mic disconnect (track.onended) during fallback
  {
    const fake = setupFakeBrowser();
    const states = [];
    const errors = [];
    const probeSignals = [];
    const probeResolvers = [];
    let allowLive = false;

    const controller = new GeminiFailoverController(
      {
        token: async () => {
          if (!allowLive) {
            const err = new Error("503");
            err.status = 503;
            throw err;
          }
          return {
            token: "live-probe-token",
            model: "gemini-3.5-transcribe-live",
            config: {},
          };
        },
        transcribe: async () => "chunk text",
        onFinal() {},
        onInterim() {},
        onState: (s) => states.push(s),
        onLevel() {},
        onError: (e) => errors.push(e),
      },
      {
        preferredMode: "live",
        maxProbes: 3,
        probeIntervalsMs: [1000],
        sleep: (_ms, signal) => {
          probeSignals.push(signal);
          return new Promise((resolve) => {
            signal.addEventListener("abort", () => resolve(), { once: true });
            probeResolvers.push(resolve);
          });
        },
      },
    );

    try {
      await controller.start();
      assert.equal(controller.lifecycleState, "fallback");
      assert.equal(probeSignals.length, 1);
      assert.equal(probeSignals[0].aborted, false);

      const socketsBeforeDisconnect = fake.sockets.length;
      allowLive = true;

      // Trigger microphone disconnect while probe is sleeping.
      fake.track.onended?.();
      assert.equal(
        probeSignals[0].aborted,
        true,
        "mic disconnect must abort pending probe immediately",
      );

      // Wait for chunks.stop() (80ms mic.flush) to finish and emit stopped.
      await new Promise((r) => setTimeout(r, 120));
      assert.equal(controller.lifecycleState, "stopped");
      assert.equal(controller.isFallbackActive, false);
      assert.equal(states.at(-1), "stopped");

      // Resolving probe sleep must NOT open a Live socket or emit live.
      probeResolvers.forEach((r) => r());
      await tick();
      await tick();
      assert.equal(
        fake.sockets.length,
        socketsBeforeDisconnect,
        "no orphaned Live WebSocket may open after mic disconnect",
      );
      assert.equal(states.at(-1), "stopped");
      assert.equal(
        states.filter((s) => s === "stopped").length,
        1,
        "stopped must be emitted once",
      );
    } finally {
      await controller.cleanup();
      fake.restore();
    }
  }

  // Scenario 2: 180-second MAX_BUFFERED_BYTES ceiling during fallback
  {
    const fake = setupFakeBrowser();
    const states = [];
    const errors = [];
    const probeSignals = [];
    const transcribeResolvers = [];
    let allowLive = false;

    const controller = new GeminiFailoverController(
      {
        token: async () => {
          if (!allowLive) {
            const err = new Error("503");
            err.status = 503;
            throw err;
          }
          return {
            token: "live-probe-token-ceiling",
            model: "gemini-3.5-transcribe-live",
            config: {},
          };
        },
        transcribe: () =>
          new Promise((resolve) => {
            transcribeResolvers.push(resolve);
          }),
        onFinal() {},
        onInterim() {},
        onState: (s) => states.push(s),
        onLevel() {},
        onError: (e) => errors.push(e),
      },
      {
        preferredMode: "live",
        maxProbes: 3,
        probeIntervalsMs: [1000],
        chunkOptions: { coalesce: false },
        sleep: (_ms, signal) => {
          probeSignals.push(signal);
          return new Promise((resolve) => {
            signal.addEventListener("abort", () => resolve(), { once: true });
          });
        },
      },
    );

    try {
      await controller.start();
      assert.equal(controller.lifecycleState, "fallback");
      assert.equal(probeSignals.length, 1);
      const socketsBeforeCeiling = fake.sockets.length;
      allowLive = true;

      // Push > 180 seconds of PCM (> 5_760_000 bytes; each frame is 3200 bytes = 0.1s).
      // Stop as soon as MAX_BUFFERED_BYTES releases the mic (which clears capture.port.onmessage).
      for (
        let frame = 0;
        frame < 2400 && typeof fake.capture.port.onmessage === "function";
        frame++
      ) {
        fake.sendSpeechFrames(1, 0x15);
      }

      // Probe must be cancelled immediately upon hitting MAX_BUFFERED_BYTES, even before pump drains!
      assert.equal(
        probeSignals[0].aborted,
        true,
        "MAX_BUFFERED_BYTES ceiling must cancel pending probe immediately",
      );
      assert.equal(fake.audio.state, "closed", "mic must be released on ceiling");
      assert.ok(
        errors.some((e) => e.includes("暂停采集")),
        "ceiling error must be surfaced",
      );

      // Drain all queued transcribe jobs so internal stopped fires.
      while (transcribeResolvers.length > 0) {
        const resolve = transcribeResolvers.shift();
        resolve("drained");
        await tick();
      }
      await tick();

      assert.equal(controller.lifecycleState, "stopped");
      assert.equal(controller.isFallbackActive, false);
      assert.equal(states.at(-1), "stopped");
      assert.equal(
        fake.sockets.length,
        socketsBeforeCeiling,
        "no orphaned Live WebSocket may open on ceiling stop",
      );
    } finally {
      while (transcribeResolvers.length > 0) transcribeResolvers.shift()("");
      await controller.cleanup();
      fake.restore();
    }
  }

  // Scenario 3: Chunk auth failure (401) during fallback
  {
    const fake = setupFakeBrowser();
    const states = [];
    const errors = [];
    const probeSignals = [];
    let allowLive = false;

    const controller = new GeminiFailoverController(
      {
        token: async () => {
          if (!allowLive) {
            const err = new Error("503");
            err.status = 503;
            throw err;
          }
          return {
            token: "live-probe-token-auth",
            model: "gemini-3.5-transcribe-live",
            config: {},
          };
        },
        transcribe: async () => {
          const err = new Error("401 Unauthorized");
          err.status = 401;
          throw err;
        },
        onFinal() {},
        onInterim() {},
        onState: (s) => states.push(s),
        onLevel() {},
        onError: (e) => errors.push(e),
      },
      {
        preferredMode: "live",
        maxProbes: 3,
        probeIntervalsMs: [1000],
        sleep: (_ms, signal) => {
          probeSignals.push(signal);
          return new Promise((resolve) => {
            signal.addEventListener("abort", () => resolve(), { once: true });
          });
        },
      },
    );

    try {
      await controller.start();
      assert.equal(controller.lifecycleState, "fallback");
      assert.equal(probeSignals.length, 1);
      const socketsBeforeAuthFail = fake.sockets.length;
      allowLive = true;

      // Trigger one chunk transcription which fails with 401 auth failure.
      fake.sendSpeechFrames(60, 0x25);
      await tick();
      await tick();

      assert.equal(
        probeSignals[0].aborted,
        true,
        "chunk auth failure must cancel pending probe immediately",
      );
      assert.equal(controller.lifecycleState, "stopped");
      assert.equal(controller.isFallbackActive, false);
      assert.equal(states.at(-1), "stopped");
      assert.equal(
        fake.sockets.length,
        socketsBeforeAuthFail,
        "no orphaned Live WebSocket may open after chunk auth failure",
      );
      assert.ok(errors.some((e) => e.includes("401")));
    } finally {
      await controller.cleanup();
      fake.restore();
    }
  }
});

test("Live recovery probe never calls attachMic or emits live when mic.isRunning() is false", async () => {
  const fake = setupFakeBrowser();
  const states = [];
  let releaseProbeToken;
  let tokenAttempt = 0;

  const controller = new GeminiFailoverController(
    {
      token: () => {
        tokenAttempt++;
        if (tokenAttempt === 1) {
          const err = new Error("503");
          err.status = 503;
          return Promise.reject(err);
        }
        return new Promise((resolve) => {
          releaseProbeToken = () =>
            resolve({
              token: "probe-token",
              model: "gemini-3.5-transcribe-live",
              config: {},
            });
        });
      },
      transcribe: async () => "chunk",
      onFinal() {},
      onInterim() {},
      onState: (s) => states.push(s),
      onLevel() {},
      onError() {},
    },
    {
      preferredMode: "live",
      maxProbes: 2,
      probeIntervalsMs: [1],
      sleep: async () => {},
    },
  );

  try {
    await controller.start();
    assert.equal(controller.lifecycleState, "fallback");
    await tick();
    assert.equal(typeof releaseProbeToken, "function");

    // Simulate mic closing while candidate Live probe is connecting.
    await controller.activeChunks.mic.release();
    assert.equal(controller.activeChunks.isCaptureActive(), false);

    // Now allow candidate Live probe token + WebSocket to resolve.
    const statesBefore = states.length;
    releaseProbeToken();
    await tick();
    await tick();
    await tick();

    // Candidate Live socket must be closed (cleaned up), never attached, and never emit "live".
    const newStates = states.slice(statesBefore);
    assert.equal(
      newStates.includes("live"),
      false,
      "probe must never emit live when mic.isRunning() is false",
    );
    for (const ws of fake.sockets) {
      assert.equal(ws.readyState, 3, "candidate WebSocket must be closed");
    }
  } finally {
    await controller.cleanup();
    fake.restore();
  }
});

test("Internal Live disconnect (track.onended) while chunk A is draining and Live final B is queued emits A, B, then STOPPED once", async () => {
  const fake = setupFakeBrowser();
  const events = [];
  const states = [];
  let allowLive = false;
  let resolveChunkA;
  const chunkAStarted = new Promise((r) => {
    resolveChunkA = r;
  });
  let finishChunkA;

  const controller = new GeminiFailoverController(
    {
      token: async () => {
        if (!allowLive) {
          const err = new Error("Gemini：服务暂时不可用（503）。");
          err.status = 503;
          throw err;
        }
        return {
          token: "recovered-token",
          model: "gemini-3.5-transcribe-live",
          config: {},
        };
      },
      transcribe: () =>
        new Promise((resolve) => {
          resolveChunkA();
          finishChunkA = resolve;
        }),
      onFinal: (text) => events.push(text),
      onInterim() {},
      onState: (s) => {
        states.push(s);
        if (s === "stopped") events.push("STOPPED");
      },
      onLevel() {},
      onError() {},
    },
    {
      preferredMode: "live",
      maxProbes: 0,
    },
  );

  try {
    // 1. Trigger 503 failover to chunked mode
    await controller.start();
    assert.equal(controller.lifecycleState, "fallback");

    // 2. Leave chunk A pending
    fake.sendSpeechFrames(60, 0x11);
    await chunkAStarted;

    // 3. Complete retryLiveNow
    allowLive = true;
    const recovered = await controller.retryLiveNow();
    assert.equal(recovered, true);
    assert.equal(controller.lifecycleState, "live");

    // 4. Queue Live final B behind pending chunk A
    const liveSocket = fake.sockets.at(-1);
    liveSocket.message({
      serverContent: { inputTranscription: { text: "B" } },
    });
    await tick();
    assert.deepEqual(events, [], "neither A nor B should emit before A resolves");

    // 5. Fire track.onended (internal disconnect stop)
    fake.track.onended?.();
    await tick();
    await tick();

    assert.equal(
      controller.lifecycleState,
      "stopping",
      "controller must remain stopping while chunk A drain is pending",
    );
    assert.deepEqual(
      events,
      [],
      "STOPPED must not fire before pending chunk A and queued Live final B",
    );

    // 6. Calling external stop() concurrently joins the same drain without duplicate STOPPED
    const stopPromise = controller.stop();

    // 7. Resolve chunk A -> A, B, STOPPED must fire in strict order
    finishChunkA("A");
    await stopPromise;

    assert.equal(controller.lifecycleState, "stopped");
    assert.deepEqual(events, ["A", "B", "STOPPED"]);
    assert.equal(
      states.filter((s) => s === "stopped").length,
      1,
      "stopped must be emitted exactly once",
    );
  } finally {
    if (finishChunkA) finishChunkA("");
    await controller.cleanup();
    fake.restore();
  }
});

test("Internal Live auth stop (401) while chunk A is draining and Live final B is queued emits A, B, then STOPPED once", async () => {
  const fake = setupFakeBrowser();
  const events = [];
  const states = [];
  let tokenStage = "503";
  let resolveChunkA;
  const chunkAStarted = new Promise((r) => {
    resolveChunkA = r;
  });
  let finishChunkA;

  const controller = new GeminiFailoverController(
    {
      token: async () => {
        if (tokenStage === "503") {
          const err = new Error("Gemini：服务暂时不可用（503）。");
          err.status = 503;
          throw err;
        }
        if (tokenStage === "401") {
          const err = new Error("Gemini：密钥无效或没有模型访问权限（401）。");
          err.status = 401;
          throw err;
        }
        return {
          token: "recovered-token",
          model: "gemini-3.5-transcribe-live",
          config: {},
        };
      },
      transcribe: () =>
        new Promise((resolve) => {
          resolveChunkA();
          finishChunkA = resolve;
        }),
      onFinal: (text) => events.push(text),
      onInterim() {},
      onState: (s) => {
        states.push(s);
        if (s === "stopped") events.push("STOPPED");
      },
      onLevel() {},
      onError() {},
    },
    {
      preferredMode: "live",
      maxProbes: 0,
    },
  );

  try {
    await controller.start();
    assert.equal(controller.lifecycleState, "fallback");

    fake.sendSpeechFrames(60, 0x11);
    await chunkAStarted;

    tokenStage = "ok";
    const recovered = await controller.retryLiveNow();
    assert.equal(recovered, true);

    const liveSocket = fake.sockets.at(-1);
    liveSocket.message({
      serverContent: { inputTranscription: { text: "B" } },
    });
    await tick();

    // Trigger Live reconnect which fails fast with 401 auth failure
    tokenStage = "401";
    liveSocket.close();
    await tick();
    await tick();
    await tick();

    assert.equal(
      controller.lifecycleState,
      "stopping",
      "internal auth stop must wait for pending chunk A drain",
    );
    assert.deepEqual(
      events,
      [],
      "STOPPED must not emit before A and B flush on auth stop",
    );

    finishChunkA("A");
    await controller.stop();

    assert.equal(controller.lifecycleState, "stopped");
    assert.deepEqual(events, ["A", "B", "STOPPED"]);
    assert.equal(
      states.filter((s) => s === "stopped").length,
      1,
      "stopped must be emitted exactly once",
    );
  } finally {
    if (finishChunkA) finishChunkA("");
    await controller.cleanup();
    fake.restore();
  }
});

test("Internal Chunked auth stop during a second fallback while earlier chunk A is draining and Live final B is queued emits A, B, then STOPPED once", async () => {
  const fake = setupFakeBrowser();
  const events = [];
  const states = [];
  let tokenStage = "503";
  let transcribeCall = 0;
  let resolveChunkA;
  const chunkAStarted = new Promise((r) => {
    resolveChunkA = r;
  });
  let finishChunkA;

  const controller = new GeminiFailoverController(
    {
      token: async () => {
        if (tokenStage === "503") {
          const err = new Error("Gemini：服务暂时不可用（503）。");
          err.status = 503;
          throw err;
        }
        return {
          token: "recovered-token",
          model: "gemini-3.5-transcribe-live",
          config: {},
        };
      },
      transcribe: () => {
        transcribeCall++;
        if (transcribeCall === 1) {
          return new Promise((resolve) => {
            resolveChunkA();
            finishChunkA = resolve;
          });
        }
        const err = new Error("401 Unauthorized");
        err.status = 401;
        return Promise.reject(err);
      },
      onFinal: (text) => events.push(text),
      onInterim() {},
      onState: (s) => {
        states.push(s);
        if (s === "stopped") events.push("STOPPED");
      },
      onLevel() {},
      onError() {},
    },
    {
      preferredMode: "live",
      maxProbes: 0,
      liveOptions: { ringBufferCapacity: 2 },
    },
  );

  try {
    // 1. Trigger 503 failover to first chunked instance
    await controller.start();
    assert.equal(controller.lifecycleState, "fallback");

    // 2. Leave chunk A pending on first chunked instance
    fake.sendSpeechFrames(60, 0x11);
    await chunkAStarted;

    // 3. Complete retryLiveNow
    tokenStage = "ok";
    const recovered = await controller.retryLiveNow();
    assert.equal(recovered, true);

    // 4. Queue Live final B behind pending chunk A
    const liveSocket = fake.sockets.at(-1);
    liveSocket.message({
      serverContent: { inputTranscription: { text: "B" } },
    });
    await tick();

    // 5. Force Live into second fallback (offline ring buffer overflow -> chunks2)
    tokenStage = "503";
    liveSocket.close();
    fake.sendSpeechFrames(3, 0x22);
    await tick();
    assert.equal(controller.lifecycleState, "fallback");

    // 6. Trigger 401 auth failure on chunks2 while chunks1 (chunk A) is still pending
    fake.sendSpeechFrames(60, 0x33);
    await tick();
    await tick();

    assert.equal(
      controller.lifecycleState,
      "stopping",
      "internal chunked stop must wait for earlier pending chunk A drain",
    );
    assert.deepEqual(
      events,
      [],
      "STOPPED must not emit before A and B flush on internal chunked stop",
    );

    // 7. Resolve chunk A -> A, B, STOPPED must fire in strict order
    finishChunkA("A");
    await controller.stop();

    assert.equal(controller.lifecycleState, "stopped");
    assert.deepEqual(events, ["A", "B", "STOPPED"]);
    assert.equal(
      states.filter((s) => s === "stopped").length,
      1,
      "stopped must be emitted exactly once",
    );
  } finally {
    if (finishChunkA) finishChunkA("");
    await controller.cleanup();
    fake.restore();
  }
});

test("enterFallback with stopped microphone passes bufferedPcm into chunks.start and preserves buffered speech", async () => {
  const fake = setupFakeBrowser();
  const wavPayloads = [];
  const finals = [];
  const errors = [];
  let tokenCalls = 0;

  const controller = new GeminiFailoverController(
    {
      token: async () => {
        tokenCalls++;
        if (tokenCalls === 1) {
          return {
            token: "initial-token",
            model: "gemini-3.5-transcribe-live",
            config: {},
          };
        }
        const err = new Error("Gemini：服务暂时不可用（503）。");
        err.status = 503;
        throw err;
      },
      transcribe: async (audio) => {
        wavPayloads.push(Buffer.from(audio, "base64"));
        return "Recovered speech after mic restart";
      },
      onFinal: (text) => finals.push(text),
      onInterim() {},
      onState() {},
      onLevel() {},
      onError: (msg) => {
        if (msg) errors.push(msg);
      },
    },
    {
      preferredMode: "live",
      maxProbes: 0,
      liveOptions: {
        sleep: async () => {
          await new Promise((r) => setTimeout(r, 10));
        },
      },
    },
  );

  try {
    await controller.start();
    assert.equal(fake.getUserMediaCalls, 1);

    // Close live socket to enter reconnect and buffer speech frames
    fake.sockets[0].close();
    fake.sendSpeechFrames(15, 0x55);

    // Simulate microphone no longer running before failover triggers
    await controller.activeLive.mic.release();
    assert.equal(controller.activeLive.mic.isRunning(), false);

    const deadline = Date.now() + 2000;
    while (
      (!controller.isFallbackActive || fake.getUserMediaCalls < 2) &&
      Date.now() < deadline
    ) {
      await new Promise((r) => setTimeout(r, 10));
    }

    assert.equal(controller.isFallbackActive, true);
    assert.equal(
      fake.getUserMediaCalls,
      2,
      "chunks.start must reopen microphone when handoff mic is not running",
    );

    await controller.stop();
    assert.equal(errors.length, 0);
    assert.equal(wavPayloads.length, 1);
    const pcm = wavPayloads[0].subarray(44);
    assert.equal(pcm.length, 15 * 3200);
    assert.ok(
      pcm.every((b) => b === 0x55),
      "replayed PCM must match the buffered frames from before failover",
    );
    assert.deepEqual(finals, ["Recovered speech after mic restart"]);
  } finally {
    await controller.cleanup();
    fake.restore();
  }
});

test("Rejected chunks.start during runtime failover calls onError, transitions to stopped, and produces zero unhandled rejections", async () => {
  const fake = setupFakeBrowser();
  const states = [];
  const errors = [];
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);

  let tokenCalls = 0;
  const origGetUserMedia = navigator.mediaDevices.getUserMedia;
  let gumCalls = 0;
  navigator.mediaDevices.getUserMedia = async (...args) => {
    gumCalls++;
    if (gumCalls === 1) {
      return origGetUserMedia.apply(navigator.mediaDevices, args);
    }
    throw Object.assign(new Error("Permission denied"), {
      name: "NotAllowedError",
    });
  };

  const controller = new GeminiFailoverController(
    {
      token: async () => {
        tokenCalls++;
        if (tokenCalls === 1) {
          return {
            token: "initial-token",
            model: "gemini-3.5-transcribe-live",
            config: {},
          };
        }
        const err = new Error("Gemini：服务暂时不可用（503）。");
        err.status = 503;
        throw err;
      },
      transcribe: async () => "should not transcribe",
      onFinal() {},
      onInterim() {},
      onState: (s) => states.push(s),
      onLevel() {},
      onError: (msg) => {
        if (msg) errors.push(msg);
      },
    },
    {
      preferredMode: "live",
      maxProbes: 0,
      liveOptions: {
        sleep: async () => {
          await tick();
        },
      },
    },
  );

  try {
    await controller.start();
    assert.equal(states.at(-1), "live");

    // Release mic so runtime failover goes through chunks.start(), which will reject
    await controller.activeLive.mic.release();
    fake.sockets[0].close();

    const deadline = Date.now() + 2000;
    while (
      (controller.lifecycleState !== "stopped" || errors.length === 0) &&
      Date.now() < deadline
    ) {
      await new Promise((r) => setTimeout(r, 10));
    }
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(controller.lifecycleState, "stopped");
    assert.equal(states.at(-1), "stopped");
    assert.equal(
      errors.length,
      1,
      "rejected chunks.start during runtime failover must surface error via onError",
    );
    assert.match(errors[0], /麦克风权限|Permission denied/);
    assert.deepEqual(
      unhandled,
      [],
      "runtime failover rejection must not produce unhandled promise rejections",
    );
  } finally {
    process.off("unhandledRejection", onUnhandled);
    await controller.cleanup();
    fake.restore();
  }
});

test("GeminiChunks.start does not replay bufferedPcm if mic.start rejects or cleanup runs while mic.start is pending", async () => {
  const fake = setupFakeBrowser();
  let transcribeCalls = 0;
  const bufferedPcm = Array.from({ length: 60 }, (_, i) => {
    const bytes = new Uint8Array(3200);
    bytes.fill(0x33);
    return { bytes, rawLevel: 0.02, at: 1000 + i * 100 };
  });

  // Case 1: mic.start rejects -> bufferedPcm must not be replayed
  const origGetUserMedia = navigator.mediaDevices.getUserMedia;
  navigator.mediaDevices.getUserMedia = async () => {
    throw Object.assign(new Error("Mic busy"), { name: "NotReadableError" });
  };
  const chunksReject = new GeminiChunks({
    transcribe: async () => {
      transcribeCalls++;
      return "should not run";
    },
    onFinal() {},
    onInterim() {},
    onState() {},
    onLevel() {},
    onError() {},
  });

  // Case 2: cleanup runs while mic.start is pending -> bufferedPcm must not be replayed
  let resolveGum;
  const pendingGum = new Promise((r) => {
    resolveGum = r;
  });
  const chunksAbort = new GeminiChunks({
    transcribe: async () => {
      transcribeCalls++;
      return "should not run";
    },
    onFinal() {},
    onInterim() {},
    onState() {},
    onLevel() {},
    onError() {},
  });

  try {
    await assert.rejects(() => chunksReject.start("", bufferedPcm));
    assert.equal(transcribeCalls, 0);

    navigator.mediaDevices.getUserMedia = () => pendingGum;
    const startPromise = chunksAbort.start("", bufferedPcm);
    await tick();
    await chunksAbort.cleanup();
    resolveGum(await origGetUserMedia.call(navigator.mediaDevices));
    await startPromise;
    await tick();
    assert.equal(transcribeCalls, 0);
  } finally {
    await chunksReject.cleanup();
    await chunksAbort.cleanup();
    fake.restore();
  }
});

test("enterFallback does not emit onError when controller is already stopping or disposed before chunks.start rejects", async () => {
  for (const action of ["stop", "cleanup"]) {
    const fake = setupFakeBrowser();
    const errors = [];
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);

    const origGetUserMedia = navigator.mediaDevices.getUserMedia;
    let gumCalls = 0;
    let rejectSecondGum;
    const secondGumStarted = new Promise((r) => {
      navigator.mediaDevices.getUserMedia = (...args) => {
        gumCalls++;
        if (gumCalls === 1) {
          return origGetUserMedia.apply(navigator.mediaDevices, args);
        }
        r();
        return new Promise((_, reject) => {
          rejectSecondGum = reject;
        });
      };
    });

    let tokenCalls = 0;
    const controller = new GeminiFailoverController(
      {
        token: async () => {
          tokenCalls++;
          if (tokenCalls === 1) {
            return {
              token: "initial-token",
              model: "gemini-3.5-transcribe-live",
              config: {},
            };
          }
          const err = new Error("Gemini：服务暂时不可用（503）。");
          err.status = 503;
          throw err;
        },
        transcribe: async () => "",
        onFinal() {},
        onInterim() {},
        onState() {},
        onLevel() {},
        onError: (msg) => {
          if (msg) errors.push(msg);
        },
      },
      {
        preferredMode: "live",
        maxProbes: 0,
        liveOptions: {
          sleep: async () => {
            await tick();
          },
        },
      },
    );

    try {
      await controller.start();
      await controller.activeLive.mic.release();
      fake.sockets[0].close();
      await secondGumStarted;

      const teardownPromise =
        action === "stop" ? controller.stop() : controller.cleanup();
      rejectSecondGum(
        Object.assign(new Error("Permission denied"), {
          name: "NotAllowedError",
        }),
      );
      await teardownPromise;
      await new Promise((r) => setTimeout(r, 20));

      assert.deepEqual(
        errors,
        [],
        `onError must not fire when controller is ${action === "stop" ? "stopping" : "disposed"}`,
      );
      assert.deepEqual(unhandled, []);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      await controller.cleanup();
      fake.restore();
    }
  }
});

test("GeminiChunks.start preserves [1,2,3,4] frame order when live frames arrive while AudioContext.resume() is pending", async () => {
  const fake = setupFakeBrowser();
  const wavPayloads = [];
  const finals = [];
  const states = [];
  let resolveResume;
  let resumeEntered;
  const resumeStarted = new Promise((r) => {
    resumeEntered = r;
  });
  globalThis.AudioContext.prototype.resume = function () {
    resumeEntered();
    return new Promise((r) => {
      resolveResume = r;
    });
  };

  const makeBufferedFrame = (fillByte, at) => {
    const bytes = new Uint8Array(3200);
    bytes.fill(fillByte);
    return { bytes, rawLevel: 0.02, at };
  };

  const bufferedPcm = [
    makeBufferedFrame(1, 1000),
    makeBufferedFrame(2, 1100),
  ];

  const chunks = new GeminiChunks({
    transcribe: async (audio) => {
      wavPayloads.push(Buffer.from(audio, "base64"));
      return "Ordered frames";
    },
    onFinal: (text) => finals.push(text),
    onInterim() {},
    onState: (s) => states.push(s),
    onLevel() {},
    onError() {},
  });

  try {
    const startPromise = chunks.start("", bufferedPcm);
    await resumeStarted;

    // Emit live frame 3 while AudioContext.resume() is still pending
    fake.sendSpeechFrames(1, 3);
    assert.deepEqual(states, ["connecting"]);
    assert.equal(wavPayloads.length, 0);

    resolveResume();
    await startPromise;
    assert.deepEqual(states, ["connecting", "live"]);

    // Emit live frame 4 after startup completes, then stop
    fake.sendSpeechFrames(1, 4);
    await chunks.stop();

    assert.equal(wavPayloads.length, 1);
    const pcm = wavPayloads[0].subarray(44);
    assert.equal(pcm.length, 4 * 3200);
    const frameBytes = [0, 1, 2, 3].map((i) => pcm[i * 3200]);
    assert.deepEqual(
      frameBytes,
      [1, 2, 3, 4],
      "WAV PCM must replay older buffered frames [1,2] before startup live frame [3] and post-start frame [4]",
    );
    for (let i = 0; i < 4; i++) {
      assert.ok(
        pcm.subarray(i * 3200, (i + 1) * 3200).every((b) => b === i + 1),
        `frame ${i} must consist entirely of byte ${i + 1}`,
      );
    }
    assert.deepEqual(finals, ["Ordered frames"]);
  } finally {
    await chunks.cleanup();
    fake.restore();
  }
});

test("GeminiChunks.start drains accepted buffer on normal stop and discards on failed or cleaned-up AudioContext.resume()", async () => {
  for (const mode of ["reject", "stop", "cleanup"]) {
    const fake = setupFakeBrowser();
    const wavPayloads = [];
    const states = [];
    let settleResume;
    let rejectResume;
    let resumeEntered;
    const resumeStarted = new Promise((r) => {
      resumeEntered = r;
    });
    globalThis.AudioContext.prototype.resume = function () {
      resumeEntered();
      return new Promise((resolve, reject) => {
        settleResume = resolve;
        rejectResume = reject;
      });
    };

    const bufferedPcm = [1, 2].map((fillByte, idx) => {
      const bytes = new Uint8Array(3200);
      bytes.fill(fillByte);
      return { bytes, rawLevel: 0.02, at: 1000 + idx * 100 };
    });

    const chunks = new GeminiChunks({
      transcribe: async (audio) => {
        wavPayloads.push(Buffer.from(audio, "base64"));
        return "Drained during pending resume";
      },
      onFinal() {},
      onInterim() {},
      onState: (s) => states.push(s),
      onLevel() {},
      onError() {},
    });

    try {
      const startPromise = chunks.start("", bufferedPcm);
      await resumeStarted;

      // Emit a live frame while AudioContext.resume() is pending
      fake.sendSpeechFrames(1, 3);

      if (mode === "reject") {
        rejectResume(new Error("AudioContext resume blocked"));
        await assert.rejects(() => startPromise, /AudioContext resume blocked/);
      } else if (mode === "stop") {
        const stopPromise = chunks.stop();
        settleResume();
        await Promise.all([stopPromise, startPromise]);
        await chunks.stop();
      } else {
        const cleanupPromise = chunks.cleanup();
        settleResume();
        await Promise.all([cleanupPromise, startPromise]);
      }

      await tick();
      if (mode === "stop") {
        assert.equal(
          wavPayloads.length,
          1,
          "normal stop while resume() is pending must drain accepted buffer once",
        );
        const pcm = wavPayloads[0].subarray(44);
        assert.equal(pcm.length, 3 * 3200);
        assert.deepEqual(
          [0, 1, 2].map((i) => pcm[i * 3200]),
          [1, 2, 3],
          "normal stop drain must preserve [1,2,3] order",
        );
      } else {
        assert.equal(
          wavPayloads.length,
          0,
          `must not transcribe buffered or startup frames on ${mode}`,
        );
      }
      assert.ok(
        !states.includes("live"),
        `must not emit live state on ${mode}`,
      );
      assert.equal(
        states.at(-1),
        "stopped",
        `must end in stopped state on ${mode}`,
      );
      assert.equal(
        chunks.startupFrames,
        null,
        `startupFrames must be cleared on ${mode}`,
      );
      assert.deepEqual(
        chunks.pendingBufferedPcm,
        [],
        `pendingBufferedPcm must be cleared on ${mode}`,
      );
      assert.equal(
        fake.audio.state,
        "closed",
        `AudioContext must be closed on ${mode}`,
      );
    } finally {
      await chunks.cleanup();
      fake.restore();
    }
  }
});

test("GeminiFailoverController drains accepted bufferedPcm once on normal stop while fallback getUserMedia is pending, and discards on cleanup", async () => {
  for (const action of ["stop", "cleanup"]) {
    const fake = setupFakeBrowser();
    const wavPayloads = [];
    const finals = [];
    const errors = [];
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);

    const origGetUserMedia = navigator.mediaDevices.getUserMedia;
    let gumCalls = 0;
    let releaseSecondGum;
    let secondGumEntered;
    const secondGumStarted = new Promise((r) => {
      secondGumEntered = r;
    });
    navigator.mediaDevices.getUserMedia = (...args) => {
      gumCalls++;
      if (gumCalls === 1) {
        return origGetUserMedia.apply(navigator.mediaDevices, args);
      }
      secondGumEntered();
      return new Promise((resolve) => {
        releaseSecondGum = resolve;
      });
    };

    let tokenCalls = 0;
    const controller = new GeminiFailoverController(
      {
        token: async () => {
          tokenCalls++;
          if (tokenCalls === 1) {
            return {
              token: "initial-token",
              model: "gemini-3.5-transcribe-live",
              config: {},
            };
          }
          const err = new Error("Gemini：服务暂时不可用（503）。");
          err.status = 503;
          throw err;
        },
        transcribe: async (audio) => {
          wavPayloads.push(Buffer.from(audio, "base64"));
          return "Recovered on stop during pending getUserMedia";
        },
        onFinal: (text) => finals.push(text),
        onInterim() {},
        onState() {},
        onLevel() {},
        onError: (msg) => {
          if (msg) errors.push(msg);
        },
      },
      {
        preferredMode: "live",
        maxProbes: 0,
        liveOptions: {
          sleep: async () => {
            await tick();
          },
        },
      },
    );

    try {
      await controller.start();
      assert.equal(gumCalls, 1);

      // Close live socket, buffer 15 speech frames (3,200 bytes each), and stop mic before failover
      fake.sockets[0].close();
      fake.sendSpeechFrames(15, 0x55);
      await controller.activeLive.mic.release();

      // Wait until fallback chunks.start() is awaiting the delayed getUserMedia request
      await secondGumStarted;
      assert.equal(controller.isFallbackActive, true);
      assert.equal(wavPayloads.length, 0);

      if (action === "stop") {
        await controller.stop();
      } else {
        await controller.cleanup();
      }

      // Release the pending getUserMedia request after stop/cleanup completes
      const delayedStream = await origGetUserMedia.call(navigator.mediaDevices);
      const delayedTracks = delayedStream.getTracks();
      releaseSecondGum(delayedStream);
      await tick();
      await tick();

      if (action === "stop") {
        // Calling stop() a second time must not drain the accepted buffer again
        await controller.stop();
        await tick();

        assert.deepEqual(errors, []);
        assert.equal(
          wavPayloads.length,
          1,
          "normal stop during pending fallback getUserMedia must drain accepted buffer once",
        );
        const pcm = wavPayloads[0].subarray(44);
        assert.equal(pcm.length, 15 * 3200);
        assert.ok(
          pcm.every((b) => b === 0x55),
          "drained WAV PCM must match all 15 buffered frames",
        );
        assert.deepEqual(finals, [
          "Recovered on stop during pending getUserMedia",
        ]);
      } else {
        assert.deepEqual(errors, []);
        assert.equal(
          wavPayloads.length,
          0,
          "explicit cleanup during pending fallback getUserMedia must discard accepted buffer",
        );
        assert.deepEqual(finals, []);
      }

      assert.ok(
        delayedTracks.every((t) => t.stopped),
        `delayed getUserMedia tracks must be stopped after ${action}`,
      );
      assert.deepEqual(unhandled, []);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      await controller.cleanup();
      fake.restore();
    }
  }
});

test("GeminiFailoverController persists probe backoff across immediate post-handoff Live failures and exhausts at maxProbes", async () => {
  const fake = setupFakeBrowser();
  const modeEvents = [];
  const probeDelays = [];
  let fakeNow = 1_000_000;
  let tokenCalls = 0;

  // Every WebSocket completes setupComplete and then immediately drops on the next tick.
  const BaseWebSocket = globalThis.WebSocket;
  class FlappingWebSocket extends BaseWebSocket {
    send(data) {
      const parsed = JSON.parse(data);
      this.sent.push(parsed);
      if (parsed.setup) {
        queueMicrotask(() => {
          this.onmessage?.({ data: JSON.stringify({ setupComplete: {} }) });
          queueMicrotask(() => {
            if (this.readyState === 1) {
              this.close();
            }
          });
        });
      }
    }
  }
  globalThis.WebSocket = FlappingWebSocket;

  const controller = new GeminiFailoverController(
    {
      token: async () => {
        tokenCalls++;
        return {
          token: `tok-${tokenCalls}`,
          model: "gemini-3.5-transcribe-live",
          config: {},
        };
      },
      transcribe: async () => "",
      onFinal() {},
      onInterim() {},
      onState() {},
      onLevel() {},
      onError() {},
      onModeChange: (m) => modeEvents.push(m),
    },
    {
      preferredMode: "live",
      probeIntervalsMs: [15000, 30000, 60000],
      maxProbes: 2,
      liveStabilityWindowMs: 60000,
      now: () => fakeNow,
      liveOptions: {
        sleep: async () => {
          await tick();
        },
      },
      sleep: async (ms, signal) => {
        probeDelays.push(ms);
        if (signal.aborted) return;
        fakeNow += ms;
        await tick();
      },
    },
  );

  try {
    await controller.start();

    const deadline = Date.now() + 3000;
    while (
      controller.currentProbeState !== "exhausted" &&
      Date.now() < deadline
    ) {
      await tick();
    }

    assert.equal(controller.isFallbackActive, true);
    assert.equal(controller.currentProbeState, "exhausted");
    assert.deepEqual(
      probeDelays,
      [15000, 30000],
      "must follow probeIntervalsMs in ascending order instead of resetting to 15000",
    );

    const socketsAtExhaustion = fake.sockets.length;
    const lastMode = modeEvents.at(-1);
    assert.equal(lastMode.activeMode, "chunks");
    assert.equal(lastMode.fallbackActive, true);
    assert.equal(lastMode.probeState, "exhausted");
    assert.equal(lastMode.probeAttempt, 2);
    assert.equal(lastMode.maxProbes, 2);

    // Wait several ticks to confirm no further probes or sockets are opened.
    for (let i = 0; i < 10; i++) await tick();
    assert.equal(
      fake.sockets.length,
      socketsAtExhaustion,
      "must stop opening new sockets once exhausted",
    );
    assert.deepEqual(probeDelays, [15000, 30000]);
  } finally {
    await controller.cleanup();
    fake.restore();
  }
});

test("GeminiFailoverController resets probe budget when a promoted Live session survives past the stability window", async () => {
  const fake = setupFakeBrowser();
  const modeEvents = [];
  const probeDelays = [];
  let fakeNow = 10_000;
  let allowLiveConnect = false;
  let tokenCalls = 0;

  const controller = new GeminiFailoverController(
    {
      token: async () => {
        tokenCalls++;
        if (!allowLiveConnect) {
          const err = new Error("Gemini：服务暂时不可用（503）。");
          err.status = 503;
          throw err;
        }
        return {
          token: `tok-${tokenCalls}`,
          model: "gemini-3.5-transcribe-live",
          config: {},
        };
      },
      transcribe: async () => "",
      onFinal() {},
      onInterim() {},
      onState() {},
      onLevel() {},
      onError() {},
      onModeChange: (m) => modeEvents.push(m),
    },
    {
      preferredMode: "live",
      probeIntervalsMs: [15000, 30000, 60000],
      maxProbes: 2,
      liveStabilityWindowMs: 60000,
      now: () => fakeNow,
      liveOptions: {
        sleep: async () => {
          await tick();
        },
      },
      sleep: async (ms, signal) => {
        probeDelays.push(ms);
        if (signal.aborted) return;
        // Let the first probe succeed; later probes fail so we can observe full budget exhaustion.
        if (probeDelays.length === 1) {
          allowLiveConnect = true;
        }
        fakeNow += ms;
        await tick();
      },
    },
  );

  try {
    await controller.start();

    // Wait for first probe (15000ms) to promote to Live.
    const recoverDeadline = Date.now() + 3000;
    while (controller.isFallbackActive && Date.now() < recoverDeadline) {
      await tick();
    }
    assert.equal(controller.isFallbackActive, false);
    assert.deepEqual(probeDelays, [15000]);

    // Advance virtual clock past the 60000ms stability window while Live is healthy.
    fakeNow += 60000;

    // Now fail Live again and keep token failing so the controller exhausts its fresh budget.
    allowLiveConnect = false;
    fake.sockets.at(-1).close();

    const exhaustDeadline = Date.now() + 3000;
    while (
      controller.currentProbeState !== "exhausted" &&
      Date.now() < exhaustDeadline
    ) {
      await tick();
    }

    // The fallback after stability window must start at probeAttempt = 0 and get full [15000, 30000] budget.
    const probingEvents = modeEvents.filter(
      (e) => e.activeMode === "chunks" && e.probeState === "probing",
    );
    assert.equal(probingEvents.length, 2);
    assert.equal(probingEvents[1].probeAttempt, 0);
    assert.equal(probingEvents[1].maxProbes, 2);
    assert.deepEqual(probeDelays, [15000, 15000, 30000]);
    assert.equal(modeEvents.at(-1).probeState, "exhausted");
    assert.equal(modeEvents.at(-1).probeAttempt, 2);
  } finally {
    await controller.cleanup();
    fake.restore();
  }
});

test("GeminiFailoverController retryLiveNow from exhausted stays exhausted on immediate failure and resets budget after stability window", async () => {
  const fake = setupFakeBrowser();
  const modeEvents = [];
  const probeDelays = [];
  let fakeNow = 50_000;
  let allowLiveConnect = false;
  let tokenCalls = 0;

  const controller = new GeminiFailoverController(
    {
      token: async () => {
        tokenCalls++;
        if (!allowLiveConnect) {
          const err = new Error("Gemini：服务暂时不可用（503）。");
          err.status = 503;
          throw err;
        }
        return {
          token: `tok-${tokenCalls}`,
          model: "gemini-3.5-transcribe-live",
          config: {},
        };
      },
      transcribe: async () => "",
      onFinal() {},
      onInterim() {},
      onState() {},
      onLevel() {},
      onError() {},
      onModeChange: (m) => modeEvents.push(m),
    },
    {
      preferredMode: "live",
      probeIntervalsMs: [15000, 30000],
      maxProbes: 2,
      liveStabilityWindowMs: 60000,
      now: () => fakeNow,
      liveOptions: {
        sleep: async () => {
          await tick();
        },
      },
      sleep: async (ms, signal) => {
        probeDelays.push(ms);
        if (signal.aborted) return;
        fakeNow += ms;
        await tick();
      },
    },
  );

  try {
    await controller.start();

    // Exhaust the 2 automatic probes.
    const exhaustDeadline = Date.now() + 3000;
    while (
      controller.currentProbeState !== "exhausted" &&
      Date.now() < exhaustDeadline
    ) {
      await tick();
    }
    assert.equal(controller.currentProbeState, "exhausted");
    assert.deepEqual(probeDelays, [15000, 30000]);

    // 1) Manual retry succeeds, then promoted Live fails immediately (only 5s elapsed < 60s).
    allowLiveConnect = true;
    const firstRetry = await controller.retryLiveNow();
    assert.equal(firstRetry, true);
    assert.equal(controller.isFallbackActive, false);

    fakeNow += 5000;
    allowLiveConnect = false;
    fake.sockets.at(-1).close();

    const fallbackDeadline = Date.now() + 3000;
    while (!controller.isFallbackActive && Date.now() < fallbackDeadline) {
      await tick();
    }
    for (let i = 0; i < 10; i++) await tick();

    assert.equal(controller.isFallbackActive, true);
    assert.equal(controller.currentProbeState, "exhausted");
    assert.equal(modeEvents.at(-1).activeMode, "chunks");
    assert.equal(modeEvents.at(-1).probeState, "exhausted");
    assert.equal(modeEvents.at(-1).probeAttempt, 2);
    assert.deepEqual(
      probeDelays,
      [15000, 30000],
      "immediate post-manual-retry failure must not restart automatic probe loop",
    );

    // 2) Manual retry succeeds again and stays healthy past the 60000ms stability window.
    allowLiveConnect = true;
    const secondRetry = await controller.retryLiveNow();
    assert.equal(secondRetry, true);
    assert.equal(controller.isFallbackActive, false);

    fakeNow += 60000;
    allowLiveConnect = false;
    fake.sockets.at(-1).close();

    const reExhaustDeadline = Date.now() + 3000;
    while (
      (!controller.isFallbackActive ||
        controller.currentProbeState !== "exhausted") &&
      Date.now() < reExhaustDeadline
    ) {
      await tick();
    }

    assert.deepEqual(
      probeDelays,
      [15000, 30000, 15000, 30000],
      "manual retry that survives stability window must regain full automatic probe budget",
    );
  } finally {
    await controller.cleanup();
    fake.restore();
  }
});

test("GeminiFailoverController resets probe attempt count and promotion timestamp on stop, cleanup, and new start", async () => {
  const fake = setupFakeBrowser();
  const probeDelays = [];
  let fakeNow = 100_000;

  const controller = new GeminiFailoverController(
    {
      token: async () => {
        const err = new Error("Gemini：服务暂时不可用（503）。");
        err.status = 503;
        throw err;
      },
      transcribe: async () => "",
      onFinal() {},
      onInterim() {},
      onState() {},
      onLevel() {},
      onError() {},
    },
    {
      preferredMode: "live",
      probeIntervalsMs: [15000, 30000],
      maxProbes: 2,
      liveStabilityWindowMs: 60000,
      now: () => fakeNow,
      sleep: async (ms, signal) => {
        probeDelays.push(ms);
        if (signal.aborted) return;
        fakeNow += ms;
        await tick();
      },
    },
  );

  try {
    // Session 1: exhaust probes then stop().
    await controller.start();
    const d1 = Date.now() + 3000;
    while (controller.currentProbeState !== "exhausted" && Date.now() < d1) {
      await tick();
    }
    assert.equal(controller.currentProbeState, "exhausted");
    assert.deepEqual(probeDelays, [15000, 30000]);

    await controller.stop();

    // Session 2: start() must have a fresh probe budget starting at 15000ms again.
    await controller.start();
    const d2 = Date.now() + 3000;
    while (controller.currentProbeState !== "exhausted" && Date.now() < d2) {
      await tick();
    }
    assert.equal(controller.currentProbeState, "exhausted");
    assert.deepEqual(probeDelays, [15000, 30000, 15000, 30000]);

    await controller.cleanup();
  } finally {
    await controller.cleanup();
    fake.restore();
  }
});

test("GeminiFailoverController default clock uses monotonic performance.now() and ignores forward Date.now() jumps", async () => {
  const fake = setupFakeBrowser();
  const realDateNow = Date.now;
  const realPerformanceNow = performance.now.bind(performance);
  let wallNow = 1_700_000_000_000;
  let monoNow = 1_000;
  Date.now = () => wallNow;
  performance.now = () => monoNow;

  const probeDelays = [];
  let allowLiveConnect = false;
  let tokenCalls = 0;

  const controller = new GeminiFailoverController(
    {
      token: async () => {
        tokenCalls++;
        if (!allowLiveConnect) {
          const err = new Error("Gemini：服务暂时不可用（503）。");
          err.status = 503;
          throw err;
        }
        return {
          token: `tok-mono-${tokenCalls}`,
          model: "gemini-3.5-transcribe-live",
          config: {},
        };
      },
      transcribe: async () => "",
      onFinal() {},
      onInterim() {},
      onState() {},
      onLevel() {},
      onError() {},
    },
    {
      preferredMode: "live",
      probeIntervalsMs: [15000, 30000],
      maxProbes: 2,
      liveStabilityWindowMs: 60000,
      liveOptions: {
        sleep: async () => {
          await tick();
        },
      },
      sleep: async (ms, signal) => {
        probeDelays.push(ms);
        if (signal.aborted) return;
        if (probeDelays.length === 1) {
          allowLiveConnect = true;
        }
        monoNow += ms;
        wallNow += ms;
        await tick();
      },
    },
  );

  try {
    await controller.start();

    // Wait for first probe (15000ms) to promote to Live.
    for (let i = 0; i < 40 && controller.isFallbackActive; i++) {
      await tick();
    }
    assert.equal(controller.isFallbackActive, false);
    assert.deepEqual(probeDelays, [15000]);

    // Simulate an NTP wall-clock jump forward by 5 minutes while monotonic time advances only 1s.
    wallNow += 300_000;
    monoNow += 1_000;

    // Fail Live immediately after the wall-clock jump; budget must NOT reset.
    allowLiveConnect = false;
    fake.sockets.at(-1).close();

    for (
      let i = 0;
      i < 40 && controller.currentProbeState !== "exhausted";
      i++
    ) {
      await tick();
    }

    assert.equal(controller.currentProbeState, "exhausted");
    assert.deepEqual(
      probeDelays,
      [15000, 30000],
      "default monotonic clock must not reset probe budget on a forward wall-clock Date.now() jump",
    );
  } finally {
    Date.now = realDateNow;
    performance.now = realPerformanceNow;
    await controller.cleanup();
    fake.restore();
  }
});

test("GeminiFailoverController retryLiveNow emits consistent probeAttempt on manual_retrying, exhausted, and auth_failed", async () => {
  const fake = setupFakeBrowser();
  const modeEvents = [];
  let failWithAuth = false;

  const controller = new GeminiFailoverController(
    {
      token: async () => {
        if (failWithAuth) {
          const err = new Error("Gemini API Key 无效（401）。");
          err.status = 401;
          throw err;
        }
        const err = new Error("Gemini：服务暂时不可用（503）。");
        err.status = 503;
        throw err;
      },
      transcribe: async () => "",
      onFinal() {},
      onInterim() {},
      onState() {},
      onLevel() {},
      onError() {},
      onModeChange: (m) => modeEvents.push(m),
    },
    {
      preferredMode: "live",
      probeIntervalsMs: [15000, 30000],
      maxProbes: 2,
      sleep: async (_ms, signal) => {
        if (signal.aborted) return;
        await tick();
      },
    },
  );

  try {
    await controller.start();

    const deadline = Date.now() + 3000;
    while (
      controller.currentProbeState !== "exhausted" &&
      Date.now() < deadline
    ) {
      await tick();
    }
    assert.equal(controller.currentProbeState, "exhausted");

    // 1) Transient failure during manual retry -> manual_retrying and exhausted both carry probeAttempt: 2.
    modeEvents.length = 0;
    const transientRetry = await controller.retryLiveNow();
    assert.equal(transientRetry, false);
    assert.equal(modeEvents.length, 2);
    assert.equal(modeEvents[0].probeState, "manual_retrying");
    assert.equal(modeEvents[0].probeAttempt, 2);
    assert.equal(modeEvents[0].maxProbes, 2);
    assert.equal(modeEvents[1].probeState, "exhausted");
    assert.equal(modeEvents[1].probeAttempt, 2);
    assert.equal(modeEvents[1].maxProbes, 2);

    // 2) Auth failure during manual retry -> manual_retrying and auth_failed both carry probeAttempt: 2.
    modeEvents.length = 0;
    failWithAuth = true;
    const authRetry = await controller.retryLiveNow();
    assert.equal(authRetry, false);
    assert.equal(modeEvents.length, 2);
    assert.equal(modeEvents[0].probeState, "manual_retrying");
    assert.equal(modeEvents[0].probeAttempt, 2);
    assert.equal(modeEvents[0].maxProbes, 2);
    assert.equal(modeEvents[1].probeState, "auth_failed");
    assert.equal(modeEvents[1].probeAttempt, 2);
    assert.equal(modeEvents[1].maxProbes, 2);
  } finally {
    await controller.cleanup();
    fake.restore();
  }
});

function setupTrackedFakeBrowser({ getUserMediaImpl } = {}) {
  const tracks = [];
  const contexts = [];
  const sockets = [];
  let getUserMediaCalls = 0;

  function createTrackedStream(label) {
    const track = {
      label,
      stopped: false,
      readyState: "live",
      onended: null,
      onmute: null,
      onunmute: null,
      getSettings: () => ({ deviceId: label }),
      stop() {
        this.stopped = true;
        this.readyState = "ended";
      },
    };
    tracks.push(track);
    return {
      label,
      track,
      getTracks: () => [track],
      getAudioTracks: () => [track],
    };
  }

  class AudioContext {
    constructor() {
      this.state = "running";
      this.sampleRate = 16000;
      this.destination = {};
      this.audioWorklet = { addModule: async () => {} };
      contexts.push(this);
    }
    createMediaStreamSource() {
      return { connect() {} };
    }
    createGain() {
      return { gain: { value: 0 }, connect() {} };
    }
    async resume() {
      if (this.state !== "closed") this.state = "running";
    }
    async close() {
      this.state = "closed";
    }
  }

  class AudioWorkletNode {
    constructor() {
      this.port = { postMessage() {}, onmessage: null };
    }
    connect() {}
    disconnect() {}
  }

  class WebSocket {
    static OPEN = 1;
    constructor(url) {
      this.url = url;
      this.readyState = 1;
      this.sent = [];
      sockets.push(this);
      queueMicrotask(() => {
        if (this.readyState === 1) this.onopen?.();
      });
    }
    send(data) {
      const parsed = JSON.parse(data);
      this.sent.push(parsed);
      if (parsed.setup) {
        queueMicrotask(() => {
          if (this.readyState === 1) {
            this.onmessage?.({ data: JSON.stringify({ setupComplete: {} }) });
          }
        });
      }
    }
    close() {
      this.readyState = 3;
      this.onclose?.();
    }
  }

  const originals = {
    AudioContext: globalThis.AudioContext,
    AudioWorkletNode: globalThis.AudioWorkletNode,
    WebSocket: globalThis.WebSocket,
    navigator: Object.getOwnPropertyDescriptor(globalThis, "navigator"),
  };
  Object.assign(globalThis, { AudioContext, AudioWorkletNode, WebSocket });
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      mediaDevices: {
        getUserMedia: async (constraints) => {
          const callIndex = ++getUserMediaCalls;
          if (getUserMediaImpl) {
            return getUserMediaImpl(callIndex, constraints, createTrackedStream);
          }
          return createTrackedStream(`stream-${callIndex}`);
        },
      },
    },
  });

  return {
    tracks,
    contexts,
    sockets,
    createTrackedStream,
    get getUserMediaCalls() {
      return getUserMediaCalls;
    },
    openTracks() {
      return tracks.filter((t) => !t.stopped);
    },
    openContexts() {
      return contexts.filter((c) => c.state !== "closed");
    },
    restore() {
      Object.assign(globalThis, {
        AudioContext: originals.AudioContext,
        AudioWorkletNode: originals.AudioWorkletNode,
        WebSocket: originals.WebSocket,
      });
      if (originals.navigator)
        Object.defineProperty(globalThis, "navigator", originals.navigator);
      else delete globalThis.navigator;
    },
  };
}

test("Scenario A: tryFallback during GeminiLive.rebindMic releases detached capture and leaves zero open streams or AudioContexts after stop", async () => {
  let resolveDeferredLiveRebind;
  const fake = setupTrackedFakeBrowser({
    getUserMediaImpl: (callIndex, _constraints, createTrackedStream) => {
      if (callIndex === 2) {
        return new Promise((resolve) => {
          resolveDeferredLiveRebind = () =>
            resolve(createTrackedStream("stream-2(detached-rebind)"));
        });
      }
      return Promise.resolve(createTrackedStream(`stream-${callIndex}`));
    },
  });

  let tokenCalls = 0;
  const controller = new GeminiFailoverController(
    {
      token: async () => {
        tokenCalls++;
        if (tokenCalls === 1) {
          return {
            token: "initial-live-token",
            model: "gemini-3.5-transcribe-live",
            config: {},
          };
        }
        const err = new Error("Gemini：服务暂时不可用（503）。");
        err.status = 503;
        throw err;
      },
      transcribe: async () => "",
      onFinal() {},
      onInterim() {},
      onState() {},
      onLevel() {},
      onError() {},
    },
    {
      preferredMode: "live",
      maxProbes: 0,
      liveOptions: {
        sleep: async () => {
          await tick();
        },
      },
    },
  );

  try {
    await controller.start("mic-1");
    assert.equal(controller.lifecycleState, "live");
    assert.equal(fake.openTracks().length, 1);
    assert.equal(fake.openContexts().length, 1);

    // Start rebinding Live mic; getUserMedia(callIndex=2) stays pending.
    const liveMic = controller.activeLive.mic;
    const rebindPromise = controller.rebindMic("mic-2");
    await tick();
    assert.equal(liveMic.isRebinding(), true);
    assert.equal(liveMic.isCaptureActive(), true);
    assert.equal(liveMic.isRunning(), false);
    assert.equal(typeof resolveDeferredLiveRebind, "function");

    // Force Live WebSocket drop while rebind is awaiting getUserMedia -> exhausts reconnects -> tryFallback().
    fake.sockets[0].close();
    const deadline = Date.now() + 3000;
    while (!controller.isFallbackActive && Date.now() < deadline) {
      await tick();
    }
    assert.equal(controller.isFallbackActive, true);
    assert.equal(liveMic.isRebinding(), false, "tryFallback must invalidate detached Live mic rebind");
    assert.equal(liveMic.isCaptureActive(), false);
    assert.equal(fake.getUserMediaCalls, 3, "Chunks opens a fresh stream for mic-2");

    // Resolve the detached Live instance's stale getUserMedia now.
    const contextsBeforeStaleResolve = fake.contexts.length;
    resolveDeferredLiveRebind();
    const rebound = await rebindPromise;
    assert.equal(rebound, false, "detached Live rebind must return false");

    const staleTrack = fake.tracks.find(
      (t) => t.label === "stream-2(detached-rebind)",
    );
    assert.ok(staleTrack, "stale rebind track should be created and tracked");
    assert.equal(
      staleTrack.stopped,
      true,
      "stale detached rebind stream must be stopped immediately",
    );
    assert.equal(
      fake.contexts.length,
      contextsBeforeStaleResolve,
      "stale detached rebind must not create a leaked AudioContext",
    );

    // Stop the controller and verify zero leaked MediaStream tracks or AudioContexts remain.
    await controller.stop();
    assert.deepEqual(
      fake.openTracks().map((t) => t.label),
      [],
      "zero active MediaStream tracks must remain after stop()",
    );
    assert.equal(
      fake.openContexts().length,
      0,
      "zero open AudioContext instances must remain after stop()",
    );
  } finally {
    await controller.cleanup();
    fake.restore();
  }
});

test("GeminiFailoverController.stop() does not block on a pending getUserMedia prompt and releases late-resolving tracks", async () => {
  let resolveHangingRebind;
  const fake = setupTrackedFakeBrowser({
    getUserMediaImpl: (callIndex, _constraints, createTrackedStream) => {
      if (callIndex === 2) {
        return new Promise((resolve) => {
          resolveHangingRebind = () =>
            resolve(createTrackedStream("stream-2(late-after-stop)"));
        });
      }
      return Promise.resolve(createTrackedStream(`stream-${callIndex}`));
    },
  });

  const controller = new GeminiFailoverController(
    {
      token: async () => {
        const err = new Error("Gemini：服务暂时不可用（503）。");
        err.status = 503;
        throw err;
      },
      transcribe: async () => "",
      onFinal() {},
      onInterim() {},
      onState() {},
      onLevel() {},
      onError() {},
    },
    {
      preferredMode: "live",
      probeIntervalsMs: [10],
      maxProbes: 2,
      sleep: async (_ms, signal) => {
        if (signal.aborted) return;
        await tick();
      },
    },
  );

  try {
    await controller.start("mic-1");
    assert.equal(controller.isFallbackActive, true);

    const rebindPromise = controller.rebindMic("mic-2");
    await tick();
    assert.equal(typeof resolveHangingRebind, "function");

    // stop() must resolve immediately without waiting for getUserMedia().
    await controller.stop();
    assert.equal(controller.lifecycleState, "stopped");
    assert.equal(fake.openTracks().length, 0);
    assert.equal(fake.openContexts().length, 0);

    // Late getUserMedia resolution after stop() must immediately stop its track and return false.
    resolveHangingRebind();
    assert.equal(await rebindPromise, false);
    assert.equal(fake.openTracks().length, 0);
    assert.equal(fake.openContexts().length, 0);
  } finally {
    await controller.cleanup();
    fake.restore();
  }
});

test("Scenario B1: waking startProbeLoop while GeminiChunks.rebindMic awaits getUserMedia defers promotion and recovers to Live after rebind completes", async () => {
  let resolveRebindStream;
  const fake = setupTrackedFakeBrowser({
    getUserMediaImpl: (callIndex, _constraints, createTrackedStream) => {
      if (callIndex === 2) {
        return new Promise((resolve) => {
          resolveRebindStream = () =>
            resolve(createTrackedStream("stream-2(rebound-chunks)"));
        });
      }
      return Promise.resolve(createTrackedStream(`stream-${callIndex}`));
    },
  });

  let allowLiveRecovery = false;
  let wakeProbeSleep;
  const modeEvents = [];

  const controller = new GeminiFailoverController(
    {
      token: async () => {
        if (!allowLiveRecovery) {
          const err = new Error("Gemini：服务暂时不可用（503）。");
          err.status = 503;
          throw err;
        }
        return {
          token: "recovered-live-token",
          model: "gemini-3.5-transcribe-live",
          config: {},
        };
      },
      transcribe: async () => "",
      onFinal() {},
      onInterim() {},
      onState() {},
      onLevel() {},
      onError() {},
      onModeChange: (m) => modeEvents.push(m),
    },
    {
      preferredMode: "live",
      probeIntervalsMs: [10, 20],
      maxProbes: 2,
      sleep: (_ms, signal) =>
        new Promise((resolve) => {
          if (signal.aborted) {
            resolve();
            return;
          }
          const finish = () => {
            signal.removeEventListener("abort", finish);
            resolve();
          };
          wakeProbeSleep = finish;
          signal.addEventListener("abort", finish, { once: true });
        }),
    },
  );

  try {
    await controller.start("mic-1");
    assert.equal(controller.isFallbackActive, true);
    assert.equal(controller.currentProbeState, "probing");
    assert.equal(typeof wakeProbeSleep, "function");

    // Start rebinding mic while in chunked fallback.
    const rebindPromise = controller.rebindMic("mic-2");
    await tick();
    assert.equal(controller.activeChunks.isMicRebinding(), true);
    assert.equal(controller.activeChunks.isCaptureActive(), true);
    assert.equal(typeof resolveRebindStream, "function");

    // Wake the probe sleep while rebind is still awaiting getUserMedia.
    allowLiveRecovery = true;
    wakeProbeSleep();
    await tick();
    await tick();

    // Controller must still be in fallback/probing (neither stopped nor prematurely handed off).
    assert.equal(controller.lifecycleState, "fallback");
    assert.equal(controller.currentProbeState, "probing");
    assert.equal(fake.sockets.length, 0, "probe should wait for rebind before connecting");

    // Resolve rebind -> deferred probe immediately connects and promotes to Live.
    resolveRebindStream();
    assert.equal(await rebindPromise, true);

    const deadline = Date.now() + 3000;
    while (controller.lifecycleState !== "live" && Date.now() < deadline) {
      await tick();
    }
    assert.equal(controller.lifecycleState, "live");
    assert.equal(controller.isFallbackActive, false);
    assert.equal(controller.currentProbeState, "idle");
    assert.equal(modeEvents.at(-1).activeMode, "live");
    assert.equal(fake.getUserMediaCalls, 2, "rebound mic is handed off to Live without reopening");

    await controller.stop();
    assert.equal(fake.openTracks().length, 0);
    assert.equal(fake.openContexts().length, 0);
  } finally {
    await controller.cleanup();
    fake.restore();
  }
});

test("Scenario B2: completing candidate.connectOnly during controller.rebindMic or direct chunks.rebindMic defers handoff without handleInternalStop and promotes to Live", async () => {
  // Part 1: controller.rebindMic() starts while candidate.connectOnly() is in-flight.
  {
    let resolveRebindStream;
    const fake = setupTrackedFakeBrowser({
      getUserMediaImpl: (callIndex, _constraints, createTrackedStream) => {
        if (callIndex === 2) {
          return new Promise((resolve) => {
            resolveRebindStream = () =>
              resolve(createTrackedStream("stream-2(rebind-during-connect)"));
          });
        }
        return Promise.resolve(createTrackedStream(`stream-${callIndex}`));
      },
    });

    let tokenCalls = 0;
    let resolveProbeToken;
    const states = [];
    const controller = new GeminiFailoverController(
      {
        token: () => {
          tokenCalls++;
          if (tokenCalls === 1) {
            const err = new Error("Gemini：服务暂时不可用（503）。");
            err.status = 503;
            return Promise.reject(err);
          }
          return new Promise((resolve) => {
            resolveProbeToken = () =>
              resolve({
                token: "probe-token",
                model: "gemini-3.5-transcribe-live",
                config: {},
              });
          });
        },
        transcribe: async () => "",
        onFinal() {},
        onInterim() {},
        onState: (s) => states.push(s),
        onLevel() {},
        onError() {},
      },
      {
        preferredMode: "live",
        probeIntervalsMs: [1],
        maxProbes: 2,
        sleep: async (_ms, signal) => {
          if (signal.aborted) return;
          await tick();
        },
      },
    );

    try {
      await controller.start("mic-1");
      const d1 = Date.now() + 2000;
      while (!resolveProbeToken && Date.now() < d1) await tick();
      assert.equal(typeof resolveProbeToken, "function");

      // Begin rebind while probe connectOnly() is in-flight.
      const rebindPromise = controller.rebindMic("mic-2");
      await tick();
      assert.equal(typeof resolveRebindStream, "function");

      // Finish candidate.connectOnly() while rebind is still awaiting getUserMedia.
      resolveProbeToken();
      await tick();
      await tick();
      assert.equal(controller.lifecycleState, "fallback");
      assert.equal(states.includes("stopped"), false, "must not call handleInternalStop during rebind");

      // Finish rebind -> already-connected candidate promotes to Live.
      resolveRebindStream();
      assert.equal(await rebindPromise, true);
      const d2 = Date.now() + 2000;
      while (controller.lifecycleState !== "live" && Date.now() < d2) await tick();
      assert.equal(controller.lifecycleState, "live");
      assert.equal(controller.currentProbeState, "idle");

      await controller.stop();
      assert.equal(fake.openTracks().length, 0);
      assert.equal(fake.openContexts().length, 0);
    } finally {
      await controller.cleanup();
      fake.restore();
    }
  }

  // Part 2: direct activeChunks.rebindMic() while candidate.connectOnly() completes.
  {
    let resolveDirectRebind;
    const fake = setupTrackedFakeBrowser({
      getUserMediaImpl: (callIndex, _constraints, createTrackedStream) => {
        if (callIndex === 2) {
          return new Promise((resolve) => {
            resolveDirectRebind = () =>
              resolve(createTrackedStream("stream-2(direct-chunks-rebind)"));
          });
        }
        return Promise.resolve(createTrackedStream(`stream-${callIndex}`));
      },
    });

    let tokenCalls = 0;
    let resolveFirstProbeToken;
    let wakeSecondSleep;
    let sleepCalls = 0;
    const states = [];
    const controller = new GeminiFailoverController(
      {
        token: () => {
          tokenCalls++;
          if (tokenCalls === 1) {
            const err = new Error("Gemini：服务暂时不可用（503）。");
            err.status = 503;
            return Promise.reject(err);
          }
          if (tokenCalls === 2) {
            return new Promise((resolve) => {
              resolveFirstProbeToken = () =>
                resolve({
                  token: "probe-token-1",
                  model: "gemini-3.5-transcribe-live",
                  config: {},
                });
            });
          }
          return Promise.resolve({
            token: "probe-token-2",
            model: "gemini-3.5-transcribe-live",
            config: {},
          });
        },
        transcribe: async () => "",
        onFinal() {},
        onInterim() {},
        onState: (s) => states.push(s),
        onLevel() {},
        onError() {},
      },
      {
        preferredMode: "live",
        probeIntervalsMs: [1],
        maxProbes: 1,
        sleep: (_ms, signal) => {
          sleepCalls++;
          if (sleepCalls === 1) return tick();
          return new Promise((resolve) => {
            if (signal.aborted) {
              resolve();
              return;
            }
            const finish = () => {
              signal.removeEventListener("abort", finish);
              resolve();
            };
            wakeSecondSleep = finish;
            signal.addEventListener("abort", finish, { once: true });
          });
        },
      },
    );

    try {
      await controller.start("mic-1");
      const d1 = Date.now() + 2000;
      while (!resolveFirstProbeToken && Date.now() < d1) await tick();

      // Call activeChunks.rebindMic directly (bypassing controller.rebindMic).
      const directRebind = controller.activeChunks.rebindMic("mic-2");
      await tick();
      assert.equal(typeof resolveDirectRebind, "function");

      // Complete connectOnly() while direct rebind is in progress.
      resolveFirstProbeToken();
      const d2 = Date.now() + 2000;
      while (!wakeSecondSleep && Date.now() < d2) await tick();
      assert.equal(controller.lifecycleState, "fallback");
      assert.equal(controller.currentProbeState, "probing");
      assert.equal(states.includes("stopped"), false);
      assert.equal(fake.sockets[0].readyState, 3, "deferred candidate must be cleaned up");

      // Finish direct rebind, then wake next probe -> promotes to Live even with maxProbes: 1.
      resolveDirectRebind();
      assert.equal(await directRebind, true);
      wakeSecondSleep();
      const d3 = Date.now() + 2000;
      while (controller.lifecycleState !== "live" && Date.now() < d3) await tick();
      assert.equal(controller.lifecycleState, "live");
      assert.equal(controller.currentProbeState, "idle");

      await controller.stop();
      assert.equal(fake.openTracks().length, 0);
      assert.equal(fake.openContexts().length, 0);
    } finally {
      await controller.cleanup();
      fake.restore();
    }
  }
});

test("Scenario B3: retryLiveNow waits for an active rebindMic and promotes to Live once rebind resolves", async () => {
  let resolveRebindStream;
  const fake = setupTrackedFakeBrowser({
    getUserMediaImpl: (callIndex, _constraints, createTrackedStream) => {
      if (callIndex === 2) {
        return new Promise((resolve) => {
          resolveRebindStream = () =>
            resolve(createTrackedStream("stream-2(manual-retry-rebind)"));
        });
      }
      return Promise.resolve(createTrackedStream(`stream-${callIndex}`));
    },
  });

  let allowLive = false;
  const controller = new GeminiFailoverController(
    {
      token: async () => {
        if (!allowLive) {
          const err = new Error("Gemini：服务暂时不可用（503）。");
          err.status = 503;
          throw err;
        }
        return {
          token: "manual-retry-token",
          model: "gemini-3.5-transcribe-live",
          config: {},
        };
      },
      transcribe: async () => "",
      onFinal() {},
      onInterim() {},
      onState() {},
      onLevel() {},
      onError() {},
    },
    {
      preferredMode: "live",
      maxProbes: 0,
    },
  );

  try {
    await controller.start("mic-1");
    assert.equal(controller.currentProbeState, "exhausted");

    const rebindPromise = controller.rebindMic("mic-2");
    await tick();
    assert.equal(typeof resolveRebindStream, "function");

    allowLive = true;
    const retryPromise = controller.retryLiveNow();
    await tick();
    await tick();
    assert.equal(controller.lifecycleState, "fallback");

    resolveRebindStream();
    assert.equal(await rebindPromise, true);
    assert.equal(await retryPromise, true);
    assert.equal(controller.lifecycleState, "live");
    assert.equal(controller.currentProbeState, "idle");

    await controller.stop();
    assert.equal(fake.openTracks().length, 0);
    assert.equal(fake.openContexts().length, 0);
  } finally {
    await controller.cleanup();
    fake.restore();
  }
});

test("Scenario B4: microphone error during GeminiChunks.rebindMic cancels probes cleanly and rejects without hanging", async () => {
  let rejectRebindStream;
  const fake = setupTrackedFakeBrowser({
    getUserMediaImpl: (callIndex, _constraints, createTrackedStream) => {
      if (callIndex === 2) {
        return new Promise((_resolve, reject) => {
          rejectRebindStream = () =>
            reject(Object.assign(new Error("Permission denied"), { name: "NotAllowedError" }));
        });
      }
      return Promise.resolve(createTrackedStream(`stream-${callIndex}`));
    },
  });

  let wakeProbeSleep;
  let tokenCalls = 0;
  const controller = new GeminiFailoverController(
    {
      token: async () => {
        tokenCalls++;
        const err = new Error("Gemini：服务暂时不可用（503）。");
        err.status = 503;
        throw err;
      },
      transcribe: async () => "",
      onFinal() {},
      onInterim() {},
      onState() {},
      onLevel() {},
      onError() {},
    },
    {
      preferredMode: "live",
      probeIntervalsMs: [10],
      maxProbes: 2,
      sleep: (_ms, signal) =>
        new Promise((resolve) => {
          if (signal.aborted) {
            resolve();
            return;
          }
          const finish = () => {
            signal.removeEventListener("abort", finish);
            resolve();
          };
          wakeProbeSleep = finish;
          signal.addEventListener("abort", finish, { once: true });
        }),
    },
  );

  try {
    await controller.start("mic-1");
    assert.equal(controller.currentProbeState, "probing");
    assert.equal(tokenCalls, 1);

    const rebindPromise = controller.rebindMic("mic-denied");
    await tick();
    assert.equal(typeof rejectRebindStream, "function");

    // Wake probe loop so it awaits the active rebind.
    wakeProbeSleep();
    await tick();

    // Fail rebind with NotAllowedError.
    rejectRebindStream();
    await assert.rejects(() => rebindPromise, /麦克风权限被拒绝/);
    await tick();
    await tick();

    assert.equal(
      controller.currentProbeState,
      "idle",
      "probes must be cancelled cleanly and not remain stuck in probing",
    );
    assert.equal(tokenCalls, 1, "must not launch Live probe after mic rebind failure");
    assert.equal(controller.activeChunks.isCaptureActive(), false);

    await controller.stop();
    assert.equal(fake.openTracks().length, 0);
    assert.equal(fake.openContexts().length, 0);
  } finally {
    await controller.cleanup();
    fake.restore();
  }
});

