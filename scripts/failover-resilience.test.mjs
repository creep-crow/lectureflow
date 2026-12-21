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
const liveUrl = asModule(
  (await compile("../lib/gemini-live.ts")).replace(
    'from "./mic-capture"',
    "from " + JSON.stringify(micUrl),
  ),
);
const chunksUrl = asModule(
  (await compile("../lib/gemini-chunks.ts")).replace(
    'from "./mic-capture"',
    "from " + JSON.stringify(micUrl),
  ),
);
const failoverUrl = asModule(
  (await compile("../lib/gemini-failover.ts"))
    .replace('from "./gemini-chunks"', "from " + JSON.stringify(chunksUrl))
    .replace('from "./gemini-live"', "from " + JSON.stringify(liveUrl))
    .replace('from "./mic-capture"', "from " + JSON.stringify(micUrl)),
);
const resilienceUrl = asModule(await compile("../lib/gemini-resilience.ts"));

const {
  computeBackoffDelay,
  dedupeOverlapTranscript,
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

  // Direct unit checks on overlap deduplication
  assert.equal(
    dedupeOverlapTranscript("Hello world today", "today we learn."),
    "we learn.",
  );
  assert.equal(
    dedupeOverlapTranscript("Hello world", "Next sentence starts fresh."),
    "Next sentence starts fresh.",
  );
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
    assert.deepEqual(finals, ["New connection continues normally."]);

    // Closing old draining socket afterward must not disrupt the new socket either.
    oldSocket.close();
    await tick();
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

  // ConnectionSettings receives locked={recording} and translationLocked={recording || c.translationPending > 0}
  assert.match(
    pageSource,
    /<ConnectionSettings[\s\S]*locked=\{recording\}[\s\S]*translationLocked=\{recording \|\| c\.translationPending > 0\}/,
  );
  // Recording mode select uses disabled={locked}, NOT translationDisabled
  assert.match(
    settingsSource,
    /id=\{modeId\}\s+disabled=\{locked\}/,
  );
  // Session badge renders fallback state
  assert.match(pageSource, /badge-fallback/);
  assert.match(pageSource, /自动降级 · 分段/);
  // useClassroom wires GeminiFailoverController and cancels probes on manual chunks selection
  assert.match(hookSource, /new GeminiFailoverController\(/);
  assert.match(hookSource, /cancelProbes\(\)/);
});
