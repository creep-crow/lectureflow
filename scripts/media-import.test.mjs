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
const retryAfterUrl = asModule(await compile("../lib/retry-after.ts"));
const topTypesUrl = asModule(await compile("../lib/classroom-types.ts"));
const topPollingUrl = asModule(await compile("../lib/classroom-polling.ts"));
const topSemanticUrl = asModule(await compile("../lib/semantic-translation.ts"));
const topClientUrl = asModule(
  (await compile("../lib/classroom-client.ts"))
    .replace('from "./classroom-types"', "from " + JSON.stringify(topTypesUrl))
    .replace('from "./classroom-polling"', "from " + JSON.stringify(topPollingUrl))
    .replace(
      'from "./semantic-translation"',
      "from " + JSON.stringify(topSemanticUrl),
    ),
);
const chunksUrl = asModule(
  (await compile("../lib/gemini-chunks.ts"))
    .replace('from "./mic-capture"', "from " + JSON.stringify(micUrl))
    .replace('from "./retry-after"', "from " + JSON.stringify(retryAfterUrl)),
);
const { MAX_JOB_PCM_BYTES, wavBase64 } = await import(chunksUrl);
const mediaImport = await import(
  asModule(
    (await compile("../lib/media-import.ts"))
      .replace('from "./classroom-client"', "from " + JSON.stringify(topClientUrl))
      .replace('from "./gemini-chunks"', "from " + JSON.stringify(chunksUrl))
      .replace('from "./mic-capture"', "from " + JSON.stringify(micUrl))
      .replace('from "./retry-after"', "from " + JSON.stringify(retryAfterUrl)),
  )
);

const {
  IMPORT_SAMPLE_RATE,
  IMPORT_BYTES_PER_SECOND,
  IMPORT_CHUNK_SECONDS,
  MAX_IMPORT_FILE_BYTES,
  MAX_IMPORT_DURATION_SECONDS,
  validateMediaFile,
  deriveClassroomTitle,
  formatFileSize,
  formatMediaDuration,
  float32ToInt16Pcm,
  decodeAndResampleMedia,
  slicePcmIntoChunks,
  transcribeMediaChunks,
  waitWithAbort,
  transcribeGeminiChunk,
  runChunkedMediaImport,
} = mediaImport;

test("validateMediaFile accepts supported audio/video formats and rejects unsupported or oversized files", () => {
  for (const [name, type, expectedKind] of [
    ["lecture01.mp3", "audio/mpeg", "audio"],
    ["voice-memo.m4a", "audio/mp4", "audio"],
    ["recording.wav", "audio/wav", "audio"],
    ["seminar.ogg", "audio/ogg", "audio"],
    ["lossless.flac", "audio/flac", "audio"],
    ["capture.webm", "video/webm", "video"],
    ["CS229_Lecture04.mp4", "video/mp4", "video"],
    ["audio-only.webm", "audio/webm", "audio"],
  ]) {
    const res = validateMediaFile({ name, size: 1024 * 1024, type });
    assert.equal(res.ok, true, `${name} should be accepted`);
    assert.equal(res.kind, expectedKind);
  }

  // Unsupported containers must be rejected even if MIME is empty.
  for (const bad of ["lecture.mkv", "memo.wma", "clip.avi", "notes.pdf"]) {
    const res = validateMediaFile({ name: bad, size: 1024, type: "" });
    assert.equal(res.ok, false, `${bad} should be rejected`);
    assert.match(res.error, /MP3|WAV|M4A|MP4/);
  }

  // Empty file
  const empty = validateMediaFile({ name: "empty.mp3", size: 0, type: "audio/mpeg" });
  assert.equal(empty.ok, false);
  assert.match(empty.error, /为空/);

  // Oversized file (> 200 MB)
  const huge = validateMediaFile({
    name: "huge.mp4",
    size: MAX_IMPORT_FILE_BYTES + 1,
    type: "video/mp4",
  });
  assert.equal(huge.ok, false);
  assert.match(huge.error, /200\.0 MB/);
});

test("deriveClassroomTitle and formatting helpers produce clean UI labels", () => {
  assert.equal(
    deriveClassroomTitle("CS229_Lecture04_LinearModels.mp4"),
    "CS229 Lecture04 LinearModels",
  );
  assert.equal(deriveClassroomTitle("   .mp3"), "导入的英语课堂");
  assert.equal(formatFileSize(512), "512 B");
  assert.equal(formatFileSize(42.8 * 1024 * 1024), "42.8 MB");
  assert.equal(formatMediaDuration(3134), "52:14");
  assert.equal(formatMediaDuration(3661), "01:01:01");
});

test("float32ToInt16Pcm clamps out-of-range samples and writes little-endian 16-bit PCM", () => {
  const pcm = float32ToInt16Pcm(new Float32Array([0, 0.5, -0.5, 2, -2, Number.NaN]));
  const view = new DataView(pcm.buffer);
  assert.deepEqual(
    Array.from({ length: 6 }, (_, i) => view.getInt16(i * 2, true)),
    [0, 16384, -16384, 32767, -32768, 0],
  );
});

test("decodeAndResampleMedia decodes, resamples to 16 kHz mono, enforces duration ceiling, and closes AudioContext", async () => {
  let closed = false;
  let offlineArgs = null;

  class MockAudioContext {
    async decodeAudioData() {
      return { duration: 2.5, length: 120000, sampleRate: 48000 };
    }
    async close() {
      closed = true;
    }
  }

  class MockOfflineAudioContext {
    constructor(channels, length, sampleRate) {
      offlineArgs = { channels, length, sampleRate };
      this.destination = {};
    }
    createBufferSource() {
      return {
        buffer: null,
        connect() {},
        start() {},
      };
    }
    async startRendering() {
      const mono = new Float32Array(offlineArgs.length);
      mono[0] = 0.25;
      mono[mono.length - 1] = -0.25;
      return { getChannelData: () => mono };
    }
  }

  const fakeFile = {
    name: "lecture.mp3",
    size: 4096,
    type: "audio/mpeg",
    async arrayBuffer() {
      return new Uint8Array([1, 2, 3, 4]).buffer;
    },
  };

  const result = await decodeAndResampleMedia(fakeFile, {
    AudioContextCtor: MockAudioContext,
    OfflineAudioContextCtor: MockOfflineAudioContext,
  });

  assert.equal(closed, true);
  assert.deepEqual(offlineArgs, {
    channels: 1,
    length: Math.ceil(2.5 * IMPORT_SAMPLE_RATE),
    sampleRate: IMPORT_SAMPLE_RATE,
  });
  assert.equal(result.sampleRate, IMPORT_SAMPLE_RATE);
  assert.equal(result.durationSeconds, 2.5);
  assert.equal(result.pcm.byteLength, result.sampleCount * 2);

  // Duration ceiling (> 2 hours) rejected before OfflineAudioContext allocation
  let offlineCalled = false;
  class TooLongAudioContext {
    async decodeAudioData() {
      return {
        duration: MAX_IMPORT_DURATION_SECONDS + 10,
        length: 48000 * (MAX_IMPORT_DURATION_SECONDS + 10),
        sampleRate: 48000,
      };
    }
    async close() {}
  }
  await assert.rejects(
    () =>
      decodeAndResampleMedia(fakeFile, {
        AudioContextCtor: TooLongAudioContext,
        OfflineAudioContextCtor: class {
          constructor() {
            offlineCalled = true;
          }
        },
      }),
    /上限/,
  );
  assert.equal(offlineCalled, false);

  // Corrupted file decode failure
  class FailingAudioContext {
    async decodeAudioData() {
      throw new Error("EncodingError");
    }
    async close() {}
  }
  await assert.rejects(
    () =>
      decodeAndResampleMedia(fakeFile, {
        AudioContextCtor: FailingAudioContext,
        OfflineAudioContextCtor: MockOfflineAudioContext,
      }),
    /无法解码/,
  );
});

test("slicePcmIntoChunks creates 18s windows with 1s overlap strictly under 800,000-char base64 limit", () => {
  const totalSeconds = 40;
  const pcm = new Uint8Array(totalSeconds * IMPORT_BYTES_PER_SECOND);
  const chunks = slicePcmIntoChunks(pcm);

  assert.equal(chunks.length, 3);
  assert.equal(chunks[0].offsetMs, 0);
  assert.equal(chunks[0].hasOverlap, false);
  assert.equal(chunks[0].pcm.byteLength, IMPORT_CHUNK_SECONDS * IMPORT_BYTES_PER_SECOND);

  assert.equal(chunks[1].offsetMs, 17000);
  assert.equal(chunks[1].hasOverlap, true);
  assert.equal(chunks[1].pcm.byteLength, IMPORT_CHUNK_SECONDS * IMPORT_BYTES_PER_SECOND);

  assert.equal(chunks[2].offsetMs, 34000);
  assert.equal(chunks[2].hasOverlap, true);
  assert.equal(chunks[2].pcm.byteLength, 6 * IMPORT_BYTES_PER_SECOND);

  for (const chunk of chunks) {
    assert.ok(chunk.pcm.byteLength <= MAX_JOB_PCM_BYTES);
    const encoded = wavBase64([chunk.pcm], IMPORT_SAMPLE_RATE);
    assert.ok(encoded.length <= 800000, `encoded length ${encoded.length} exceeded 800,000`);
    assert.ok(encoded.length >= 64);
  }

  // Short audio (< 18s) yields 1 chunk
  const shortChunks = slicePcmIntoChunks(new Uint8Array(5 * IMPORT_BYTES_PER_SECOND));
  assert.equal(shortChunks.length, 1);
  assert.equal(shortChunks[0].offsetMs, 0);
  assert.equal(shortChunks[0].hasOverlap, false);

  // 18.1s audio must include the short 0.1s tail rather than truncating at 18s
  const eighteenPointOneSamples = Math.round(18.1 * IMPORT_SAMPLE_RATE);
  const tailChunks = slicePcmIntoChunks(
    new Uint8Array(eighteenPointOneSamples * 2),
  );
  assert.equal(tailChunks.length, 2);
  assert.equal(tailChunks[0].startSample, 0);
  assert.equal(tailChunks[0].endSample, IMPORT_CHUNK_SECONDS * IMPORT_SAMPLE_RATE);
  assert.equal(tailChunks[1].offsetMs, 17000);
  assert.equal(tailChunks[1].hasOverlap, true);
  assert.equal(tailChunks[1].endSample, eighteenPointOneSamples);
});

test("transcribeMediaChunks invalidates overlap after silence so repeated utterances are preserved", async () => {
  const pcm = new Uint8Array(40 * IMPORT_BYTES_PER_SECOND);
  const chunks = slicePcmIntoChunks(pcm);
  assert.equal(chunks.length, 3);

  const responses = ["We hold this truth.", "", "We hold this truth."];
  let callIndex = 0;
  const emitted = [];

  const summary = await transcribeMediaChunks({
    chunks,
    transcribe: async () => responses[callIndex++],
    onChunkTranscript: (result) => {
      emitted.push(result);
    },
  });

  assert.equal(summary.cancelled, false);
  assert.equal(summary.completedChunks, 3);
  assert.equal(summary.emittedCount, 2);
  assert.deepEqual(
    emitted.map((e) => ({ offsetMs: e.offsetMs, text: e.text })),
    [
      { offsetMs: 0, text: "We hold this truth." },
      { offsetMs: 34000, text: "We hold this truth." },
    ],
  );
});

test("transcribeMediaChunks deduplicates overlap, passes prior context, retries transient errors, and supports clean abort", async () => {
  const pcm = new Uint8Array(40 * IMPORT_BYTES_PER_SECOND);
  const chunks = slicePcmIntoChunks(pcm);
  const contexts = [];
  const emitted = [];
  const sleepCalls = [];
  let chunk1Attempts = 0;

  const summary = await transcribeMediaChunks({
    chunks,
    random: () => 0,
    sleep: async (ms) => {
      sleepCalls.push(ms);
    },
    transcribe: async (audioBase64, previousTranscript) => {
      assert.ok(audioBase64.length <= 800000);
      contexts.push(previousTranscript);
      const idx = contexts.length;
      if (idx === 1) {
        return "Today we introduce gradient descent for linear regression.";
      }
      if (idx === 2) {
        chunk1Attempts++;
        const err = new Error("Rate limited");
        err.status = 429;
        err.retryAfter = "2";
        throw err;
      }
      if (idx === 3) {
        chunk1Attempts++;
        return "for linear regression. Next we derive the normal equations.";
      }
      return "the normal equations. Finally we evaluate convergence.";
    },
    onChunkTranscript: (result) => {
      emitted.push(result);
    },
  });

  assert.equal(summary.cancelled, false);
  assert.equal(summary.completedChunks, 3);
  assert.equal(chunk1Attempts, 2);
  assert.deepEqual(sleepCalls, [2000]);
  assert.equal(contexts[0], undefined);
  assert.match(contexts[1], /gradient descent/);
  assert.deepEqual(
    emitted.map((e) => ({ offsetMs: e.offsetMs, text: e.text })),
    [
      {
        offsetMs: 0,
        text: "Today we introduce gradient descent for linear regression.",
      },
      {
        offsetMs: 17000,
        text: "Next we derive the normal equations.",
      },
      {
        offsetMs: 34000,
        text: "Finally we evaluate convergence.",
      },
    ],
  );

  // Mid-import cancellation via AbortController preserves already emitted segments and stops further calls
  const controller = new AbortController();
  const partial = [];
  let transcribeCalls = 0;
  const cancelSummary = await transcribeMediaChunks({
    chunks,
    signal: controller.signal,
    transcribe: async () => {
      transcribeCalls++;
      if (transcribeCalls === 1) {
        return "First chunk saved before cancel.";
      }
      throw new Error("Should not be called after abort");
    },
    onChunkTranscript: (res) => {
      partial.push(res);
      controller.abort();
    },
  });

  assert.equal(cancelSummary.cancelled, true);
  assert.equal(transcribeCalls, 1);
  assert.equal(partial.length, 1);
  assert.equal(partial[0].text, "First chunk saved before cancel.");

  // Auth failures (401) must fail immediately without retries
  let authCalls = 0;
  await assert.rejects(
    () =>
      transcribeMediaChunks({
        chunks,
        sleep: async () => {
          throw new Error("Should not sleep on auth failure");
        },
        transcribe: async () => {
          authCalls++;
          const err = new Error("Invalid API key");
          err.status = 401;
          throw err;
        },
      }),
    /Invalid API key/,
  );
  assert.equal(authCalls, 1);
});

async function loadRecordsMediaImport() {
  const typesUrl = asModule(await compile("../lib/classroom-types.ts"));
  const pollingUrl = asModule(await compile("../lib/classroom-polling.ts"));
  const semanticUrl = asModule(await compile("../lib/semantic-translation.ts"));
  const clientUrl = asModule(
    (await compile("../lib/classroom-client.ts"))
      .replace('from "./classroom-types"', "from " + JSON.stringify(typesUrl))
      .replace('from "./classroom-polling"', "from " + JSON.stringify(pollingUrl))
      .replace(
        'from "./semantic-translation"',
        "from " + JSON.stringify(semanticUrl),
      ),
  );
  const streamUrl = asModule(await compile("../lib/translation-stream.ts"));
  const translationClientUrl = asModule(
    (await compile("../lib/translation-client.ts"))
      .replace('from "./classroom-client"', "from " + JSON.stringify(clientUrl))
      .replace(
        'from "./translation-stream"',
        "from " + JSON.stringify(streamUrl),
      ),
  );
  const zodUrl = import.meta.resolve("zod");
  const translationConfigUrl = asModule(
    (await compile("../lib/translation-config.ts")).replaceAll(
      'from "zod"',
      "from " + JSON.stringify(zodUrl),
    ),
  );
  const prefsUrl = asModule(
    (await compile("../lib/connection-preferences.ts")).replaceAll(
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
  const saveQueueUrl = asModule(await compile("../lib/save-queue.ts"));
  const idbHelpersUrl = asModule(await compile("../lib/idb-helpers.ts"));
  const segmentJournalUrl = asModule(
    (await compile("../lib/segment-journal.ts"))
      .replace('from "./idb-helpers"', "from " + JSON.stringify(idbHelpersUrl))
      .replace(
        'from "./semantic-translation"',
        "from " + JSON.stringify(semanticUrl),
      ),
  );
  const segmentSyncUrl = asModule(await compile("../lib/segment-sync.ts"));
  const fastTranslationUrl = asModule(
    (await compile("../lib/fast-translation.ts"))
      .replace('from "./retry-after"', "from " + JSON.stringify(retryAfterUrl))
      .replace(
        'from "./semantic-translation"',
        "from " + JSON.stringify(semanticUrl),
      ),
  );
  const mediaImportUrl = asModule(
    (await compile("../lib/media-import.ts"))
      .replace('from "./classroom-client"', "from " + JSON.stringify(clientUrl))
      .replace('from "./gemini-chunks"', "from " + JSON.stringify(chunksUrl))
      .replace('from "./mic-capture"', "from " + JSON.stringify(micUrl))
      .replace('from "./retry-after"', "from " + JSON.stringify(retryAfterUrl)),
  );
  const recordsImportCode = (await compile("../lib/records-media-import.ts"))
    .replace('from "@/lib/classroom-client"', "from " + JSON.stringify(clientUrl))
    .replace(
      'from "@/lib/connection-preferences"',
      "from " + JSON.stringify(prefsUrl),
    )
    .replace(
      'from "@/lib/fast-translation"',
      "from " + JSON.stringify(fastTranslationUrl),
    )
    .replace(
      'from "@/lib/media-import"',
      "from " + JSON.stringify(mediaImportUrl),
    )
    .replace('from "@/lib/mic-capture"', "from " + JSON.stringify(micUrl))
    .replace('from "@/lib/save-queue"', "from " + JSON.stringify(saveQueueUrl))
    .replace(
      'from "@/lib/segment-journal"',
      "from " + JSON.stringify(segmentJournalUrl),
    )
    .replace(
      'from "@/lib/segment-sync"',
      "from " + JSON.stringify(segmentSyncUrl),
    )
    .replace(
      'from "@/lib/translation-client"',
      "from " + JSON.stringify(translationClientUrl),
    )
    .replace(
      'from "@/lib/translation-config"',
      "from " + JSON.stringify(translationConfigUrl),
    )
    .replace(
      'from "@/lib/translation-key-pool"',
      "from " + JSON.stringify(keyPoolUrl),
    );
  const [recordsMod, journalMod] = await Promise.all([
    import(asModule(recordsImportCode)),
    import(segmentJournalUrl),
  ]);
  return { ...recordsMod, ...journalMod };
}

function createFakeAudioEnv(durationSeconds = 2) {
  const origAudioContext = globalThis.AudioContext;
  const origOfflineAudioContext = globalThis.OfflineAudioContext;

  class MockAudioContext {
    async decodeAudioData() {
      return {
        duration: durationSeconds,
        length: Math.round(durationSeconds * 48000),
        sampleRate: 48000,
      };
    }
    async close() {}
  }

  class MockOfflineAudioContext {
    constructor(_channels, length) {
      this._length = length;
      this.destination = {};
    }
    createBufferSource() {
      return { buffer: null, connect() {}, start() {} };
    }
    async startRendering() {
      return { getChannelData: () => new Float32Array(this._length) };
    }
  }

  globalThis.AudioContext = MockAudioContext;
  globalThis.OfflineAudioContext = MockOfflineAudioContext;

  return {
    file: {
      name: "lecture.mp3",
      size: 2048,
      type: "audio/mpeg",
      async arrayBuffer() {
        return new Uint8Array([1, 2, 3, 4]).buffer;
      },
    },
    restore() {
      globalThis.AudioContext = origAudioContext;
      globalThis.OfflineAudioContext = origOfflineAudioContext;
    },
  };
}

const fastSaveRetry = {
  maxAttempts: 3,
  baseDelayMs: 5,
  maxDelayMs: 20,
  flushIntervalMs: 20,
};

const baseImportSettings = {
  geminiKey: "test-gemini-key",
  deepseekKey: "test-trans-key",
  translationKeys: ["test-trans-key"],
  chunkModel: "gemini-2.5-flash",
  translationModel: "deepseek-chat",
  translationUrl: "",
  translationProtocol: "openai",
  translationStream: false,
  translationThinking: false,
  translationThinkingControl: false,
  translationConcurrency: 1,
};

test("runRecordsMediaImport waits for queueSave ack before reporting savedSegments, fails cleanly on 503, tracks failed translations, and honors 180s thinking-mode timeout", async () => {
  const { runRecordsMediaImport } = await loadRecordsMediaImport();
  const origFetch = globalThis.fetch;
  const origTimeout = AbortSignal.timeout;
  const env = createFakeAudioEnv(2);

  try {
    // 1. Verify onProgress never reports savedSegments > 0 while POST /segments is still in flight.
    let releaseSave;
    const savePending = new Promise((resolve) => {
      releaseSave = resolve;
    });
    const eventsBeforeAck = [];
    const allEvents = [];
    let saveAcked = false;

    globalThis.fetch = async (url, init) => {
      const path = String(url);
      if (path === "/api/classrooms" && init?.method === "POST") {
        return new Response(JSON.stringify({ id: "cls-rec-1", title: "Rec" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (path === "/api/gemini/transcribe") {
        return new Response(
          JSON.stringify({ text: "Linear algebra starts here." }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        );
      }
      if (path === "/api/classrooms/cls-rec-1/segments") {
        if (!saveAcked) {
          await savePending;
          saveAcked = true;
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (path === "/api/translate") {
        return new Response(JSON.stringify({ translation: "线性代数从这里开始。" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (path === "/api/translate/segments") {
        return new Response(JSON.stringify({ groups: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    const runPromise = runRecordsMediaImport({
      file: env.file,
      title: "Rec",
      settings: baseImportSettings,
      signal: new AbortController().signal,
      onProgress: (ev) => {
        allEvents.push(ev);
        if (!saveAcked) {
          eventsBeforeAck.push(ev);
        }
      },
    });

    // Wait until onChunkTranscript has queued the save and emitted pre-ack progress.
    const waitDeadline = Date.now() + 2000;
    while (
      !eventsBeforeAck.some((e) => (e.queuedSegments ?? 0) > 0) &&
      Date.now() < waitDeadline
    ) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok(
      eventsBeforeAck.some((e) => (e.queuedSegments ?? 0) === 1),
      "expected queuedSegments=1 while POST /segments is in flight",
    );
    assert.ok(
      eventsBeforeAck.every((e) => e.savedSegments === 0),
      "savedSegments must remain 0 before queueSave finishes",
    );

    releaseSave();
    const okResult = await runPromise;
    assert.equal(okResult.phase, "completed");
    assert.equal(okResult.savedSegments, 1);
    assert.equal(okResult.queuedSegments, 0);
    assert.equal(okResult.failedTranslations, 0);

    // 2. Persistent 503 on /segments must retry, never report savedSegments=1, and reject after retries exhaust.
    const failedEvents = [];
    let persistent503Posts = 0;
    globalThis.fetch = async (url, init) => {
      const path = String(url);
      if (path === "/api/classrooms" && init?.method === "POST") {
        return new Response(JSON.stringify({ id: "cls-rec-503", title: "Rec" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (path === "/api/gemini/transcribe") {
        return new Response(JSON.stringify({ text: "Offline segment." }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (path === "/api/classrooms/cls-rec-503/segments") {
        persistent503Posts++;
        return new Response(JSON.stringify({ error: "offline" }), {
          status: 503,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (path === "/api/translate") {
        return new Response(JSON.stringify({ translation: "离线片段。" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    await assert.rejects(
      () =>
        runRecordsMediaImport({
          file: env.file,
          title: "Rec",
          settings: baseImportSettings,
          signal: new AbortController().signal,
          onProgress: (ev) => failedEvents.push(ev),
          saveRetry: fastSaveRetry,
        }),
      /offline/,
    );
    assert.ok(
      persistent503Posts >= fastSaveRetry.maxAttempts,
      `expected retry attempts before exhausting on 503, saw ${persistent503Posts}`,
    );
    assert.ok(
      failedEvents.every((e) => e.savedSegments === 0),
      "savedSegments must remain 0 when /segments returns 503",
    );

    // 3. Saved English + failed draft translation reports phase='partial' with failedTranslations=1.
    globalThis.fetch = async (url, init) => {
      const path = String(url);
      if (path === "/api/classrooms" && init?.method === "POST") {
        return new Response(JSON.stringify({ id: "cls-rec-tr", title: "Rec" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (path === "/api/gemini/transcribe") {
        return new Response(JSON.stringify({ text: "Quantum mechanics basics." }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (path === "/api/classrooms/cls-rec-tr/segments") {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (path === "/api/translate") {
        return new Response(JSON.stringify({ error: "Upstream translation failed" }), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    const partialResult = await runRecordsMediaImport({
      file: env.file,
      title: "Rec",
      settings: baseImportSettings,
      signal: new AbortController().signal,
      onProgress: () => {},
    });

    assert.equal(partialResult.phase, "partial");
    assert.equal(partialResult.savedSegments, 1);
    assert.equal(partialResult.queuedSegments, 0);
    assert.equal(partialResult.failedTranslations, 1);
    assert.equal(partialResult.transcribedSegments, 1);

    // 4. Non-streaming thinking mode applies the 180000ms timeout budget on refine (aligned with #83).
    const seenAllTimeouts = [];
    const refineInits = [];
    AbortSignal.timeout = (ms) => {
      seenAllTimeouts.push(ms);
      return origTimeout.call(AbortSignal, ms);
    };
    globalThis.fetch = async (url, init) => {
      const path = String(url);
      if (path === "/api/classrooms" && init?.method === "POST") {
        return new Response(JSON.stringify({ id: "cls-rec-think", title: "Think" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (path === "/api/gemini/transcribe") {
        return new Response(
          JSON.stringify({ text: "First sentence for thinking. Second sentence for thinking." }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        );
      }
      if (path === "/api/classrooms/cls-rec-think/segments") {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (path === "/api/translate") {
        return new Response(
          JSON.stringify({
            translation: "思考模式测试句。",
            fidelityPassed: false,
          }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        );
      }
      if (path === "/api/translate/segments") {
        refineInits.push(init);
        const body = JSON.parse(init.body);
        return new Response(
          JSON.stringify({
            groups: [
              {
                ids: body.fragments.map((f) => f.id),
                translation: "思考模式精修译文。",
              },
            ],
          }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        );
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    const thinkResult = await runRecordsMediaImport({
      file: env.file,
      title: "Think",
      settings: {
        ...baseImportSettings,
        translationStream: false,
        translationThinking: true,
      },
      signal: new AbortController().signal,
      onProgress: () => {},
    });

    assert.equal(thinkResult.phase, "completed");
    assert.ok(refineInits.length >= 1, "expected refine request to run");
    assert.ok(
      seenAllTimeouts.includes(180000),
      `expected 180000ms timeout budget for thinking-mode non-streaming refine, saw: ${JSON.stringify(seenAllTimeouts)}`,
    );
    for (const init of refineInits) {
      assert.equal(
        Object.prototype.hasOwnProperty.call(init, "timeoutMs"),
        false,
        "timeoutMs must be stripped before fetch()",
      );
    }
  } finally {
    AbortSignal.timeout = origTimeout;
    globalThis.fetch = origFetch;
    env.restore();
  }
});

test("ImportMediaDialog status copy distinguishes acknowledged saves, queued sync, and failed translation", async () => {
  const source = await readFile(
    new URL("../components/import-media-dialog.tsx", import.meta.url),
    "utf8",
  );
  // Extract pure helper functions via minimal stubbed import
  const noopStub = asModule(`
    export function useEffect() {}
    export function useRef(v) { return { current: v }; }
    export function useState(v) { return [v, () => {}]; }
    export const AlertCircle = () => null;
    export const CheckCircle2 = () => null;
    export const FileAudio = () => null;
    export const FileVideo = () => null;
    export const Loader2 = () => null;
    export const Settings2 = () => null;
    export const Upload = () => null;
    export const Dialog = () => null;
    export const DialogContent = () => null;
    export const DialogDescription = () => null;
    export const DialogTitle = () => null;
    export const formatTime = () => "00:00";
    export const toRecoveryError = (e) => ({ message: String(e) });
  `);
  const mediaImportUrl = asModule(
    (await compile("../lib/media-import.ts"))
      .replace('from "./classroom-client"', "from " + JSON.stringify(topClientUrl))
      .replace('from "./gemini-chunks"', "from " + JSON.stringify(chunksUrl))
      .replace('from "./mic-capture"', "from " + JSON.stringify(micUrl))
      .replace('from "./retry-after"', "from " + JSON.stringify(retryAfterUrl)),
  );
  const compiled = ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ES2022,
      jsx: ts.JsxEmit.Preserve,
    },
  }).outputText;
  // Strip JSX component body by evaluating just the exported helper functions
  const helpersOnly = compiled.slice(
    0,
    compiled.indexOf("export function ImportMediaDialog"),
  )
    .replaceAll('from "react"', "from " + JSON.stringify(noopStub))
    .replaceAll('from "lucide-react"', "from " + JSON.stringify(noopStub))
    .replaceAll('from "@/components/ui/dialog"', "from " + JSON.stringify(noopStub))
    .replaceAll('from "@/lib/classroom-types"', "from " + JSON.stringify(noopStub))
    .replaceAll('from "@/lib/classroom-client"', "from " + JSON.stringify(noopStub))
    .replaceAll('from "@/lib/media-import"', "from " + JSON.stringify(mediaImportUrl));

  const {
    progressStatusCopy,
    progressWarningNotice,
    resolveEffectiveImportDestination,
  } = await import(asModule(helpersOnly));

  const queuedOnly = {
    phase: "partial",
    completedChunks: 1,
    currentChunk: 1,
    totalChunks: 1,
    savedSegments: 0,
    queuedSegments: 1,
    failedTranslations: 0,
    transcribedSegments: 1,
  };
  assert.match(progressStatusCopy(queuedOnly), /待同步 1 段/);
  assert.doesNotMatch(progressStatusCopy(queuedOnly), /已确认保存/);
  assert.match(progressWarningNotice(queuedOnly), /本地同步队列/);

  const mixed = {
    phase: "partial",
    completedChunks: 2,
    currentChunk: 2,
    totalChunks: 2,
    savedSegments: 2,
    queuedSegments: 1,
    failedTranslations: 1,
    transcribedSegments: 3,
  };
  assert.match(progressStatusCopy(mixed), /已确认保存 2 段/);
  assert.match(progressStatusCopy(mixed), /待同步 1 段/);
  assert.match(progressStatusCopy(mixed), /翻译失败 1 段/);
  assert.match(progressWarningNotice(mixed), /同步.*翻译/);

  const translationOnly = {
    phase: "partial",
    completedChunks: 1,
    currentChunk: 1,
    totalChunks: 1,
    savedSegments: 1,
    queuedSegments: 0,
    failedTranslations: 1,
    transcribedSegments: 1,
  };
  assert.match(progressStatusCopy(translationOnly), /已确认保存 1 段/);
  assert.match(progressStatusCopy(translationOnly), /翻译失败 1 段/);
  assert.match(progressWarningNotice(translationOnly), /重试翻译/);

  const unpersistedTranslation = {
    phase: "partial",
    completedChunks: 1,
    currentChunk: 1,
    totalChunks: 1,
    savedSegments: 1,
    queuedSegments: 0,
    failedTranslations: 1,
    unpersistedTranslations: 1,
    unpersistedSegments: 0,
    transcribedSegments: 1,
  };
  assert.match(progressStatusCopy(unpersistedTranslation), /已确认保存 1 段/);
  assert.match(progressStatusCopy(unpersistedTranslation), /翻译失败 1 段/);
  assert.doesNotMatch(progressStatusCopy(unpersistedTranslation), /待同步/);
  assert.match(progressWarningNotice(unpersistedTranslation), /英文原文已保存到服务端/);
  assert.match(progressWarningNotice(unpersistedTranslation), /重新翻译/);
  assert.doesNotMatch(progressWarningNotice(unpersistedTranslation), /已暂存本地同步队列/);

  const unpersistedOriginalOnError = {
    phase: "error",
    completedChunks: 0,
    currentChunk: 1,
    totalChunks: 1,
    savedSegments: 0,
    queuedSegments: 0,
    failedTranslations: 0,
    unpersistedTranslations: 0,
    unpersistedSegments: 1,
    transcribedSegments: 1,
  };
  assert.equal(progressStatusCopy(unpersistedOriginalOnError), "导入中断 · 未保存 1 段");
  assert.doesNotMatch(progressStatusCopy(unpersistedOriginalOnError), /待同步/);
  assert.match(progressWarningNotice(unpersistedOriginalOnError), /英文原文片段未能保存到服务端/);
  assert.match(progressWarningNotice(unpersistedOriginalOnError), /重新导入/);
  assert.doesNotMatch(progressWarningNotice(unpersistedOriginalOnError), /已暂存本地同步队列/);

  const genericError = {
    phase: "error",
    completedChunks: 0,
    currentChunk: 0,
    totalChunks: 0,
    savedSegments: 0,
    queuedSegments: 0,
    failedTranslations: 0,
    unpersistedTranslations: 0,
    unpersistedSegments: 0,
    transcribedSegments: 0,
  };
  assert.equal(progressStatusCopy(genericError), "导入失败");
  assert.equal(progressWarningNotice(genericError), "");

  // Classroom transition guard destination resolution (never silently flips "new" to "current")
  assert.equal(resolveEffectiveImportDestination("new", false, true), "new");
  assert.equal(resolveEffectiveImportDestination("new", false, false), "new");
  assert.equal(resolveEffectiveImportDestination("new", true, true), "new");
  assert.equal(resolveEffectiveImportDestination("current", false, false), "current");
  assert.equal(resolveEffectiveImportDestination("current", true, false), "new");
});

test("runRecordsMediaImport honors cancellation during translating and saving while retaining already acknowledged segments", async () => {
  const { runRecordsMediaImport } = await loadRecordsMediaImport();
  const origFetch = globalThis.fetch;
  const env = createFakeAudioEnv(2);

  try {
    // 1. Cancel 10ms into translating phase while /api/translate is delayed 125ms
    const abortTranslate = new AbortController();
    const translateEvents = [];
    let translatingAt = 0;
    let acknowledgedPosts = 0;

    globalThis.fetch = async (url, init) => {
      const path = String(url);
      if (path === "/api/classrooms" && init?.method === "POST") {
        return new Response(
          JSON.stringify({ id: "cls-rec-cancel-tr", title: "Cancel Tr" }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (path === "/api/gemini/transcribe") {
        return new Response(
          JSON.stringify({ text: "Acknowledged before translating abort." }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (path === "/api/classrooms/cls-rec-cancel-tr/segments") {
        acknowledgedPosts++;
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (path === "/api/translate") {
        await new Promise((resolve) => setTimeout(resolve, 125));
        return new Response(JSON.stringify({ translation: "译文" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    const trResult = await runRecordsMediaImport({
      file: env.file,
      title: "Cancel Tr",
      settings: baseImportSettings,
      signal: abortTranslate.signal,
      onProgress: (ev) => {
        translateEvents.push(ev);
        if (ev.phase === "translating" && !translatingAt) {
          translatingAt = Date.now();
          setTimeout(() => abortTranslate.abort(), 10);
        }
      },
    });
    const trElapsed = Date.now() - translatingAt;

    assert.ok(translatingAt > 0, "expected translating phase before abort");
    assert.equal(trResult.phase, "cancelled");
    assert.equal(trResult.cancelled, true);
    assert.equal(trResult.classroomId, "cls-rec-cancel-tr");
    assert.equal(trResult.savedSegments, 1, "already acknowledged segment must be retained");
    assert.equal(trResult.queuedSegments, 0);
    assert.equal(trResult.failedTranslations, 0, "abort must not be counted as a translation failure");
    assert.equal(acknowledgedPosts, 1);
    assert.ok(trElapsed < 100, `expected prompt cancellation (<100ms), took ${trElapsed}ms`);
    assert.equal(translateEvents.at(-1)?.phase, "cancelled");
    assert.equal(translateEvents.at(-1)?.savedSegments, 1);

    // 2. Cancel during saving (delayed draft-translation POST /segments after initial English ack)
    const abortSave = new AbortController();
    const saveEvents = [];
    let saveCalls = 0;
    let delayedSaveStartedAt = 0;

    globalThis.fetch = async (url, init) => {
      const path = String(url);
      if (path === "/api/classrooms" && init?.method === "POST") {
        return new Response(
          JSON.stringify({ id: "cls-rec-cancel-save", title: "Cancel Save" }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (path === "/api/gemini/transcribe") {
        return new Response(
          JSON.stringify({ text: "Initial English acknowledged before slow draft save." }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (path === "/api/classrooms/cls-rec-cancel-save/segments") {
        saveCalls++;
        if (saveCalls === 1) {
          return new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        delayedSaveStartedAt = Date.now();
        setTimeout(() => abortSave.abort(), 10);
        await new Promise((resolve) => setTimeout(resolve, 150));
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (path === "/api/translate") {
        return new Response(JSON.stringify({ translation: "初译已生成。" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    const { createSegmentJournal } = await loadRecordsMediaImport();
    const cancelSaveJournal = createSegmentJournal(null);
    const saveResult = await runRecordsMediaImport({
      file: env.file,
      title: "Cancel Save",
      settings: baseImportSettings,
      signal: abortSave.signal,
      onProgress: (ev) => saveEvents.push(ev),
      journal: cancelSaveJournal,
    });
    cancelSaveJournal.close();
    const saveElapsed = Date.now() - delayedSaveStartedAt;

    assert.ok(delayedSaveStartedAt > 0, "expected delayed draft save to start");
    assert.equal(saveResult.phase, "cancelled");
    assert.equal(saveResult.cancelled, true);
    assert.equal(saveResult.classroomId, "cls-rec-cancel-save");
    assert.equal(saveResult.savedSegments, 1, "initial acknowledged English segment must be retained");
    assert.equal(saveResult.queuedSegments, 1, "unacknowledged draft update must remain queued");
    assert.ok(saveElapsed < 120, `expected prompt cancellation during saving (<120ms), took ${saveElapsed}ms`);
    assert.equal(saveEvents.at(-1)?.phase, "cancelled");
  } finally {
    globalThis.fetch = origFetch;
    env.restore();
  }
});

test("runRecordsMediaImport persists translated revision in SegmentJournal when English POST succeeds and translated POST returns 503", async () => {
  const {
    runRecordsMediaImport,
    createSegmentJournal,
    mergePendingSegments,
  } = await loadRecordsMediaImport();
  const origFetch = globalThis.fetch;
  const env = createFakeAudioEnv(2);
  const journal = createSegmentJournal(null);
  const serverSegments = [];
  let postCount = 0;

  try {
    globalThis.fetch = async (url, init) => {
      const path = String(url);
      if (path === "/api/classrooms" && init?.method === "POST") {
        return new Response(
          JSON.stringify({ id: "cls-rec-second-503", title: "Second POST 503" }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (path === "/api/gemini/transcribe") {
        return new Response(
          JSON.stringify({ text: "We hold this truth to be self evident." }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (path === "/api/classrooms/cls-rec-second-503/segments") {
        postCount++;
        const payload = JSON.parse(init.body);
        if (postCount === 1) {
          serverSegments.push(...payload.segments);
          return new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ error: "offline" }), {
          status: 503,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (path === "/api/translate") {
        return new Response(
          JSON.stringify({ translation: "我们认为这些真理是不言而喻的。" }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    const result = await runRecordsMediaImport({
      file: env.file,
      title: "Second POST 503",
      settings: baseImportSettings,
      signal: new AbortController().signal,
      onProgress: () => {},
      journal,
      saveRetry: fastSaveRetry,
    });

    assert.ok(
      postCount >= 1 + fastSaveRetry.maxAttempts,
      `expected initial English POST plus exhausted translated POST retries, saw ${postCount}`,
    );
    assert.equal(result.classroomId, "cls-rec-second-503");
    assert.equal(result.phase, "partial");
    assert.equal(result.queuedSegments, 1);
    assert.equal(result.failedTranslations, 0);
    assert.equal(result.transcribedSegments, 1);

    // Server only has English-only segment after second POST failed with 503.
    assert.equal(serverSegments.length, 1);
    assert.equal(serverSegments[0].chinese, "");

    // Retryable SegmentJournal MUST contain the pending translated revision.
    const pendingEntries = await journal.listPendingForClassroom(
      "cls-rec-second-503",
    );
    assert.equal(pendingEntries.length, 1);
    assert.equal(pendingEntries[0].segment.id, serverSegments[0].id);
    assert.equal(
      pendingEntries[0].segment.chinese,
      "我们认为这些真理是不言而喻的。",
    );
    assert.equal(pendingEntries[0].version, 2);

    // Hydrating classroom with mergePendingSegments recovers the Chinese translation.
    const merged = mergePendingSegments(serverSegments, pendingEntries);
    assert.equal(merged.length, 1);
    assert.equal(merged[0].chinese, "我们认为这些真理是不言而喻的。");
  } finally {
    journal.close();
    globalThis.fetch = origFetch;
    env.restore();
  }
});

test("runRecordsMediaImport handles unavailable IndexedDB (SecurityError) and rejected journal writes without promising local retry", async () => {
  const { runRecordsMediaImport, createSegmentJournal } =
    await loadRecordsMediaImport();
  const origFetch = globalThis.fetch;
  const origIndexedDB = globalThis.indexedDB;
  const env = createFakeAudioEnv(2);

  try {
    // 1. indexedDB.open throws SecurityError -> English POST 200, translated POST 503
    Object.defineProperty(globalThis, "indexedDB", {
      configurable: true,
      writable: true,
      value: {
        open() {
          throw new DOMException(
            "The operation is insecure.",
            "SecurityError",
          );
        },
      },
    });

    let postCount = 0;
    const serverSegments = [];
    globalThis.fetch = async (url, init) => {
      const path = String(url);
      if (path === "/api/classrooms" && init?.method === "POST") {
        return new Response(
          JSON.stringify({ id: "cls-sec-err", title: "SecurityError Import" }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (path === "/api/gemini/transcribe") {
        return new Response(
          JSON.stringify({ text: "Server keeps English only when storage is blocked." }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (path === "/api/classrooms/cls-sec-err/segments") {
        postCount++;
        const payload = JSON.parse(init.body);
        if (postCount === 1) {
          serverSegments.push(...payload.segments);
          return new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ error: "offline" }), {
          status: 503,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (path === "/api/translate") {
        return new Response(
          JSON.stringify({ translation: "存储受限时服务端仅保留英文原文。" }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    const secResult = await runRecordsMediaImport({
      file: env.file,
      title: "SecurityError Import",
      settings: baseImportSettings,
      signal: new AbortController().signal,
      onProgress: () => {},
      saveRetry: fastSaveRetry,
    });

    assert.ok(
      postCount >= 1 + fastSaveRetry.maxAttempts,
      `expected initial English POST plus exhausted translated POST retries, saw ${postCount}`,
    );
    assert.equal(serverSegments.length, 1);
    assert.equal(serverSegments[0].chinese, "");
    assert.equal(secResult.phase, "partial");
    assert.equal(secResult.savedSegments, 1);
    assert.equal(
      secResult.queuedSegments,
      0,
      "unreloadable private in-memory fallback must not be counted as queued",
    );
    assert.equal(secResult.failedTranslations, 1);
    assert.equal(secResult.unpersistedTranslations, 1);

    const freshJournal = createSegmentJournal();
    assert.equal(await freshJournal.isDurable(), false);
    assert.deepEqual(
      await freshJournal.listPendingForClassroom("cls-sec-err"),
      [],
      "fresh journal must be empty when IndexedDB threw SecurityError",
    );
    freshJournal.close();

    // 2. Rejected journal.putPending() (e.g. QuotaExceededError) -> English POST 200, translated POST 503
    let quotaPostCount = 0;
    globalThis.fetch = async (url, init) => {
      const path = String(url);
      if (path === "/api/classrooms" && init?.method === "POST") {
        return new Response(
          JSON.stringify({ id: "cls-quota-err", title: "QuotaError Import" }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (path === "/api/gemini/transcribe") {
        return new Response(
          JSON.stringify({ text: "Rejected journal write must not promise retry." }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (path === "/api/classrooms/cls-quota-err/segments") {
        quotaPostCount++;
        if (quotaPostCount === 1) {
          return new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ error: "offline" }), {
          status: 503,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (path === "/api/translate") {
        return new Response(
          JSON.stringify({ translation: "写入失败时不应承诺本地重试。" }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    const rejectingJournal = {
      async putPending() {
        throw new DOMException("Quota exceeded", "QuotaExceededError");
      },
      async ackPending() {},
      async quarantinePending() {
        return false;
      },
      async quarantinePendingForClassroom() {
        return [];
      },
      async restoreQuarantined() {
        return { restored: false };
      },
      async listAllPending() {
        return [];
      },
      async listPendingForClassroom() {
        return [];
      },
      async putQuarantined() {},
      async deleteQuarantined() {},
      async listAllQuarantined() {
        return [];
      },
      async listQuarantinedForClassroom() {
        return [];
      },
      async isDurable() {
        return true;
      },
      close() {},
    };

    const quotaResult = await runRecordsMediaImport({
      file: env.file,
      title: "QuotaError Import",
      settings: baseImportSettings,
      signal: new AbortController().signal,
      onProgress: () => {},
      journal: rejectingJournal,
      saveRetry: fastSaveRetry,
    });

    assert.ok(
      quotaPostCount >= 1 + fastSaveRetry.maxAttempts,
      `expected initial English POST plus exhausted translated POST retries, saw ${quotaPostCount}`,
    );
    assert.equal(quotaResult.phase, "partial");
    assert.equal(quotaResult.savedSegments, 1);
    assert.equal(
      quotaResult.queuedSegments,
      0,
      "rejected journal write must not be counted as queued",
    );
    assert.equal(quotaResult.failedTranslations, 1);
    assert.equal(quotaResult.unpersistedTranslations, 1);
  } finally {
    Object.defineProperty(globalThis, "indexedDB", {
      configurable: true,
      writable: true,
      value: origIndexedDB,
    });
    globalThis.fetch = origFetch;
    env.restore();
  }
});

test("runRecordsMediaImport emits final non-in-flight error counts before throwing on first (English) POST 503 with IndexedDB disabled", async () => {
  const { runRecordsMediaImport, createSegmentJournal } =
    await loadRecordsMediaImport();
  const origFetch = globalThis.fetch;
  const origIndexedDB = globalThis.indexedDB;
  const env = createFakeAudioEnv(2);

  try {
    Object.defineProperty(globalThis, "indexedDB", {
      configurable: true,
      writable: true,
      value: {
        open() {
          throw new DOMException(
            "The operation is insecure.",
            "SecurityError",
          );
        },
      },
    });

    let postCount = 0;
    globalThis.fetch = async (url, init) => {
      const path = String(url);
      if (path === "/api/classrooms" && init?.method === "POST") {
        return new Response(
          JSON.stringify({ id: "cls-first-503", title: "First POST 503" }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (path === "/api/gemini/transcribe") {
        return new Response(
          JSON.stringify({ text: "Original English segment that fails first POST." }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (path === "/api/classrooms/cls-first-503/segments") {
        postCount++;
        return new Response(JSON.stringify({ error: "offline" }), {
          status: 503,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (path === "/api/translate") {
        return new Response(JSON.stringify({ translation: "首次保存失败的初译。" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    const events = [];
    await assert.rejects(
      () =>
        runRecordsMediaImport({
          file: env.file,
          title: "First POST 503",
          settings: baseImportSettings,
          signal: new AbortController().signal,
          onProgress: (ev) => events.push(ev),
          saveRetry: fastSaveRetry,
        }),
      /offline|503/i,
    );

    assert.ok(
      postCount >= fastSaveRetry.maxAttempts,
      `expected exhausted save retry attempts on persistent 503, saw ${postCount}`,
    );
    // Earlier in-flight transcribing event had queuedSegments=1 while save was in-flight
    assert.ok(
      events.some((ev) => ev.phase === "transcribing" && ev.queuedSegments === 1),
      "expected in-flight transcribing progress event before 503",
    );

    // Final emitted progress event before throwing must have non-in-flight error counts
    const finalEvent = events.at(-1);
    assert.ok(finalEvent, "expected final error progress event before throw");
    assert.equal(finalEvent.phase, "error");
    assert.equal(finalEvent.savedSegments, 0);
    assert.equal(
      finalEvent.queuedSegments,
      0,
      "stale in-flight queuedSegments must be cleared before throwing",
    );
    assert.equal(finalEvent.unpersistedSegments, 1);
    assert.equal(finalEvent.unpersistedTranslations, 0);
    assert.equal(finalEvent.failedTranslations, 0);
    assert.equal(finalEvent.transcribedSegments, 1);

    const freshJournal = createSegmentJournal();
    assert.equal(await freshJournal.isDurable(), false);
    assert.deepEqual(
      await freshJournal.listPendingForClassroom("cls-first-503"),
      [],
      "fresh journal must be empty when IndexedDB is disabled",
    );
    freshJournal.close();
  } finally {
    Object.defineProperty(globalThis, "indexedDB", {
      configurable: true,
      writable: true,
      value: origIndexedDB,
    });
    globalThis.fetch = origFetch;
    env.restore();
  }
});

test("runRecordsMediaImport continues all 5 chunks and recovers after a transient 503 on chunk 2 save", async () => {
  const { runRecordsMediaImport, createSegmentJournal } =
    await loadRecordsMediaImport();
  const origFetch = globalThis.fetch;
  // 75s -> 5 chunks (0s, 17s, 34s, 51s, 68s)
  const env = createFakeAudioEnv(75);
  const journal = createSegmentJournal(null);

  try {
    const chunkTexts = [
      "Chunk one introduces vector spaces.",
      "Chunk two defines linear independence.",
      "Chunk three proves the basis theorem.",
      "Chunk four constructs orthonormal bases.",
      "Chunk five summarizes projection matrices.",
    ];
    let transcribeCalls = 0;
    let injectedChunk2Fault = false;
    let totalSavePosts = 0;
    const savedById = new Map();

    globalThis.fetch = async (url, init) => {
      const path = String(url);
      if (path === "/api/classrooms" && init?.method === "POST") {
        return new Response(
          JSON.stringify({ id: "cls-rec-5chunk", title: "Five Chunks" }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (path === "/api/gemini/transcribe") {
        const idx = transcribeCalls++;
        return new Response(
          JSON.stringify({ text: chunkTexts[idx] ?? "" }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (path === "/api/classrooms/cls-rec-5chunk/segments") {
        totalSavePosts++;
        const payload = JSON.parse(init.body);
        if (
          !injectedChunk2Fault &&
          payload.segments.some((s) =>
            s.english.includes("linear independence"),
          )
        ) {
          injectedChunk2Fault = true;
          return new Response(JSON.stringify({ error: "transient 503" }), {
            status: 503,
            headers: { "Content-Type": "application/json" },
          });
        }
        for (const seg of payload.segments) {
          savedById.set(seg.id, seg);
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (path === "/api/translate") {
        const body = JSON.parse(init.body);
        return new Response(
          JSON.stringify({ translation: `中文：${body.text}` }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (path === "/api/translate/segments") {
        const body = JSON.parse(init.body);
        return new Response(
          JSON.stringify({
            groups: body.fragments.map((f) => ({
              ids: [f.id],
              translation: `精修：${f.text}`,
            })),
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (path === "/api/classrooms/cls-rec-5chunk/refine") {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    const result = await runRecordsMediaImport({
      file: env.file,
      title: "Five Chunks",
      settings: baseImportSettings,
      signal: new AbortController().signal,
      onProgress: () => {},
      journal,
      saveRetry: fastSaveRetry,
    });

    assert.equal(injectedChunk2Fault, true, "expected chunk 2 transient 503 to trigger");
    assert.equal(transcribeCalls, 5, "all 5 chunks must be transcribed despite chunk 2 save 503");
    assert.equal(result.phase, "completed");
    assert.equal(result.savedSegments, 5);
    assert.equal(result.queuedSegments, 0);
    assert.equal(result.failedTranslations, 0);
    assert.equal(result.transcribedSegments, 5);
    assert.equal(savedById.size, 5, "all 5 segments must reach the server");
    for (const seg of savedById.values()) {
      assert.ok(seg.chinese.length > 0, `expected translated segment ${seg.id} to be persisted`);
    }
    assert.ok(totalSavePosts >= 2);
    assert.deepEqual(await journal.listPendingForClassroom("cls-rec-5chunk"), []);
  } finally {
    journal.close();
    globalThis.fetch = origFetch;
    env.restore();
  }
});

test("runRecordsMediaImport drains pending draft saves with retry before refinement so transient 503 does not quarantine the window", async () => {
  const { runRecordsMediaImport, createSegmentJournal } =
    await loadRecordsMediaImport();
  const origFetch = globalThis.fetch;
  // 24s -> 2 chunks (0s, 17s)
  const env = createFakeAudioEnv(24);
  const journal = createSegmentJournal(null);

  try {
    const chunkTexts = [
      "Although the gradient converges,",
      "we still need a bounded step size.",
    ];
    let transcribeCalls = 0;
    let draft503Count = 0;
    let refineCommitCalls = 0;
    const savedById = new Map();

    globalThis.fetch = async (url, init) => {
      const path = String(url);
      if (path === "/api/classrooms" && init?.method === "POST") {
        return new Response(
          JSON.stringify({ id: "cls-rec-refine-retry", title: "Refine Retry" }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (path === "/api/gemini/transcribe") {
        const idx = transcribeCalls++;
        return new Response(
          JSON.stringify({ text: chunkTexts[idx] ?? "" }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (path === "/api/classrooms/cls-rec-refine-retry/segments") {
        const payload = JSON.parse(init.body);
        const hasDraftChinese = payload.segments.some((s) => Boolean(s.chinese));
        // Fail the first 2 draft-save attempts with transient 503 before recovering.
        if (hasDraftChinese && draft503Count < 2) {
          draft503Count++;
          return new Response(JSON.stringify({ error: "transient draft 503" }), {
            status: 503,
            headers: { "Content-Type": "application/json" },
          });
        }
        for (const seg of payload.segments) {
          savedById.set(seg.id, seg);
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (path === "/api/translate") {
        const body = JSON.parse(init.body);
        return new Response(
          JSON.stringify({
            translation: `初译：${body.text}`,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (path === "/api/translate/segments") {
        const body = JSON.parse(init.body);
        return new Response(
          JSON.stringify({
            groups: [
              {
                ids: body.fragments.map((f) => f.id),
                translation: "收敛性与稳定性精修译文。",
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (path === "/api/classrooms/cls-rec-refine-retry/refine") {
        refineCommitCalls++;
        const body = JSON.parse(init.body);
        // Every expected segment must already be acknowledged on the server before /refine.
        for (const row of body.expected) {
          assert.ok(
            savedById.has(row.id),
            `segment ${row.id} must be acknowledged before /refine`,
          );
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    const result = await runRecordsMediaImport({
      file: env.file,
      title: "Refine Retry",
      settings: baseImportSettings,
      signal: new AbortController().signal,
      onProgress: () => {},
      journal,
      saveRetry: fastSaveRetry,
    });

    assert.equal(transcribeCalls, 2);
    assert.equal(draft503Count, 2, "expected 2 transient 503s on draft save");
    assert.ok(refineCommitCalls >= 1, "expected /refine commit to succeed after pre-refinement drain");
    assert.equal(result.phase, "completed");
    assert.equal(result.savedSegments, 2);
    assert.equal(result.queuedSegments, 0);
    assert.equal(result.failedTranslations, 0);
    assert.equal(result.transcribedSegments, 2);
    assert.deepEqual(
      await journal.listPendingForClassroom("cls-rec-refine-retry"),
      [],
    );
  } finally {
    journal.close();
    globalThis.fetch = origFetch;
    env.restore();
  }
});

test("runRecordsMediaImport enforces bounded per-revision retry budget and reports late success vs persistent 503 accurately with IndexedDB disabled", async () => {
  const { runRecordsMediaImport } = await loadRecordsMediaImport();
  const origFetch = globalThis.fetch;
  const origIndexedDB = globalThis.indexedDB;
  const env = createFakeAudioEnv(2);
  const saveRetry = {
    maxAttempts: 4,
    baseDelayMs: 2,
    maxDelayMs: 2,
    flushIntervalMs: 60_000,
  };

  try {
    Object.defineProperty(globalThis, "indexedDB", {
      configurable: true,
      writable: true,
      value: {
        open() {
          throw new DOMException(
            "The operation is insecure.",
            "SecurityError",
          );
        },
      },
    });

    // 1. Late success on the final allowed retry attempt for the translated revision:
    //    must resolve with phase="completed", savedSegments=1, queuedSegments=0, unpersistedSegments=0.
    const lateEvents = [];
    const lateAttemptsByRevision = new Map();
    let lateTotalPosts = 0;
    globalThis.fetch = async (url, init) => {
      const path = String(url);
      if (path === "/api/classrooms" && init?.method === "POST") {
        return new Response(
          JSON.stringify({ id: "cls-late-ok", title: "Late Success" }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (path === "/api/gemini/transcribe") {
        return new Response(
          JSON.stringify({ text: "Late retry recovers before exhaustion." }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (path === "/api/translate") {
        return new Response(
          JSON.stringify({ translation: "末次重试恢复成功。" }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (path === "/api/classrooms/cls-late-ok/segments") {
        lateTotalPosts++;
        const payload = JSON.parse(init.body);
        const rev = payload.segments[0]?.chinese ? "draft" : "english";
        const count = (lateAttemptsByRevision.get(rev) ?? 0) + 1;
        lateAttemptsByRevision.set(rev, count);
        if (rev === "draft" && count === saveRetry.maxAttempts) {
          return new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ error: "offline" }), {
          status: 503,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    const lateResult = await runRecordsMediaImport({
      file: env.file,
      title: "Late Success",
      settings: baseImportSettings,
      signal: new AbortController().signal,
      onProgress: (ev) => lateEvents.push(ev),
      saveRetry,
    });

    assert.equal(lateAttemptsByRevision.get("draft"), saveRetry.maxAttempts);
    assert.ok(
      lateTotalPosts <= 1 + saveRetry.maxAttempts,
      `expected bounded POST count, saw ${lateTotalPosts}`,
    );
    assert.equal(lateResult.phase, "completed");
    assert.equal(lateResult.savedSegments, 1);
    assert.equal(lateResult.queuedSegments, 0);
    assert.equal(lateResult.unpersistedSegments, 0);
    assert.equal(lateResult.failedTranslations, 0);
    const lateFinal = lateEvents.at(-1);
    assert.equal(lateFinal?.phase, "completed");
    assert.equal(lateFinal?.savedSegments, 1);
    assert.equal(lateFinal?.queuedSegments, 0);
    assert.equal(lateFinal?.unpersistedSegments, 0);

    // 2. Five 503s followed by a 6th 200 must NOT trigger a second drain in catch:
    //    budget exhausts within <= 5 POSTs (<= 4 for draft revision), never hits the 6th POST,
    //    and reports phase="error" with savedSegments=0, queuedSegments=0, unpersistedSegments=1.
    const reproEvents = [];
    const reproAttemptsByRevision = new Map();
    let reproTotalPosts = 0;
    globalThis.fetch = async (url, init) => {
      const path = String(url);
      if (path === "/api/classrooms" && init?.method === "POST") {
        return new Response(
          JSON.stringify({ id: "cls-repro-503", title: "Bounded 503" }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (path === "/api/gemini/transcribe") {
        return new Response(
          JSON.stringify({ text: "Bounded retry stops before a second drain." }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (path === "/api/translate") {
        return new Response(
          JSON.stringify({ translation: "有界重试不应触发二次排空。" }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (path === "/api/classrooms/cls-repro-503/segments") {
        reproTotalPosts++;
        const payload = JSON.parse(init.body);
        const rev = payload.segments[0]?.chinese ? "draft" : "english";
        reproAttemptsByRevision.set(
          rev,
          (reproAttemptsByRevision.get(rev) ?? 0) + 1,
        );
        if (reproTotalPosts <= 5) {
          return new Response(JSON.stringify({ error: "offline" }), {
            status: 503,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    await assert.rejects(
      () =>
        runRecordsMediaImport({
          file: env.file,
          title: "Bounded 503",
          settings: baseImportSettings,
          signal: new AbortController().signal,
          onProgress: (ev) => reproEvents.push(ev),
          saveRetry,
        }),
      /offline|503/i,
    );

    assert.ok(
      reproTotalPosts <= 5,
      `expected no duplicate catch drain (<= 5 POSTs), saw ${reproTotalPosts}`,
    );
    assert.equal(
      reproAttemptsByRevision.get("draft"),
      saveRetry.maxAttempts,
      "draft revision must receive exact maxAttempts budget",
    );
    const reproFinal = reproEvents.at(-1);
    assert.equal(reproFinal?.phase, "error");
    assert.equal(reproFinal?.savedSegments, 0);
    assert.equal(reproFinal?.queuedSegments, 0);
    assert.equal(reproFinal?.unpersistedSegments, 1);

    // 3. Single revision (translation fails) with persistent 503s: exact maxAttempts (4) POSTs.
    const singleRevEvents = [];
    let singleRevPosts = 0;
    globalThis.fetch = async (url, init) => {
      const path = String(url);
      if (path === "/api/classrooms" && init?.method === "POST") {
        return new Response(
          JSON.stringify({ id: "cls-single-503", title: "Single Revision 503" }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (path === "/api/gemini/transcribe") {
        return new Response(
          JSON.stringify({ text: "Single revision persistent 503." }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (path === "/api/translate") {
        return new Response(JSON.stringify({ error: "translation disabled" }), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (path === "/api/classrooms/cls-single-503/segments") {
        singleRevPosts++;
        return new Response(JSON.stringify({ error: "offline" }), {
          status: 503,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    await assert.rejects(
      () =>
        runRecordsMediaImport({
          file: env.file,
          title: "Single Revision 503",
          settings: baseImportSettings,
          signal: new AbortController().signal,
          onProgress: (ev) => singleRevEvents.push(ev),
          saveRetry,
        }),
      /offline|503/i,
    );

    assert.equal(
      singleRevPosts,
      saveRetry.maxAttempts,
      `expected exact ${saveRetry.maxAttempts} POSTs for a single revision, saw ${singleRevPosts}`,
    );
    const singleRevFinal = singleRevEvents.at(-1);
    assert.equal(singleRevFinal?.phase, "error");
    assert.equal(singleRevFinal?.savedSegments, 0);
    assert.equal(singleRevFinal?.queuedSegments, 0);
    assert.equal(singleRevFinal?.unpersistedSegments, 1);
  } finally {
    Object.defineProperty(globalThis, "indexedDB", {
      configurable: true,
      writable: true,
      value: origIndexedDB,
    });
    globalThis.fetch = origFetch;
    env.restore();
  }
});

test("runRecordsMediaImport preserves real transcription exceptions while draining earlier chunks within retry budget", async () => {
  const { runRecordsMediaImport } = await loadRecordsMediaImport();
  const origFetch = globalThis.fetch;
  const origIndexedDB = globalThis.indexedDB;
  // 24s -> 2 chunks (0s, 17s)
  const env = createFakeAudioEnv(24);
  const saveRetry = {
    maxAttempts: 4,
    baseDelayMs: 2,
    maxDelayMs: 2,
    flushIntervalMs: 60_000,
  };

  try {
    Object.defineProperty(globalThis, "indexedDB", {
      configurable: true,
      writable: true,
      value: {
        open() {
          throw new DOMException(
            "The operation is insecure.",
            "SecurityError",
          );
        },
      },
    });

    let transcribeCalls = 0;
    let segmentPosts = 0;
    const events = [];
    globalThis.fetch = async (url, init) => {
      const path = String(url);
      if (path === "/api/classrooms" && init?.method === "POST") {
        return new Response(
          JSON.stringify({ id: "cls-transcribe-err", title: "Transcribe Error" }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (path === "/api/gemini/transcribe") {
        transcribeCalls++;
        if (transcribeCalls === 1) {
          return new Response(
            JSON.stringify({ text: "Chunk one completes before chunk two fails." }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({ error: "Invalid audio payload on chunk 2" }),
          { status: 400, headers: { "Content-Type": "application/json" } },
        );
      }
      if (path === "/api/translate") {
        return new Response(
          JSON.stringify({ translation: "第一段在第二段失败前完成。" }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (path === "/api/classrooms/cls-transcribe-err/segments") {
        segmentPosts++;
        // Fail first POST with transient 503, succeed on retry during catch drain.
        if (segmentPosts === 1) {
          return new Response(JSON.stringify({ error: "transient 503" }), {
            status: 503,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    await assert.rejects(
      () =>
        runRecordsMediaImport({
          file: env.file,
          title: "Transcribe Error",
          settings: baseImportSettings,
          signal: new AbortController().signal,
          onProgress: (ev) => events.push(ev),
          saveRetry,
        }),
      /Invalid audio payload on chunk 2/,
    );

    assert.equal(transcribeCalls, 2);
    assert.ok(segmentPosts >= 2, `expected retry save for chunk 1, saw ${segmentPosts}`);
    const finalEvent = events.at(-1);
    assert.equal(finalEvent?.phase, "error");
    assert.equal(finalEvent?.savedSegments, 1);
    assert.equal(finalEvent?.queuedSegments, 0);
    assert.equal(finalEvent?.unpersistedSegments, 0);
  } finally {
    Object.defineProperty(globalThis, "indexedDB", {
      configurable: true,
      writable: true,
      value: origIndexedDB,
    });
    globalThis.fetch = origFetch;
    env.restore();
  }
});

test("waitWithAbort resolves values, short-circuits pre-aborted signals, resolves aborted mid-flight without unhandled rejections, and propagates non-abort rejections", async () => {
  // 1. Resolves normally when not aborted
  const okController = new AbortController();
  const okResult = await waitWithAbort(Promise.resolve("done"), okController.signal);
  assert.deepEqual(okResult, { aborted: false, value: "done" });

  // 2. Pre-aborted signal short-circuits and suppresses rejection of the ignored promise
  const preAborted = new AbortController();
  preAborted.abort();
  const preResult = await waitWithAbort(
    Promise.reject(new Error("late failure after pre-abort")),
    preAborted.signal,
  );
  assert.deepEqual(preResult, { aborted: true });

  // 3. Mid-flight abort resolves promptly and suppresses subsequent rejection
  const midAbort = new AbortController();
  let rejectPending;
  const pending = new Promise((_resolve, reject) => {
    rejectPending = reject;
  });
  const waitPromise = waitWithAbort(pending, midAbort.signal);
  midAbort.abort();
  const midResult = await waitPromise;
  assert.deepEqual(midResult, { aborted: true });
  rejectPending(new Error("late failure after mid-abort"));
  await new Promise((r) => setTimeout(r, 0));

  // 4. Non-abort rejection propagates normally
  const errController = new AbortController();
  await assert.rejects(
    () => waitWithAbort(Promise.reject(new Error("boom")), errController.signal),
    /boom/,
  );
});

test("transcribeGeminiChunk posts expected payload and optional x-gemini-key header", async () => {
  const origFetch = globalThis.fetch;
  const calls = [];
  try {
    globalThis.fetch = async (url, init) => {
      calls.push({ url: String(url), init });
      return new Response(JSON.stringify({ text: "Hello world." }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    const controller = new AbortController();
    const text1 = await transcribeGeminiChunk({
      audio: "BASE64_AUDIO",
      model: "gemini-2.5-flash",
      classroomId: "cls-1",
      geminiKey: "secret-key",
      previousTranscript: "prior text",
      signal: controller.signal,
    });
    assert.equal(text1, "Hello world.");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "/api/gemini/transcribe");
    assert.equal(calls[0].init.method, "POST");
    assert.equal(calls[0].init.headers["x-gemini-key"], "secret-key");
    assert.deepEqual(JSON.parse(calls[0].init.body), {
      audio: "BASE64_AUDIO",
      model: "gemini-2.5-flash",
      classroomId: "cls-1",
      previousTranscript: "prior text",
    });

    const text2 = await transcribeGeminiChunk({
      audio: "BASE64_AUDIO_2",
      model: "gemini-2.5-flash",
      classroomId: "cls-2",
    });
    assert.equal(text2, "Hello world.");
    assert.equal(calls[1].init.headers["x-gemini-key"], undefined);
    assert.deepEqual(JSON.parse(calls[1].init.body), {
      audio: "BASE64_AUDIO_2",
      model: "gemini-2.5-flash",
      classroomId: "cls-2",
    });
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("runChunkedMediaImport handles completed, partial, pre-setup abort, translating abort, and error paths", async () => {
  const fakeFile = {
    name: "lecture.mp3",
    size: 1024,
    type: "audio/mpeg",
    async arrayBuffer() {
      return new Uint8Array([1, 2, 3, 4]).buffer;
    },
  };
  const fakeDecode = async () => ({
    pcm: new Uint8Array(32000),
    sampleRate: 16000,
    durationSeconds: 1,
    sampleCount: 16000,
  });
  const fakeSlice = (pcm) => [
    {
      index: 0,
      total: 1,
      startSample: 0,
      endSample: 16000,
      offsetMs: 0,
      hasOverlap: false,
      pcm,
    },
  ];

  // 1. Completed path with dynamic transcribeConfig getter and cleanup hook
  {
    const events = [];
    let cleaned = false;
    let seenConfig;
    let imported = 0;
    const result = await runChunkedMediaImport({
      file: fakeFile,
      signal: new AbortController().signal,
      onProgress: (ev) => events.push(ev),
      decode: fakeDecode,
      slice: fakeSlice,
      transcribeChunk: async (params) => {
        seenConfig = params;
        return "Hello class.";
      },
      setup: async () => ({
        classroomId: "cls-ok",
        transcribeConfig: () => ({ geminiKey: "dyn-key", chunkModel: "gemini-2.5-flash" }),
        onChunkTranscript: () => {
          imported = 1;
        },
        hasImportedSegments: () => imported > 0,
        getCounts: () => ({
          savedSegments: imported,
          queuedSegments: 0,
          failedTranslations: 0,
          transcribedSegments: imported,
        }),
        isPartial: () => false,
        finishTranslation: async () => {},
        drainSaves: async () => {},
        disposeTranslator: () => {},
        cleanup: () => {
          cleaned = true;
        },
      }),
    });
    assert.equal(result.phase, "completed");
    assert.equal(result.cancelled, false);
    assert.equal(result.classroomId, "cls-ok");
    assert.equal(result.savedSegments, 1);
    assert.equal(seenConfig.geminiKey, "dyn-key");
    assert.equal(seenConfig.classroomId, "cls-ok");
    assert.equal(cleaned, true);
    assert.equal(events[0].phase, "decoding");
    assert.ok(events.some((e) => e.phase === "translating"));
    assert.equal(events.at(-1)?.phase, "completed");
  }

  // 2. Partial path when isPartial returns true
  {
    const events = [];
    const result = await runChunkedMediaImport({
      file: fakeFile,
      signal: new AbortController().signal,
      onProgress: (ev) => events.push(ev),
      decode: fakeDecode,
      slice: fakeSlice,
      transcribeChunk: async () => "Partial sentence.",
      setup: async () => ({
        classroomId: "cls-partial",
        transcribeConfig: { chunkModel: "gemini-2.5-flash" },
        onChunkTranscript: () => {},
        hasImportedSegments: () => true,
        getCounts: () => ({
          savedSegments: 0,
          queuedSegments: 1,
          failedTranslations: 0,
          transcribedSegments: 1,
        }),
        isPartial: (counts) => counts.queuedSegments > 0,
        finishTranslation: async () => {},
        drainSaves: async () => {},
        disposeTranslator: () => {},
      }),
    });
    assert.equal(result.phase, "partial");
    assert.equal(result.queuedSegments, 1);
    assert.equal(events.at(-1)?.phase, "partial");
  }

  // 3. Pre-setup abort skips setup and returns cancelled
  {
    const controller = new AbortController();
    let setupCalled = false;
    const result = await runChunkedMediaImport({
      file: fakeFile,
      signal: controller.signal,
      onProgress: () => {},
      decode: async () => {
        controller.abort();
        return fakeDecode();
      },
      slice: fakeSlice,
      setup: async () => {
        setupCalled = true;
        throw new Error("should not run");
      },
    });
    assert.equal(setupCalled, false);
    assert.equal(result.phase, "cancelled");
    assert.equal(result.cancelled, true);
    assert.equal(result.classroomId, null);
  }

  // 4. Translating abort disposes translator, skips drainSaves, and returns cancelled
  {
    const controller = new AbortController();
    const events = [];
    let disposed = 0;
    let drained = 0;
    const result = await runChunkedMediaImport({
      file: fakeFile,
      signal: controller.signal,
      onProgress: (ev) => events.push(ev),
      decode: fakeDecode,
      slice: fakeSlice,
      transcribeChunk: async () => "Abort during translate.",
      setup: async () => ({
        classroomId: "cls-abort-tr",
        transcribeConfig: { chunkModel: "gemini-2.5-flash" },
        onChunkTranscript: () => {},
        hasImportedSegments: () => true,
        getCounts: () => ({
          savedSegments: 1,
          queuedSegments: 0,
          failedTranslations: 0,
          transcribedSegments: 1,
        }),
        isPartial: () => false,
        finishTranslation: () =>
          new Promise(() => {
            queueMicrotask(() => controller.abort());
          }),
        drainSaves: async () => {
          drained++;
        },
        disposeTranslator: () => {
          disposed++;
        },
      }),
    });
    assert.equal(result.phase, "cancelled");
    assert.equal(result.cancelled, true);
    assert.equal(drained, 0);
    assert.ok(disposed >= 1);
    assert.equal(events.at(-1)?.phase, "cancelled");
  }

  // 5. Non-abort error drains saves, calls onError (when provided), runs cleanup, and rethrows
  {
    let drained = 0;
    let onErrorCalled = 0;
    let cleaned = 0;
    await assert.rejects(
      () =>
        runChunkedMediaImport({
          file: fakeFile,
          signal: new AbortController().signal,
          onProgress: () => {},
          decode: fakeDecode,
          slice: fakeSlice,
          transcribeChunk: async () => "Chunk before save failure.",
          setup: async () => ({
            classroomId: "cls-err",
            transcribeConfig: { chunkModel: "gemini-2.5-flash" },
            onChunkTranscript: async () => {
              throw new Error("save failed 503");
            },
            hasImportedSegments: () => true,
            getCounts: () => ({
              savedSegments: 0,
              queuedSegments: 0,
              failedTranslations: 0,
              unpersistedSegments: 1,
              transcribedSegments: 1,
            }),
            isPartial: () => false,
            finishTranslation: async () => {},
            drainSaves: async () => {
              drained++;
            },
            disposeTranslator: () => {},
            onError: ({ counts }) => {
              onErrorCalled++;
              assert.equal(counts.unpersistedSegments, 1);
            },
            cleanup: () => {
              cleaned++;
            },
          }),
        }),
      /save failed 503/,
    );
    assert.equal(drained, 1);
    assert.equal(onErrorCalled, 1);
    assert.equal(cleaned, 1);
  }
});

test("runChunkedMediaImport awaits finalizePendingSaves before computing final counts on completion, cancellation, and errors", async () => {
  const fakeFile = {
    name: "lecture.mp3",
    size: 1024,
    type: "audio/mpeg",
    async arrayBuffer() {
      return new Uint8Array([1, 2, 3, 4]).buffer;
    },
  };
  const fakeDecode = async () => ({
    pcm: new Uint8Array(32000),
    sampleRate: 16000,
    durationSeconds: 1,
    sampleCount: 16000,
  });
  const fakeSlice = (pcm) => [
    {
      index: 0,
      total: 1,
      startSample: 0,
      endSample: 16000,
      offsetMs: 0,
      hasOverlap: false,
      pcm,
    },
  ];

  // 1. Normal completion awaits finalizePendingSaves before getCounts({ includeInFlight: false })
  {
    let finalized = false;
    const result = await runChunkedMediaImport({
      file: fakeFile,
      signal: new AbortController().signal,
      onProgress: () => {},
      decode: fakeDecode,
      slice: fakeSlice,
      transcribeChunk: async () => "Done.",
      setup: async () => ({
        classroomId: "cls-fin-ok",
        transcribeConfig: { chunkModel: "gemini-2.5-flash" },
        onChunkTranscript: () => {},
        hasImportedSegments: () => true,
        getCounts: (opts) => ({
          savedSegments: opts?.includeInFlight === false && finalized ? 1 : 0,
          queuedSegments: finalized ? 0 : 1,
          failedTranslations: 0,
          transcribedSegments: 1,
        }),
        isPartial: (counts) => counts.queuedSegments > 0,
        finishTranslation: async () => {},
        drainSaves: async () => {},
        finalizePendingSaves: async () => {
          await new Promise((r) => setTimeout(r, 5));
          finalized = true;
        },
        disposeTranslator: () => {},
      }),
    });
    assert.equal(finalized, true);
    assert.equal(result.phase, "completed");
    assert.equal(result.savedSegments, 1);
    assert.equal(result.queuedSegments, 0);
  }

  // 2. Cancellation via thrown AbortError awaits finalizePendingSaves before computing cancelCounts
  {
    const controller = new AbortController();
    let finalized = false;
    let progressQueued;
    const result = await runChunkedMediaImport({
      file: fakeFile,
      signal: controller.signal,
      onProgress: () => {},
      decode: fakeDecode,
      slice: fakeSlice,
      transcribeChunk: async () => "Cancelled mid-chunk.",
      setup: async () => ({
        classroomId: "cls-fin-abort",
        transcribeConfig: { chunkModel: "gemini-2.5-flash" },
        onChunkTranscript: async () => {
          controller.abort();
          throw new DOMException("Aborted", "AbortError");
        },
        hasImportedSegments: () => true,
        getCounts: () => ({
          savedSegments: 0,
          queuedSegments: finalized ? 1 : 0,
          failedTranslations: 0,
          transcribedSegments: 1,
        }),
        isPartial: () => false,
        finishTranslation: async () => {},
        drainSaves: async () => {},
        finalizePendingSaves: async () => {
          await new Promise((r) => setTimeout(r, 5));
          finalized = true;
        },
        disposeTranslator: () => {},
        onAbortProgress: ({ counts }) => {
          progressQueued = counts.queuedSegments;
        },
      }),
    });
    assert.equal(finalized, true);
    assert.equal(result.phase, "cancelled");
    assert.equal(result.queuedSegments, 1);
    assert.equal(progressQueued, 1);
  }

  // 3. Non-abort error awaits drainSaves then finalizePendingSaves before onError counts
  {
    const order = [];
    let finalized = false;
    let errorUnpersisted;
    await assert.rejects(
      () =>
        runChunkedMediaImport({
          file: fakeFile,
          signal: new AbortController().signal,
          onProgress: () => {},
          decode: fakeDecode,
          slice: fakeSlice,
          transcribeChunk: async () => "Error path.",
          setup: async () => ({
            classroomId: "cls-fin-err",
            transcribeConfig: { chunkModel: "gemini-2.5-flash" },
            onChunkTranscript: async () => {
              throw new Error("boom 503");
            },
            hasImportedSegments: () => true,
            getCounts: () => ({
              savedSegments: 0,
              queuedSegments: 0,
              failedTranslations: 0,
              unpersistedSegments: finalized ? 1 : 0,
              transcribedSegments: 1,
            }),
            isPartial: () => false,
            finishTranslation: async () => {},
            drainSaves: async () => {
              order.push("drain");
            },
            finalizePendingSaves: async () => {
              await new Promise((r) => setTimeout(r, 5));
              order.push("finalize");
              finalized = true;
            },
            disposeTranslator: () => {},
            onError: ({ counts }) => {
              order.push("onError");
              errorUnpersisted = counts.unpersistedSegments;
            },
          }),
        }),
      /boom 503/,
    );
    assert.deepEqual(order, ["drain", "finalize", "onError"]);
    assert.equal(errorUnpersisted, 1);
  }

  // 4. Signal aborting while awaiting a deferred finalizePendingSaves reports cancelled, not completed
  {
    const controller = new AbortController();
    const events = [];
    let releaseFinalize;
    let finalizeStarted = false;
    let disposed = 0;
    let terminalErrorChecks = 0;
    const finalizePending = new Promise((resolve) => {
      releaseFinalize = resolve;
    });

    const runPromise = runChunkedMediaImport({
      file: fakeFile,
      signal: controller.signal,
      onProgress: (ev) => events.push(ev),
      decode: fakeDecode,
      slice: fakeSlice,
      transcribeChunk: async () => "Abort during finalize.",
      setup: async () => ({
        classroomId: "cls-fin-abort-late",
        transcribeConfig: { chunkModel: "gemini-2.5-flash" },
        onChunkTranscript: () => {},
        hasImportedSegments: () => true,
        getCounts: () => ({
          savedSegments: 1,
          queuedSegments: 0,
          failedTranslations: 0,
          transcribedSegments: 1,
        }),
        isPartial: () => false,
        getTerminalError: () => {
          terminalErrorChecks++;
          return new Error("should not be used after late abort");
        },
        finishTranslation: async () => {},
        drainSaves: async () => {},
        finalizePendingSaves: async () => {
          finalizeStarted = true;
          await finalizePending;
        },
        disposeTranslator: () => {
          disposed++;
        },
      }),
    });

    const deadline = Date.now() + 2000;
    while (!finalizeStarted && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.equal(finalizeStarted, true, "expected finalizePendingSaves to start");
    controller.abort();
    releaseFinalize();

    const result = await runPromise;
    assert.equal(result.phase, "cancelled");
    assert.equal(result.cancelled, true);
    assert.equal(result.classroomId, "cls-fin-abort-late");
    assert.equal(result.savedSegments, 1);
    assert.equal(events.at(-1)?.phase, "cancelled");
    assert.ok(disposed >= 1, "expected translator disposal on late abort");
    assert.equal(
      terminalErrorChecks,
      0,
      "getTerminalError must not run when signal aborted during finalizePendingSaves",
    );
  }
});

test("runRecordsMediaImport batches only eligible revisions across 51 chunks and 2 chunks without head-of-line starvation", async () => {
  const { runRecordsMediaImport } = await loadRecordsMediaImport();
  const origFetch = globalThis.fetch;
  const origIndexedDB = globalThis.indexedDB;

  try {
    Object.defineProperty(globalThis, "indexedDB", {
      configurable: true,
      writable: true,
      value: {
        open() {
          throw new DOMException(
            "The operation is insecure.",
            "SecurityError",
          );
        },
      },
    });

    // 1. 51-chunk import (852s -> offsets 0..850000), maxAttempts=2, persistent 503, translation 400.
    //    Must reach offset 850000, respect per-revision maxAttempts, and terminate without cancellation.
    const env51 = createFakeAudioEnv(852);
    try {
      const saveRetry51 = {
        maxAttempts: 2,
        baseDelayMs: 2,
        maxDelayMs: 2,
        flushIntervalMs: 60_000,
      };
      let chunkIdx = 0;
      let totalPosts = 0;
      const attemptsByOffset = new Map();
      const events = [];
      const maxAllowedPosts = 51 * saveRetry51.maxAttempts;

      globalThis.fetch = async (url, init) => {
        const path = String(url);
        if (path === "/api/classrooms" && init?.method === "POST") {
          return new Response(
            JSON.stringify({ id: "cls-51-chunks", title: "51 Chunks" }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (path === "/api/gemini/transcribe") {
          const idx = chunkIdx++;
          await new Promise((r) => setTimeout(r, 0));
          return new Response(
            JSON.stringify({ text: `Chunk ${idx + 1} sentence.` }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (path === "/api/translate") {
          return new Response(JSON.stringify({ error: "translation disabled" }), {
            status: 400,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (path === "/api/classrooms/cls-51-chunks/segments") {
          totalPosts++;
          assert.ok(
            totalPosts <= maxAllowedPosts,
            `unbounded retry loop detected: exceeded ${maxAllowedPosts} POSTs`,
          );
          const payload = JSON.parse(init.body);
          for (const seg of payload.segments) {
            attemptsByOffset.set(
              seg.offset_ms,
              (attemptsByOffset.get(seg.offset_ms) ?? 0) + 1,
            );
          }
          return new Response(JSON.stringify({ error: "offline" }), {
            status: 503,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      };

      await assert.rejects(
        () =>
          runRecordsMediaImport({
            file: env51.file,
            title: "51 Chunks",
            settings: baseImportSettings,
            signal: new AbortController().signal,
            onProgress: (ev) => events.push(ev),
            saveRetry: saveRetry51,
          }),
        /offline|503/i,
      );

      assert.equal(chunkIdx, 51, "expected all 51 chunks to be transcribed");
      assert.equal(
        attemptsByOffset.size,
        51,
        "expected every chunk offset (including tail 850000) to be sent",
      );
      assert.ok(
        (attemptsByOffset.get(850000) ?? 0) >= 1,
        "expected tail segment at offset 850000 to be sent",
      );
      for (const [offset, count] of attemptsByOffset.entries()) {
        assert.ok(
          count <= saveRetry51.maxAttempts,
          `offset ${offset} exceeded maxAttempts=${saveRetry51.maxAttempts} (saw ${count})`,
        );
      }
      const finalEvent = events.at(-1);
      assert.equal(finalEvent?.phase, "error");
      assert.equal(finalEvent?.savedSegments, 0);
      assert.equal(finalEvent?.queuedSegments, 0);
      assert.equal(finalEvent?.unpersistedSegments, 51);
      assert.equal(finalEvent?.transcribedSegments, 51);
    } finally {
      env51.restore();
    }

    // 2. Two chunks, maxAttempts=1, 10ms delay before chunk 2:
    //    POST payload offsets must be [0] then [17000] (never re-sending exhausted offset 0).
    const env2 = createFakeAudioEnv(24);
    try {
      const saveRetry2 = {
        maxAttempts: 1,
        baseDelayMs: 2,
        maxDelayMs: 2,
        flushIntervalMs: 60_000,
      };
      let chunkIdx = 0;
      const postOffsets = [];
      const events = [];

      globalThis.fetch = async (url, init) => {
        const path = String(url);
        if (path === "/api/classrooms" && init?.method === "POST") {
          return new Response(
            JSON.stringify({ id: "cls-2-chunks", title: "2 Chunks" }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (path === "/api/gemini/transcribe") {
          const idx = chunkIdx++;
          if (idx === 1) {
            await new Promise((r) => setTimeout(r, 10));
          }
          return new Response(
            JSON.stringify({ text: `Two chunk test ${idx + 1}.` }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (path === "/api/translate") {
          return new Response(JSON.stringify({ error: "translation disabled" }), {
            status: 400,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (path === "/api/classrooms/cls-2-chunks/segments") {
          const payload = JSON.parse(init.body);
          postOffsets.push(payload.segments.map((s) => s.offset_ms));
          return new Response(JSON.stringify({ error: "offline" }), {
            status: 503,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      };

      await assert.rejects(
        () =>
          runRecordsMediaImport({
            file: env2.file,
            title: "2 Chunks",
            settings: baseImportSettings,
            signal: new AbortController().signal,
            onProgress: (ev) => events.push(ev),
            saveRetry: saveRetry2,
          }),
        /offline|503/i,
      );

      assert.deepEqual(postOffsets, [[0], [17000]]);
      const finalEvent = events.at(-1);
      assert.equal(finalEvent?.phase, "error");
      assert.equal(finalEvent?.savedSegments, 0);
      assert.equal(finalEvent?.queuedSegments, 0);
      assert.equal(finalEvent?.unpersistedSegments, 2);
      assert.equal(finalEvent?.transcribedSegments, 2);
    } finally {
      env2.restore();
    }
  } finally {
    Object.defineProperty(globalThis, "indexedDB", {
      configurable: true,
      writable: true,
      value: origIndexedDB,
    });
    globalThis.fetch = origFetch;
  }
});

test("flushSegmentBatch isEligible skips exhausted items while preserving full-queue translation_group dependency deferral", async () => {
  const { flushSegmentBatch } = await import(
    asModule(await compile("../lib/save-queue.ts"))
  );

  const exhaustedItem = {
    classroomId: "cls-dep",
    segment: {
      id: "seg-a",
      english: "Source A.",
      chinese: "源句 A。",
      offset_ms: 0,
      translation_group: [],
    },
    version: 1,
    seq: 1,
    attempts: 2,
  };
  const dependentItem = {
    classroomId: "cls-dep",
    segment: {
      id: "seg-b",
      english: "Dependent B.",
      chinese: "合并译文 AB。",
      offset_ms: 1000,
      translation_group: ["seg-a", "seg-b"],
    },
    version: 2,
    seq: 2,
    attempts: 0,
  };
  const independentItem = {
    classroomId: "cls-dep",
    segment: {
      id: "seg-c",
      english: "Independent C.",
      chinese: "独立译文 C。",
      offset_ms: 2000,
      translation_group: [],
    },
    version: 3,
    seq: 3,
    attempts: 0,
  };

  const queue = new Map([
    ["seg-a", exhaustedItem],
    ["seg-b", dependentItem],
    ["seg-c", independentItem],
  ]);
  const sentPayloads = [];
  const sentItems = [];
  const ackedIds = [];

  const result = await flushSegmentBatch({
    queue,
    isEligible: (item) => item.attempts < 2,
    postBatch: async (_classroomId, segments, items) => {
      sentPayloads.push(segments);
      sentItems.push(items);
    },
    onAck: (item) => {
      ackedIds.push(item.segment.id);
      queue.delete(item.segment.id);
    },
    onQuarantine: () => true,
  });

  assert.equal(result.ok, true);
  assert.equal(result.progressed, true);
  assert.equal(sentPayloads.length, 1);
  assert.deepEqual(
    sentPayloads[0].map((s) => s.id),
    ["seg-b", "seg-c"],
    "exhausted seg-a must not be batched",
  );
  assert.deepEqual(
    sentItems[0],
    [dependentItem, independentItem],
    "postBatch must receive exact sent revision objects",
  );
  // Dependent seg-b must still be deferred because exhausted seg-a remains unacknowledged in queue.
  assert.equal(sentPayloads[0][0].chinese, "");
  assert.equal(sentPayloads[0][0].translation_group, undefined);
  // Independent seg-c must be sent with its translation and acknowledged.
  assert.equal(sentPayloads[0][1].chinese, "独立译文 C。");
  assert.deepEqual(ackedIds, ["seg-c"]);
  assert.equal(queue.has("seg-a"), true);
  assert.equal(queue.has("seg-b"), true);
  assert.equal(queue.has("seg-c"), false);
});

test("runRecordsMediaImport waits for entire local acknowledgement phase of an already-successful batch on cancellation", async () => {
  const { runRecordsMediaImport, createSegmentJournal } =
    await loadRecordsMediaImport();
  const origFetch = globalThis.fetch;
  const env = createFakeAudioEnv(20);
  const rawJournal = createSegmentJournal(null);
  const controller = new AbortController();

  let ackCalls = 0;
  let abortedDuringFirstAck = false;
  const journal = {
    ...rawJournal,
    async ackPending(classroomId, segmentId, version) {
      ackCalls++;
      if (ackCalls === 1) {
        setTimeout(() => {
          abortedDuringFirstAck = true;
          controller.abort();
        }, 1);
      }
      await new Promise((r) => setTimeout(r, 15));
      return rawJournal.ackPending(classroomId, segmentId, version);
    },
  };

  try {
    let chunkIdx = 0;
    const postOffsets = [];
    const events = [];

    globalThis.fetch = async (url, init) => {
      const path = String(url);
      if (path === "/api/classrooms" && init?.method === "POST") {
        return new Response(
          JSON.stringify({ id: "cls-cancel-ack-phase", title: "Cancel Ack Phase" }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (path === "/api/gemini/transcribe") {
        const idx = chunkIdx++;
        if (idx === 1) {
          await new Promise((r) => setTimeout(r, 10));
        }
        return new Response(
          JSON.stringify({ text: `Short transcript ${idx + 1}.` }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (path === "/api/translate") {
        return new Response(JSON.stringify({ error: "translation disabled" }), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (path === "/api/classrooms/cls-cancel-ack-phase/segments") {
        const payload = JSON.parse(init.body);
        postOffsets.push(payload.segments.map((s) => s.offset_ms));
        if (postOffsets.length === 1) {
          return new Response(JSON.stringify({ error: "transient 503" }), {
            status: 503,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    const result = await runRecordsMediaImport({
      file: env.file,
      title: "Cancel Ack Phase",
      settings: baseImportSettings,
      signal: controller.signal,
      onProgress: (ev) => events.push(ev),
      journal,
    });

    assert.equal(abortedDuringFirstAck, true, "expected abort during first ackPending");
    assert.deepEqual(postOffsets, [[0], [0, 17000]]);
    assert.equal(ackCalls, 2, "expected both segments in the 200 batch to be acknowledged");
    assert.equal(result.phase, "cancelled");
    assert.equal(result.cancelled, true);
    assert.equal(result.savedSegments, 2);
    assert.equal(result.queuedSegments, 0);
    assert.equal(result.transcribedSegments, 2);
    assert.equal(events.at(-1)?.phase, "cancelled");
    assert.equal(events.at(-1)?.savedSegments, 2);
    assert.equal(events.at(-1)?.queuedSegments, 0);
    assert.deepEqual(
      await journal.listAllPending(),
      [],
      "journal pending list must be empty when both segments were acknowledged",
    );
  } finally {
    rawJournal.close();
    globalThis.fetch = origFetch;
    env.restore();
  }
});



